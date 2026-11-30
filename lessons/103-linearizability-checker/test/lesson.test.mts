import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { Duplex, PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { child, chunkWire, closeReadinessReader, rawHttp, readSocket } from './fixture.mts';
import { experiment } from '../observer.mts';
import { checkHistory, type History, type Operation } from '../checker.mts';
import { decodeJson, exact, matchesError, parseHistory, parseWireValue } from '../contract.mts';

import { armDeadline, framing, renderDetachedReply, WireHead, type Call } from '../transport.mts';

const methodNotAllowed = { error: { code: 'method_not_allowed', message: 'method_not_allowed' } };
const headUpgrade = 'HEAD /value HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: demo\r\n\r\n';

function expectHeadRejection(raw: string) {
  const boundary = raw.indexOf('\r\n\r\n');
  assert.ok(boundary > 0, raw);
  const headers = raw.slice(0, boundary);
  assert.match(headers, /^HTTP\/1\.1 405 /);
  assert.match(headers, /\r\nallow: GET, PUT(?:\r\n|$)/i);
  assert.match(headers, /\r\ncontent-type: application\/json;charset=utf-8(?:\r\n|$)/i);
  assert.match(headers, new RegExp(`\\r\\ncontent-length: ${Buffer.byteLength(JSON.stringify(methodNotAllowed))}(?:\\r\\n|$)`, 'i'));
  assert.equal(raw.slice(boundary + 4), '');
}

test('unit: detached HEAD rejection sends representation headers and zero payload bytes', () => {
  expectHeadRejection(renderDetachedReply('HEAD', { status: 405, body: methodNotAllowed }));
});

test('unit: detached CONNECT rejection sends its JSON error payload', () => {
  expectReply(renderDetachedReply('CONNECT', { status: 405, body: methodNotAllowed }), 405, methodNotAllowed);
});

test('unit: stdout collector receives barrier output after the readiness reader closes', async t => {
  const output = new PassThrough();
  t.after(() => { output.destroy(); });
  let captured = '';
  output.setEncoding('utf8').on('data', (chunk: string) => { captured += chunk; });
  const lines = createInterface({ input: output });
  t.after(() => { lines.close(); });
  const ready = once(lines, 'line');
  output.write('{"port":12345}\n');
  await ready;
  closeReadinessReader(lines, output);
  output.write('{"discarded":"CONNECT"}\n');
  await setImmediate();
  assert.equal(captured, '{"port":12345}\n{"discarded":"CONNECT"}\n');
});

test('unit: raw socket failure preserves a later continuation failure', async () => {
  const socket = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
  let markStarted: () => void = () => {};
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  let failContinuation: (error: Error) => void = () => {};
  const socketError = new Error('socket reset');
  const callbackError = new Error('release assertion failed');
  const result = readSocket(socket, 'request', async () => {
    await new Promise<void>((_, reject) => {
      failContinuation = reject;
      markStarted();
    });
  });
  const checked = assert.rejects(result, error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.equal(error.errors[0], socketError);
    assert.equal(error.errors[1], callbackError);
    assert.equal(socket.closed, true);
    return true;
  });
  try {
    socket.emit('connect');
    await Promise.race([started, result]);
    socket.destroy(socketError);
    await new Promise<void>(resolve => socket.once('close', resolve));
  } finally {
    failContinuation(callbackError);
    await checked;
  }
});

test('unit: transfer encoding is invalid framing on HTTP/1.0', () => {
  const chunked = new Map([['transfer-encoding', 'chunked']]);
  const fixed = new Map([['content-length', '11']]);
  assert.equal(framing(chunked, '1.1'), undefined);
  assert.equal(framing(fixed, '1.0'), 11);
  assert.throws(() => framing(chunked, '1.0'), { status: 400, message: 'invalid_body' });
});

test('unit: an early fractional timer wakeup cannot expire the exchange', () => {
  let now = 0.2;
  let wake: (() => void) | undefined;
  const deadline = new AbortController();
  const cancel = armDeadline(500, () => deadline.abort(), () => now, (callback, delay) => {
    assert.ok(delay > 0);
    wake = () => {
      wake = undefined;
      callback();
    };
    return () => { wake = undefined; };
  });
  try {
    assert.ok(wake);
    now = 499.2;
    wake();
    assert.equal(deadline.signal.aborted, false);
    assert.ok(wake);
    now = 500;
    wake();
    assert.equal(deadline.signal.aborted, true);
  } finally {
    cancel();
  }
});

const cases: { name: string; history: History; want: string }[] = [
  { name: 'read before write sees initial zero', want: 'linearizable', history: [
    { id: 'r', kind: 'read', invocation: 1, response: 2, value: 0 },
    { id: 'w', kind: 'write', invocation: 3, response: 4, value: 1 },
  ] },
  { name: 'stale read after acknowledged write', want: 'violation', history: [
    { id: 'w', kind: 'write', invocation: 1, response: 2, value: 1 },
    { id: 'r', kind: 'read', invocation: 3, response: 4, value: 0 },
  ] },
  { name: 'overlap can reverse response order', want: 'linearizable', history: [
    { id: 'w', kind: 'write', invocation: 1, response: 4, value: 1 },
    { id: 'r', kind: 'read', invocation: 2, response: 3, value: 1 },
  ] },
  { name: 'lost acknowledgement can explain new value', want: 'linearizable', history: [
    { id: 'w', kind: 'write', invocation: 1, response: null, value: 1 },
    { id: 'r', kind: 'read', invocation: 2, response: 3, value: 1 },
  ] },
  { name: 'pending write cannot precede an earlier completed read', want: 'violation', history: [
    { id: 'r', kind: 'read', invocation: 1, response: 2, value: 1 },
    { id: 'w', kind: 'write', invocation: 3, response: null, value: 1 },
  ] },
  { name: 'pending read is ignored and pending write may be omitted', want: 'linearizable', history: [
    { id: 'w', kind: 'write', invocation: 1, response: null, value: 2 },
    { id: 'unknown', kind: 'read', invocation: 2, response: null, value: null },
    { id: 'r', kind: 'read', invocation: 3, response: 4, value: 0 },
  ] },
];

function verifyWitness(history: History, witness: string[]) {
  assert.equal(new Set(witness).size, witness.length);
  let value = 0;
  for (const id of witness) {
    const operation = history.find(item => item.id === id);
    assert.ok(operation);
    if (operation.kind === 'write') value = operation.value;
    else assert.equal(operation.value, value);
    for (const predecessor of history) {
      if (predecessor.response !== null && predecessor.response < operation.invocation) {
        assert.ok(witness.includes(predecessor.id));
        assert.ok(witness.indexOf(predecessor.id) < witness.indexOf(id));
      }
    }
  }
  for (const operation of history) {
    if (operation.response !== null) assert.ok(witness.includes(operation.id));
  }
}

for (const { name, history, want } of cases) {
  test('unit: ' + name, () => {
    const result = checkHistory(history);
    assert.equal(result.verdict, want);
    if (result.verdict === 'linearizable') verifyWitness(history, result.witness);
  });
}

test('unit: overlap can require reversing invocation order', () => {
  const history: History = [
    { id: 'r', kind: 'read', invocation: 1, response: 3, value: 1 },
    { id: 'w', kind: 'write', invocation: 2, response: 4, value: 1 },
  ];
  const result = checkHistory(history);
  assert.equal(result.verdict, 'linearizable');
  assert.deepEqual(result.witness, ['w', 'r']);
  verifyWitness(history, result.witness);
  assert.throws(() => verifyWitness(history, ['r', 'w']), {
    code: 'ERR_ASSERTION',
    actual: 1,
    expected: 0,
  });
});

test('unit: overlap permits two orders when both values are zero', () => {
  const history: History = [
    { id: 'w', kind: 'write', invocation: 1, response: 4, value: 0 },
    { id: 'r', kind: 'read', invocation: 2, response: 3, value: 0 },
  ];
  const result = checkHistory(history);
  assert.equal(result.verdict, 'linearizable');
  verifyWitness(history, result.witness);
  verifyWitness(history, ['w', 'r']);
  verifyWitness(history, ['r', 'w']);
});

test('unit: exhausted budget is inconclusive', () => {
  const [linearizable, violation] = cases;
  assert.ok(linearizable && violation);
  assert.equal(checkHistory(violation.history, { maxSteps: 0 }).verdict, 'inconclusive');
  let now = 0;
  assert.equal(checkHistory(linearizable.history, { deadline: 2, now: () => now++ }).verdict, 'inconclusive');
});

test('unit: NaN deadline cannot bypass the hard time budget', () => {
  const history: History = [{ id: 'read', kind: 'read', invocation: 1, response: 2, value: 0 }];
  let time = 0;
  const result = checkHistory(history, { deadline: NaN, now: () => {
    const current = time;
    time = 500;
    return current;
  } });
  assert.deepEqual(result, { verdict: 'inconclusive', witness: null, explored: 0 });
});

const firstWrite = { id: 'write', kind: 'write', invocation: 1, response: 2, value: 1 } as const;

for (const [name, history] of [
  ['duplicate operation IDs', [firstWrite, { ...firstWrite, invocation: 3, response: 4 }]],
  ['duplicate event sequences', [firstWrite, { ...firstWrite, id: 'other', invocation: 2, response: 3 }]],
  ['more than ten operations', Array.from({ length: 11 }, (_, i) => ({
    ...firstWrite, id: String(i), invocation: i * 2 + 1, response: i * 2 + 2,
  }))],
] satisfies [string, History][]) {
  test(`unit: checker rejects ${name} before search`, () => {
    assert.throws(() => checkHistory(history, { maxSteps: 0 }), TypeError);
  });
}

test('unit: history validator rejects an extra key paired with a hidden required key', () => {
  const operation = { ...firstWrite, extra: true };
  Object.defineProperty(operation, 'value', { enumerable: false });
  assert.equal(parseHistory([operation]), undefined);
});

test('unit: history validator rejects extra symbol and hidden keys', () => {
  assert.equal(parseHistory([{ ...firstWrite, [Symbol('extra')]: true }]), undefined);
  const operation = Object.defineProperty({ ...firstWrite }, 'extra', { value: true });
  assert.equal(parseHistory([operation]), undefined);
});

test('unit: history validator rejects ambiguous events and invalid envelopes', () => {
  const [write, read] = cases[1]?.history ?? [];
  assert.ok(write && read);
  assert.deepEqual(parseHistory([write, read]), [write, read]);
  for (const bad of [
    [write, { ...read, id: write.id }], [write, { ...read, invocation: write.response }],
    [{ ...write, response: 0 }], [{ ...write, extra: true }], [{ ...write, value: '1' }],
    [{ ...read, response: null }], [{ ...write, invocation: Number.MAX_SAFE_INTEGER + 1 }],
    Array.from({ length: 11 }, (_, i) => ({ ...write, id: String(i), invocation: i * 2 + 1, response: i * 2 + 2 })),
  ]) assert.equal(parseHistory(bad), undefined);
});

test('unit: value envelopes reject wrong types, extra keys and duplicate decoded keys', () => {
  assert.equal(parseWireValue(Buffer.from('{"value":1}')), 1);
  for (const raw of [null, [], 1, { value: '1' }, { value: 4 }, { value: 1, extra: 0 }]) {
    assert.equal(parseWireValue(Buffer.from(JSON.stringify(raw))), undefined);
  }
  assert.throws(() => decodeJson(Buffer.from(String.raw`{"value":1,"\u0076alue":2}`)), /invalid_json/);
  assert.throws(() => decodeJson(Buffer.from([0xff])), /invalid_json/);
});

for (const lexeme of ['1.00000000000000001', '1e-400', '-1e-400', '3.00000000000000001']) {
  test(`unit: wire value rejects ${lexeme} before rounding`, () => {
    assert.equal(parseWireValue(Buffer.from(`{"value":${lexeme}}`)), undefined);
  });
}

test('unit: wire values accept exact integer spellings and an escaped key', () => {
  assert.equal(parseWireValue(Buffer.from(String.raw`{"\u0076alue":1.0}`)), 1);
  assert.equal(parseWireValue(Buffer.from('{"value":1e0}')), 1);
  assert.equal(parseWireValue(Buffer.from('{"value":3.000}')), 3);
  assert.equal(parseWireValue(Buffer.from('{"value":0.002e3}')), 2);
  assert.equal(parseWireValue(Buffer.from('{"value":30e-1}')), 3);
  assert.equal(parseWireValue(Buffer.from('{"value":-0.00e-400}')), 0);
});

test('unit: a partial wire head records observed bytes before the delimiter', () => {
  const head = new WireHead();
  head.push(Buffer.alloc(0));
  assert.equal(head.receivedBytes, false);
  head.push(Buffer.from('HTTP/1.1 200 OK\r\nContent-Ty'));
  assert.equal(head.receivedBytes, true);
  assert.equal(head.valid, false);
});

test('unit: a semantic rejection requires the exact code and message', () => {
  assert.ok(matchesError({ error: { code: 'busy', message: 'busy' } }, 'busy'));
  for (const raw of [null, [], { error: { code: 'internal_error', message: 'internal_error' } },
    { error: { code: 'busy', message: 'internal_error' } }, { error: { code: 'busy', message: 'busy', extra: 1 } }]) {
    assert.equal(matchesError(raw, 'busy'), false);
  }
});

async function runObserver(t: TestContext, origin: string, scenario = 'serial') {
  const result = await child(t, ['observer.mts'], { GATEWAY_ORIGIN: origin, SCENARIO: scenario }).result();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  const raw: unknown = JSON.parse(result.stdout);
  assert.ok(exact(raw, ['history', 'trace', 'verdict', 'witness', 'explored']));
  const history = parseHistory(raw.history);
  assert.ok(history);
  if (raw.verdict === 'linearizable') {
    const witness: unknown = raw.witness;
    assert.ok(Array.isArray(witness) && witness.every((id): id is string => typeof id === 'string'));
    verifyWitness(history, witness);
  } else {
    assert.equal(raw.witness, null);
  }
  return { history, verdict: raw.verdict, trace: raw.trace, witness: raw.witness };
}

function request(method = 'GET', path = '/value', extra = '', body = '') {
  return `${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n${extra}\r\n${body}`;
}

function put(body = '{"value":1}') {
  return request('PUT', '/value', `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n`, body);
}

function expectReply(raw: string, status: number, body: unknown) {
  const boundary = raw.indexOf('\r\n\r\n');
  assert.ok(boundary > 0, raw);
  assert.match(raw, new RegExp(`^HTTP/1\\.1 ${status} `));
  assert.match(raw.slice(0, boundary), /\r\ncontent-type: application\/json;charset=utf-8(?:\r\n|$)/i);
  assert.deepEqual(JSON.parse(raw.slice(boundary + 4)), body);
}

for (const mode of ['strong', 'stale']) {
  test(`integration: ${mode} gateway produces the expected serial history`, async t => {
    const store = await child(t, ['register.mts']).ready();
    const gateway = await child(t, ['gateway.mts'], { MODE: mode, STORE_ORIGIN: store.origin }).ready();
    const report = await runObserver(t, gateway.origin);
    assert.equal(report.verdict, mode === 'strong' ? 'linearizable' : 'violation');
    assert.deepEqual(report.trace, []);
    assert.deepEqual(report.history, [
      { id: 'prime', kind: 'read', invocation: 1, response: 2, value: 0 },
      { id: 'write', kind: 'write', invocation: 3, response: 4, value: 1 },
      { id: 'read', kind: 'read', invocation: 5, response: 6, value: mode === 'strong' ? 1 : 0 },
    ]);
    expectReply(await rawHttp(store.port, request()), 200, { value: 1 });
  });
}

test('integration: held reply allows read after effect to finish before write acknowledgement', async t => {
  const store = await child(t, ['test/fixture.mts'], { FIXTURE: 'hold' }).ready();
  const gateway = await child(t, ['gateway.mts'], { STORE_ORIGIN: store.origin }).ready();
  const report = await runObserver(t, gateway.origin, 'overlap');
  assert.equal(report.verdict, 'linearizable');
  assert.deepEqual(report.trace, []);
  const [write, read, release] = report.history;
  assert.deepEqual(read, { id: 'read', kind: 'read', invocation: 2, response: 3, value: 1 });
  assert.ok(write && (write.response === 5 || write.response === 6));
  assert.deepEqual(write, { id: 'write', kind: 'write', invocation: 1, response: write.response, value: 1 });
  assert.deepEqual(release, { id: 'release', kind: 'read', invocation: 4, response: 11 - write.response, value: 1 });
});

const uncertainCases: [string, string][] = [
  ['lost', 'disconnect'], ['partial-head', 'protocol_error'], ['rounded-echo', 'protocol_error'],
  ['http10-chunked', 'protocol_error'], ['chunk-over-cap', 'protocol_error'], ['malformed', 'protocol_error'], ['echo', 'protocol_error'],
  ['fake-busy', 'protocol_error'], ['wrong-media', 'protocol_error'], ['duplicates', 'protocol_error'],
  ['status', 'protocol_error'], ['json', 'protocol_error'], ['utf8', 'protocol_error'],
  ['head-cap', 'protocol_error'], ['body-cap', 'protocol_error'], ['extra-response', 'protocol_error'],
  ['chunk-extra', 'protocol_error'], ['close-delimited', 'protocol_error'],
  ['upgrade', 'protocol_error'], ['fragment', 'timeout'],
];
for (const [mode, event] of uncertainCases) {
  test(`integration: ${mode} cannot turn an uncertain write into an acknowledgement`, async t => {
    const peer = await child(t, ['test/fixture.mts'], { FIXTURE: mode }).ready();
    const report = await runObserver(t, peer.origin, 'write-read');
    assert.equal(report.verdict, 'linearizable');
    assert.deepEqual(report.trace, [{ id: 'write', event }]);
    assert.deepEqual(report.history, [
      { id: 'write', kind: 'write', invocation: 1, response: null, value: 1 },
      { id: 'read', kind: 'read', invocation: 2, response: 3, value: mode === 'fake-busy' ? 0 : 1 },
    ]);
    assert.deepEqual(report.witness, mode === 'fake-busy' ? ['read'] : ['write', 'read']);
    expectReply(await rawHttp(peer.port, request('GET', '/count')), 200, { calls: 2 });
  });
}

for (const mode of ['malformed', 'echo', 'fake-busy', 'lost']) {
  test(`integration: gateway contains ${mode} while observer still accounts for a possible effect`, async t => {
    const store = await child(t, ['test/fixture.mts'], { FIXTURE: mode }).ready();
    const gateway = await child(t, ['gateway.mts'], { STORE_ORIGIN: store.origin }).ready();
    const report = await runObserver(t, gateway.origin, 'write-read');
    assert.equal(report.verdict, 'linearizable');
    assert.deepEqual(report.trace, [{ id: 'write', event: 'protocol_error' }]);
    assert.deepEqual(report.history[0], { id: 'write', kind: 'write', invocation: 1, response: null, value: 1 });
    assert.deepEqual(report.witness, mode === 'fake-busy' ? ['read'] : ['write', 'read']);
    expectReply(await rawHttp(store.port, request('GET', '/count')), 200, { calls: 2 });
  });
}

test('integration: observer can omit a validated pre-dispatch rejection', async t => {
  const peer = await child(t, ['test/fixture.mts'], { FIXTURE: 'busy' }).ready();
  const report = await runObserver(t, peer.origin, 'write-read');
  assert.deepEqual(report.trace, [{ id: 'write', event: 'rejected' }]);
  assert.deepEqual(report.history, [{ id: 'read', kind: 'read', invocation: 3, response: 4, value: 0 }]);
  assert.deepEqual(report.witness, ['read']);
});

test('integration: gateway blocks redirects before the distinct destination sees any request', async t => {
  const target = await child(t, ['test/fixture.mts']).ready();
  const store = await child(t, ['test/fixture.mts'], { FIXTURE: 'redirect', TARGET_ORIGIN: target.origin }).ready();
  assert.notEqual(store.origin, target.origin);
  const gateway = await child(t, ['gateway.mts'], { STORE_ORIGIN: store.origin }).ready();
  expectReply(await rawHttp(gateway.port, put()), 502, { error: { code: 'upstream_failure', message: 'upstream_failure' } });
  expectReply(await rawHttp(target.port, request('GET', '/count')), 200, { calls: 0 });
  expectReply(await rawHttp(store.port, request('GET', '/count')), 200, { calls: 1 });
});

for (const framing of ['no-fin', 'chunked', 'chunk-at-cap']) {
  test(`integration: gateway accepts a complete ${framing} response at HTTP body end`, async t => {
    const store = await child(t, ['test/fixture.mts'], { FIXTURE: framing }).ready();
    const gateway = await child(t, ['gateway.mts'], { STORE_ORIGIN: store.origin }).ready();
    expectReply(await rawHttp(gateway.port, put()), 200, { value: 1 });
  });
}

test('integration: partial peer body consumes the same deadline as headers', async t => {
  const store = await child(t, ['test/fixture.mts'], { FIXTURE: 'split-deadline' }).ready();
  const gateway = await child(t, ['gateway.mts'], { STORE_ORIGIN: store.origin }).ready();
  expectReply(await rawHttp(gateway.port, put()), 504, { error: { code: 'timeout', message: 'timeout' } });
});

function ownRequests() {
  const control = new AbortController();
  const outcomes: Promise<PromiseSettledResult<string>>[] = [];
  return {
    start(run: (signal: AbortSignal) => Promise<string>) {
      // Defer acquisition until the request has an owner and rejection handler.
      const request = Promise.resolve().then(() => run(control.signal));
      outcomes.push(request.then(
        value => ({ status: 'fulfilled', value }),
        (reason: unknown) => ({ status: 'rejected', reason }),
      ));
      return request;
    },
    async close() {
      control.abort();
      const failures: unknown[] = [];
      for (const outcome of await Promise.all(outcomes)) {
        if (outcome.status === 'fulfilled') continue;
        const error: unknown = outcome.reason;
        if (error instanceof Error && error.name === 'AbortError' && error.cause === control.signal.reason) continue;
        failures.push(error);
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'Owned raw HTTP requests failed');
    },
  };
}

test('unit: request teardown joins remaining work and preserves the original failure', async () => {
  const owned = ownRequests();
  const failure = new Error('caller reset');
  let joined = false;
  const failed = owned.start(async () => { throw failure; });
  owned.start(async signal => {
    if (!signal.aborted) await once(signal, 'abort');
    await setImmediate();
    joined = true;
    const cancellation = new Error('request cancelled', { cause: signal.reason });
    cancellation.name = 'AbortError';
    throw cancellation;
  });
  await assert.rejects(failed, error => error === failure);
  await assert.rejects(owned.close(), error => {
    assert.equal(error, failure);
    assert.equal(joined, true);
    return true;
  });
});

test('integration: busy is a no-effect rejection and timed-out slots are reusable', async t => {
  const store = await child(t, ['test/fixture.mts'], { FIXTURE: 'saturate' }).ready();
  const gateway = await child(t, ['gateway.mts'], { STORE_ORIGIN: store.origin }).ready();
  const owned = ownRequests();
  const accepted: Promise<string>[] = [];
  try {
    for (let index = 0; index < 8; index++) {
      accepted.push(owned.start(signal => rawHttp(gateway.port, request(), signal)));
    }
    const deadline = performance.now() + 350;
    for (;;) {
      const raw = await rawHttp(store.port, request('GET', '/count'));
      const snapshot: unknown = JSON.parse(raw.slice(raw.indexOf('\r\n\r\n') + 4));
      if (exact(snapshot, ['calls']) && snapshot.calls === 8) break;
      assert.ok(performance.now() < deadline, 'All eight requests must reach the barrier before their 500 ms deadline');
    }
    expectReply(await rawHttp(gateway.port, put()), 503, { error: { code: 'busy', message: 'busy' } });
    for (const reply of await Promise.all(accepted)) {
      expectReply(reply, 504, { error: { code: 'timeout', message: 'timeout' } });
    }
    expectReply(await rawHttp(gateway.port, request()), 200, { value: 0 });
    expectReply(await rawHttp(store.port, request('GET', '/count')), 200, { calls: 9 });
  } finally {
    await owned.close();
  }
});

async function waitForHolds(port: number, calls: number, closedHolds: number, deadline: number) {
  const expected = { calls, closedHolds };
  for (;;) {
    const raw = await rawHttp(port, request('GET', '/holds'));
    const snapshot: unknown = JSON.parse(raw.slice(raw.indexOf('\r\n\r\n') + 4));
    assert.ok(performance.now() < deadline, `Barrier deadline exceeded for ${JSON.stringify(expected)}: ${raw}`);
    if (exact(snapshot, ['calls', 'closedHolds'])
      && snapshot.calls === calls && snapshot.closedHolds === closedHolds) {
      expectReply(raw, 200, expected);
      return;
    }
  }
}

test('integration: caller disconnect closes its held peer and frees a slot before timeout', async t => {
  const store = await child(t, ['test/fixture.mts'], { FIXTURE: 'saturate' }).ready();
  const gateway = await child(t, ['gateway.mts'], { STORE_ORIGIN: store.origin }).ready();
  const callers = new AbortController();
  const abandoned = new AbortController();
  const pending: Promise<void>[] = [];
  let settledOtherCallers = 0;
  const deadline = performance.now() + 500;
  try {
    for (let index = 0; index < 8; index++) {
      const control = index === 0 ? abandoned : callers;
      const response = rawHttp(gateway.port, request(), control.signal).then(reply => {
        assert.notEqual(index, 0, 'Abandoned caller must reject');
        expectReply(reply, 504, { error: { code: 'timeout', message: 'timeout' } });
      }, (error: unknown) => {
        if (!control.signal.aborted || !(error instanceof Error) || error.name !== 'AbortError'
          || error.cause !== control.signal.reason) throw error;
      }).finally(() => {
        if (index !== 0) settledOtherCallers++;
      });
      // Observe the original promises below even if one settles during a barrier check.
      void response.catch(() => {});
      pending.push(response);
    }
    await waitForHolds(store.port, 8, 0, deadline);
    expectReply(await rawHttp(gateway.port, put()), 503, { error: { code: 'busy', message: 'busy' } });
    abandoned.abort();
    await pending[0];
    await waitForHolds(store.port, 8, 1, deadline);
    expectReply(await rawHttp(gateway.port, request()), 200, { value: 0 });
    await waitForHolds(store.port, 9, 1, deadline);
    assert.equal(settledOtherCallers, 0, 'The other seven callers must stay connected through slot recovery');
    await Promise.all(pending);
  } finally {
    callers.abort();
    abandoned.abort();
    const outcomes = await Promise.allSettled(pending);
    for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
  }
});

test('integration: graceful gateway shutdown closes an active peer before timeout', async t => {
  const store = await child(t, ['test/fixture.mts'], { FIXTURE: 'shutdown' }).ready();
  const gatewayChild = child(t, ['gateway.mts'], { STORE_ORIGIN: store.origin });
  const gateway = await gatewayChild.ready();
  const owned = ownRequests();
  const deadline = performance.now() + 500;
  try {
    const pending = owned.start(signal => rawHttp(gateway.port, request(), signal));
    await waitForHolds(store.port, 1, 0, deadline);
    assert.ok(gatewayChild.terminate());
    await waitForHolds(store.port, 1, 1, deadline);
    const result = await gatewayChild.result();
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.signal, null);
    assert.equal(await pending, '');
  } finally {
    await owned.close();
  }
});

test('integration: HEAD upgrade rejection sends zero payload bytes through socket close', async t => {
  const { port } = await child(t, ['register.mts']).ready();
  expectHeadRejection(await rawHttp(port, headUpgrade));
});

test('integration: route and wire rejections leave the register untouched', async t => {
  const { port } = await child(t, ['register.mts']).ready();
  const bad: [string, number, string][] = [
    [request('GET', '/other'), 404, 'not_found'],
    [request('GET', '/value?x=1'), 400, 'invalid_query'],
    [request('POST'), 405, 'method_not_allowed'],
    ['CONNECT 127.0.0.1:80 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n', 405, 'method_not_allowed'],
    ['GET /value HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: demo\r\n\r\n', 400, 'invalid_body'],
    [request('GET', '/value', 'Expect: 100-continue\r\n'), 400, 'invalid_body'],
    [request('GET', '/value', 'Content-Length: 1\r\n', 'x'), 400, 'invalid_body'],
    [request('GET', '/value', 'Transfer-Encoding: chunked\r\n', '0\r\n\r\n'), 400, 'invalid_body'],
    [request('GET', '/value', 'Host: duplicate\r\n'), 400, 'duplicate_header'],
    [request('GET', '/value', 'X-Test:' + ' '.repeat(8170) + 'x\r\n'), 431, 'headers_too_large'],
    [request('PUT', '/value', 'Content-Type: text/plain\r\nContent-Length: 11\r\n', '{"value":1}'), 415, 'unsupported_media_type'],
    [put(' '.repeat(8192) + '{"value":1}'), 413, 'too_large'],
    [put('{"value":1,"value":2}'), 400, 'invalid_json'],
    [put('{"value":1.00000000000000001}'), 400, 'invalid_value'],
    [put('{"value":1e-400}'), 400, 'invalid_value'],
    [put('{"value":{"toString":null}}'), 400, 'invalid_value'],
    [put('{"value":2,"extra":false}'), 400, 'invalid_value'],
  ];
  for (const [wire, status, code] of bad) {
    const reply = await rawHttp(port, wire);
    expectReply(reply, status, { error: { code, message: code } });
    if (status === 405) assert.match(reply, /\r\nallow: GET, PUT\r\n/i);
  }
  expectReply(await rawHttp(port, request()), 200, { value: 0 });
  const valid = '{"value":1}';
  expectReply(await rawHttp(port, put(valid.padStart(8192, ' '))), 200, { value: 1 });
});

test('integration: invalid Host is rejected before register or gateway work', async t => {
  const store = await child(t, ['register.mts']).ready();
  const peer = await child(t, ['test/fixture.mts'], { FIXTURE: 'count' }).ready();
  const gateway = await child(t, ['gateway.mts'], { STORE_ORIGIN: peer.origin }).ready();
  const bad = [
    'GET /value HTTP/1.1\r\n\r\n',
    put().replace('Host: 127.0.0.1', 'Host:'),
    put().replace('Host: 127.0.0.1', 'Host: localhost, 127.0.0.1'),
    put().replace('Host: 127.0.0.1', 'Host: localhost:65536'),
    'GET /value HTTP/1.1\r\nExpect: 100-continue\r\n\r\n',
    'GET /value HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: demo\r\n\r\n',
    'CONNECT 127.0.0.1:80 HTTP/1.1\r\n\r\n',
  ];
  for (const port of [store.port, gateway.port]) {
    for (const wire of bad) {
      expectReply(await rawHttp(port, wire), 400, { error: { code: 'invalid_host', message: 'invalid_host' } });
    }
  }
  expectReply(await rawHttp(store.port, request()), 200, { value: 0 });
  expectReply(await rawHttp(peer.port, request('GET', '/count')), 200, { calls: 0 });
});

const pipelinedRequests: [string, string][] = [
  ['PUT', put()],
  ['CONNECT', request('CONNECT', '127.0.0.1:80')],
  ['Upgrade', request('GET', '/value', 'Connection: Upgrade\r\nUpgrade: fixture\r\n')
    .replace('Connection: close\r\n', '') + 'discarded head'],
];
for (const [method, second] of pipelinedRequests) {
  for (const fragmented of [false, true]) {
    test(`integration: a ${fragmented ? 'fragmented' : 'coalesced'} ${method} cannot affect the first GET`, async t => {
      const store = await child(t, ['test/fixture.mts'], { FIXTURE: 'pipeline' }).ready();
      const gatewayProcess = child(t, ['test/fixture.mts'], { FIXTURE: 'pipeline-gateway', STORE_ORIGIN: store.origin });
      const gateway = await gatewayProcess.ready();
      const first = request().replace('Connection: close\r\n', '');
      const deadline = performance.now() + 500;
      const reply = await rawHttp(gateway.port, fragmented ? first : first + second, undefined, async write => {
        await waitForHolds(store.port, 1, 0, deadline);
        if (fragmented) await write(second);
        if (method !== 'PUT') {
          const discarded = method === 'Upgrade' ? 'GET' : method;
          await gatewayProcess.waitForLine(JSON.stringify({ discarded }), Math.max(0, deadline - performance.now()));
        }
        expectReply(await rawHttp(store.port, request('GET', '/release')), 200, { released: true });
      });
      expectReply(reply, 200, { value: 0 });
      expectReply(await rawHttp(store.port, request('GET', '/count')), 200, { calls: 1 });
      expectReply(await rawHttp(store.port, request()), 200, { value: 0 });
    });
  }
}

test('integration: HTTP/1.0 chunked PUT is rejected before changing the register', async t => {
  const { port } = await child(t, ['register.mts']).ready();
  const wire = request('PUT', '/value', 'Content-Type: application/json\r\nTransfer-Encoding: chunked\r\n',
    chunkWire('{"value":1}')).replace('HTTP/1.1', 'HTTP/1.0');
  expectReply(await rawHttp(port, wire), 400, { error: { code: 'invalid_body', message: 'invalid_body' } });
  expectReply(await rawHttp(port, request()), 200, { value: 0 });
  expectReply(await rawHttp(port, put().replace('HTTP/1.1', 'HTTP/1.0')), 200, { value: 1 });
});

test('integration: chunked request limits count decoded bytes and reject before mutation', async t => {
  const { port } = await child(t, ['register.mts']).ready();
  function chunkedPut(body: string) {
    return request('PUT', '/value', 'Content-Type: application/json\r\nTransfer-Encoding: chunked\r\n', chunkWire(body));
  }
  expectReply(await rawHttp(port, chunkedPut('{"value":1}'.padStart(8192, ' '))), 200, { value: 1 });
  expectReply(await rawHttp(port, chunkedPut('{"value":2}'.padStart(8193, ' '))), 413,
    { error: { code: 'too_large', message: 'too_large' } });
  expectReply(await rawHttp(port, request()), 200, { value: 1 });
});

test('integration: importing programs ignores invalid startup environment', async t => {
  const result = await child(t, ['--input-type=module', '-e',
    "await import('./register.mts'); await import('./gateway.mts'); await import('./observer.mts');"],
    { PORT: 'invalid', MODE: 'invalid', STORE_ORIGIN: 'invalid', GATEWAY_ORIGIN: 'invalid', SCENARIO: 'invalid' }).result();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('integration: gateway rejects its normalized peer port before readiness', async t => {
  const proc = child(t, ['gateway.mts'], { PORT: '80', STORE_ORIGIN: 'http://127.1:80/' });
  proc.expectCode(1);
  const result = await proc.result();
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Gateway and store ports must differ/);
});

test('unit: history validation ignores an overridden array iterator', () => {
  const history: Operation[] = [];
  let calls = 0;
  Object.defineProperty(history, Symbol.iterator, {
    value: function* () {
      calls++;
      for (let i = 1; i <= 11; i++) {
        yield { id: String(i), kind: 'write', invocation: i, response: null, value: 1 };
      }
    },
  });
  assert.deepEqual(parseHistory(history), []);
  assert.equal(calls, 0);
  assert.deepEqual(checkHistory(history).witness, []);
});

test('unit: history validation rejects a sparse array', () => {
  const history = new Array<Operation>(1);
  assert.equal(parseHistory(history), undefined);
  Object.setPrototypeOf(history, [{ id: 'inherited', kind: 'write', invocation: 1, response: null, value: 1 }]);
  assert.equal(parseHistory(history), undefined);
});

test('unit: history validation rejects accessor entries without invoking them', () => {
  const history: Operation[] = [];
  let calls = 0;
  Object.defineProperty(history, '0', {
    get() {
      calls++;
      return { id: 'write', kind: 'write', invocation: 1, response: null, value: 1 };
    },
  });
  assert.equal(parseHistory(history), undefined);
  assert.equal(calls, 0);
});

test('unit: experiment deadline after prime leaves future operations undispatched', async () => {
  let time = 0;
  const calls: Call[] = [];
  const report = await experiment(new URL('http://127.0.0.1:1'), 'serial', {
    now: () => time,
    send: async (_origin, call) => {
      calls.push(call);
      time = 8000;
      return { kind: 'ok', value: 0 };
    },
  });
  assert.deepEqual(calls, [{ method: 'GET' }]);
  assert.deepEqual(report, {
    history: [{ id: 'prime', invocation: 1, response: null, kind: 'read', value: null }],
    trace: [{ id: 'prime', event: 'timeout' }],
    verdict: 'inconclusive', witness: null, explored: 0,
  });
});

test('unit: experiment deadline retains a dispatched write as pending', async () => {
  let time = 0;
  const dispatches: { call: Call; deadline: number | undefined }[] = [];
  const report = await experiment(new URL('http://127.0.0.1:1'), 'write-read', {
    now: () => time,
    send: async (_origin, call, _signal, _peer, deadline) => {
      dispatches.push({ call, deadline });
      time = 8001;
      throw new Error('connection lost');
    },
  });
  assert.deepEqual(dispatches, [{ call: { method: 'PUT', value: 1 }, deadline: 8000 }]);
  assert.deepEqual(report, {
    history: [{ id: 'write', invocation: 1, response: null, kind: 'write', value: 1 }],
    trace: [{ id: 'write', event: 'timeout' }],
    verdict: 'inconclusive', witness: null, explored: 0,
  });
});


test('unit: Proxy histories and operations cannot hide or substitute completed reads', () => {
  const read: Operation = { id: 'read-one', kind: 'read', invocation: 1, response: 2, value: 1 };
  const history: History = [read];
  assert.equal(checkHistory(history).verdict, 'violation');
  let lengthReads = 0;
  const hidden = new Proxy(history, {
    get(_target, key): unknown {
      assert.equal(key, 'length');
      lengthReads++;
      return 0;
    },
  });
  assert.equal(parseHistory(hidden), undefined);
  assert.equal(lengthReads, 0);
  assert.throws(() => checkHistory(hidden), TypeError);
  let valueReads = 0;
  const substituted = new Proxy(read, {
    get(target, key): unknown {
      if (key === 'value') { valueReads++; return 0; }
      return Object.getOwnPropertyDescriptor(target, key)?.value;
    },
  });
  assert.equal(parseHistory([substituted]), undefined);
  assert.equal(valueReads, 0);
  assert.throws(() => checkHistory([substituted]), TypeError);
  const revoked = Proxy.revocable([], {});
  revoked.revoke();
  assert.equal(parseHistory(revoked.proxy), undefined);
});
