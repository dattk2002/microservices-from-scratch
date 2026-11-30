import { media } from '../contract.mts';
import { redirect } from '../run.mts';
import { Fault, Wire, deadline, framing, guardDetachedSocket, requestTarget, tokenFault, validHost } from '../transport.mts';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { EventEmitter } from 'node:events';
import { Server } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TokenPermits, tokenResult, validCode } from '../auth.mts';
import { access, authorized } from '../client.mts';
import { challenge, randomId, Store } from '../pkce.mts';
import { signToken, verifyToken } from '../token.mts';
import { exchange, fixtureCallbacks, laboratory, listener, nativeStatus, raw, rawRequest, start, startProcess } from './fixture.mts';

test('unit: framing accepts ASCII Connection options with SP/HTAB and empty list elements', () => {
  for (const value of ['close', 'keep-alive', " , keep-alive,\t!#$%&'*+-.^_`|~09AZaz \t,", ' , ']) {
    assert.equal(framing(new Map([['connection', value], ['content-length', '3']])), 3, value);
  }
});

for (const [name, value] of [
  ['embedded space', 'close, clo se'],
  ['embedded tab', 'clo\tse'],
  ['control byte', 'close\x1f'],
  ['non-ASCII byte', 'close, \xff'],
  ['non-OWS whitespace', '\xa0close'],
  ['line terminator', 'close\n'],
  ['separator', 'close;keep-alive'],
  ['upgrade', 'close, \tUpGrAdE'],
] as const) {
  test('unit: framing rejects Connection with ' + name, () => {
    assert.throws(() => framing(new Map([['connection', value]])),
      error => error instanceof Fault && error.status === 400);
  });
}

test('unit: inbound Host accepts a single loopback authority', () => {
  for (const value of ['127.0.0.1', '127.0.0.1:8123', 'localhost:8123', 'LOCALHOST']) {
    assert.equal(validHost(value), true, value);
  }
  for (const value of [undefined, '', 'localhost, localhost', 'localhost:65536',
    'localhost:', 'localhost:0', 'local host', 'localhost\t', 'localhost/path',
    'localhost?x', 'localhost#x', 'user@localhost', 'localhost\u0000']) {
    assert.equal(validHost(value), false, JSON.stringify(value));
  }
});

for (const original of [undefined, null, new Error('first callback error')]) {
  test('unit: fixture close rejects with the first callback failure ' + String(original), async () => {
    const callbacks = fixtureCallbacks();
    callbacks.guard(() => { throw original; }, () => {});
    let caught = false;
    try {
      await callbacks.close(async () => {
        callbacks.guard(() => { throw new Error('later callback error'); }, () => {});
      });
    } catch (error) {
      caught = true;
      assert.equal(error, original);
    }
    assert.equal(caught, true);
  });
}

test('unit: fixture teardown closes and rejects a pending listener startup', async t => {
  let teardown: Parameters<TestContext['after']>[0];
  t.mock.method(t, 'after', (hook: typeof teardown) => { teardown = hook; });
  let closed = false;
  t.mock.method(Server.prototype, 'listen', function (this: Server) {
    this.once('close', () => { closed = true; });
    return this;
  });
  const startup = listener(t);
  void startup.catch(() => {});
  assert.ok(teardown);
  await teardown(t, () => {});
  assert.equal(closed, true, 'teardown skipped closing the pending bind');
  await assert.rejects(startup, {name: 'AbortError'});
});

test('unit: detached socket errors close the socket without escaping the handler', async t => {
  for (const code of ['ECONNRESET', 'EPIPE']) {
    const socket = new Socket();
    t.after(() => { socket.destroy(); });
    const closed = new Promise<void>(resolve => socket.once('close', resolve));
    guardDetachedSocket(socket);
    assert.doesNotThrow(() => socket.emit('error', Object.assign(new Error(code), {code})));
    assert.equal(socket.destroyed, true);
    await closed;
  }
});

test('unit: HTTP media accepts SP and HTAB and rejects Latin-1 whitespace', () => {
  for (const type of ['application/json', 'application/x-www-form-urlencoded']) {
    assert.equal(media(' \t' + type + '\t; charset \t= \t"UTF-8" ', type), true);
    for (const header of [type + ';charset\xa0=utf-8', type + '\xa0;charset=utf-8', type + ';charset=utf-8\xa0']) {
      assert.equal(media(header, type), false, JSON.stringify(header));
    }
  }
});

test('unit: CLI checks the exact redirect query and binds callback to the original state', () => {
  const authorize = 'http://127.0.0.1:8123/authorize';
  const callback = 'http://127.0.0.1:8124/callback';
  const state = Buffer.alloc(32, 1).toString('base64url');
  const code = Buffer.alloc(32, 2).toString('base64url');
  const query = new URLSearchParams({response_type: 'code', client_id: 'demo-client',
    redirect_uri: callback, scope: 'read:value', state, code_challenge: code, code_challenge_method: 'S256'});
  assert.equal(redirect(authorize + '?' + query, authorize, callback).pathname, '/authorize');
  for (const [key, value] of [['response_type', 'token'], ['client_id', 'other'],
    ['redirect_uri', callback + '/extra'], ['scope', 'other'], ['state', 'bad'],
    ['code_challenge', 'bad'], ['code_challenge_method', 'plain'], ['extra', 'x']] as const) {
    const wrong = new URLSearchParams(query);
    wrong.set(key, value);
    assert.throws(() => redirect(authorize + '?' + wrong, authorize, callback), /Unexpected redirect/);
  }
  const good = callback + '?code=' + code + '&state=' + state;
  assert.equal(redirect(good, callback, callback, state).href, good);
  for (const location of [good + '&access_token=x', good + '&%73tate=' + state,
    good.replace(state, code), good.replace(code, '%FF')]) {
    assert.throws(() => redirect(location, callback, callback, state), /Unexpected redirect/);
  }
});

test('unit: an outbound deadline caps each hop within its parent budget', () => {
  assert.deepEqual([
    deadline(3000, 0),
    deadline(500, 400),
  ], [500, 500]);
});

test('unit: a raw request reports its original error after socket close', async t => {
  const socket = new Socket();
  t.after(() => socket.destroy());
  const original = new Error('connection reset');
  let failure: unknown;
  const done = rawRequest(socket, '', () => {}, t).catch((error: unknown) => { failure = error; });
  await Promise.resolve();
  socket.emit('error', original);
  try {
    await Promise.resolve();
    assert.equal(failure, undefined);
  } finally {
    socket.destroy();
    await done;
  }
  assert.equal(failure, original);
});

test('unit: raw teardown is registered before connect and waits for close', async t => {
  let teardown: Parameters<TestContext['after']>[0];
  t.mock.method(t, 'after', (hook: typeof teardown) => { teardown = hook; });
  const socket = new Socket();
  let registeredBeforeConnect = false;
  let closed = false;
  socket.once('close', () => { closed = true; });
  const result = rawRequest(socket, '', () => { registeredBeforeConnect = teardown !== undefined; }, t);
  void result.catch(() => {});
  try {
    await Promise.resolve();
    assert.equal(registeredBeforeConnect, true);
    assert.ok(teardown);
    await teardown(t, () => {});
    assert.equal(closed, true);
    await assert.rejects(result, {name: 'AbortError'});
  } finally {
    socket.destroy();
    await result.catch(() => {});
  }
});

test('unit: a synchronous raw request write failure closes the socket', async t => {
  const socket = new Socket();
  t.after(() => socket.destroy());
  const original = new Error('write failed');
  t.mock.method(socket, 'write', () => { throw original; });
  let closed = false;
  socket.once('close', () => { closed = true; });
  const done = rawRequest(socket, '', () => {}, t);
  const rejected = assert.rejects(done, error => error === original);
  await Promise.resolve();
  socket.emit('connect');
  await rejected;
  assert.equal(closed, true);
});

test('unit: a fragment still selects the token route for application validation', () => {
  for (const target of ['/token#fragment', '/token?x=1#fragment']) {
    const {path, valid} = requestTarget(target, 32123);
    assert.equal(path, '/token');
    assert.equal(valid, false);
  }
});

test('unit: absolute-form preserves literal path and query before route validation', () => {
  assert.deepEqual(requestTarget('http://127.0.0.1:32123/token?x=%2f', 32123),
    {path: '/token', query: 'x=%2f', valid: true});
  assert.equal(requestTarget('http://127.0.0.1:32123/a/../token', 32123).path, '/a/../token');
  assert.equal(requestTarget('http://127.0.0.1:32123/%74oken', 32123).path, '/%74oken');
  assert.equal(requestTarget('/token?' + 'x'.repeat(8192), 32123).valid, false);
});

test('unit: absolute-form rejects invalid authorities while retaining token routing', () => {
  for (const target of [
    'http://foreign.example/token', 'http://127.0.0.1:32124/token',
    'http://user@127.0.0.1:32123/token', 'http:///token',
    'https://127.0.0.1:32123/token', 'http://127.0.0.1:32123/token#fragment',
    'http://127.0.0.1:32123/token?x=%zz',
  ]) {
    assert.deepEqual(requestTarget(target, 32123).path, '/token', target);
    assert.equal(requestTarget(target, 32123).valid, false, target);
  }
});

test('unit: an inbound frame ends before bytes belonging to the next message', () => {
  for (const [headers, frame, body, count] of [
    ['', 0, '', 0],
    ['Content-Length: 0\r\n', 0, '', 0],
    ['Content-Length: 1\r\n', 1, 'x', 1],
    ['Transfer-Encoding: chunked\r\n', 'chunked', '1\r\nx\r\n0\r\n\r\n', 1],
  ] as const) {
    const next = 'GET /next HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n';
    for (const together of [true, false]) {
      const wire = new Wire('request');
      wire.push(Buffer.from('GET /value HTTP/1.1\r\nHost: 127.0.0.1\r\n' + headers + '\r\n' + (together ? body + next : '')));
      wire.begin(frame);
      if (!together) wire.push(Buffer.from(body + next));
      assert.equal(wire.complete(count), true, headers + ' together=' + together);
    }
  }
});

test('unit: a peer response rejects surplus bytes after its fixed-length frame', () => {
  const wire = new Wire();
  wire.push(Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\nxextra'));
  wire.begin(1);
  assert.equal(wire.complete(1), false);
});

test('unit: chunk overhead does not count toward the decoded body limit', () => {
  const head = Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n');
  const chunk = '1\r\nx\r\n';
  for (const [count, tail, complete] of [
    [8192, '0\r\n\r\n', true], [8193, '0\r\n\r\n', false],
    [8192, '0\r\n', false], [8192, '0\r\n\r\nHTTP/1.1 200 OK\r\n', false],
  ] as const) {
    const wire = new Wire();
    wire.push(Buffer.concat([head, Buffer.from(chunk.slice(0, 2))]));
    assert.equal(wire.headValid, true);
    wire.begin('chunked');
    const rest = Buffer.from(chunk.slice(2) + chunk.repeat(count - 1) + tail);
    for (let pos = 0; pos < rest.length; pos += 127) wire.push(rest.subarray(pos, pos + 127));
    assert.equal(wire.complete(count), complete);
  }
});

test('unit: RFC 7636 S256 vector', () => {
  assert.equal(challenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
});

test('unit: capacity preserves live entries and consumption has one owner', () => {
  let now = 0;
  const store = new Store<string>(() => now);
  const keys = Array.from({length: 8}, (_, i) => store.put(String(i)));
  assert.equal(new Set(keys).size, 8);
  assert.equal(store.put('extra'), undefined);
  assert.ok(keys[0] && keys[1]);
  assert.equal(store.take(keys[0]), '0');
  assert.equal(store.take(keys[0]), undefined);
  now = 30_000;
  assert.equal(store.take(keys[1]), undefined);
  assert.ok(store.put('new'));
});

const verifier = 'a'.repeat(41) + '.~';
const form = 'grant_type=authorization_code&code=demo&client_id=demo-client&redirect_uri=callback&code_verifier=' + verifier;
const context = {
  validate: (code: string, redirect: string, proof: string) => code === 'demo' && redirect === 'callback' && proof === verifier,
  admit: () => true,
  issue: () => 'signed',
};
for (const [name, status, error] of [
  ['transport', 400, 'invalid_request'], ['method', 405, 'invalid_request'],
  ['deadline', 408, 'invalid_request'], ['size', 413, 'invalid_request'],
  ['media', 415, 'invalid_request'], ['internal fault', 500, 'server_error'],
] as const) {
  test('unit: token ' + name, () => {
    assert.deepEqual(tokenFault(status), {status, body: {error}});
  });
}

for (const [name, body, error] of [
  ['duplicate', form + '&code=second', 'invalid_request'],
  ['missing verifier', form.slice(0, form.indexOf('&code_verifier=')), 'invalid_request'],
  ['identity precedes grant type', form.replace('demo-client', 'other').replace('authorization_code', 'other'), 'invalid_client'],
  ['grant type', form.replace('authorization_code', 'other'), 'unsupported_grant_type'],
  ['wrong verifier', form.replace(verifier, 'b'.repeat(43)), 'invalid_grant'],
] as const) {
  test('unit: token ' + name, () => {
    assert.deepEqual(tokenResult(body, context), {status: 400, body: {error}});
  });
}

test('unit: token signing returns a bounded success or server error envelope', () => {
  assert.deepEqual(tokenResult(form, {...context, issue() { throw new Error('sign'); }}), {status: 500, body: {error: 'server_error'}});
  assert.deepEqual(tokenResult(form, context), {status: 200, body: {access_token: 'signed', token_type: 'Bearer', expires_in: 30, scope: 'read:value'}});
});

for (const completion of ['finish', 'close', 'abort'] as const) {
  test('unit: token admission releases exactly one permit on ' + completion, () => {
    const permits = new TokenPermits();
    const store = new Store<{clientId: string; redirectUri: string; scope: string; proof: string}>();
    const entry = {clientId: 'demo-client', redirectUri: 'callback', scope: 'read:value', proof: challenge(verifier)};
    const owner = () => {
      const res = new EventEmitter();
      const caller = new AbortController();
      res.once('close', () => caller.abort());
      return {res, caller};
    };
    const held = Array.from({length: 8}, owner);
    const exchangeCode = (code: string, {res, caller}: ReturnType<typeof owner>) =>
      tokenResult(form.replace('code=demo', 'code=' + code), {
        validate: (id, redirect, proof) => validCode(store, id, redirect, proof),
        admit: () => permits.claim(res, caller.signal),
        issue: () => store.take(code) ? 'signed' : undefined,
      });
    const newCode = () => {
      const code = store.put(entry);
      assert.ok(code);
      return code;
    };
    const busy = {status: 503, body: {error: 'temporarily_unavailable'}};
    for (const exchange of held) assert.equal(exchangeCode(newCode(), exchange).status, 200);
    const waiting = newCode();
    assert.deepEqual(exchangeCode(waiting, owner()), busy);
    const first = held[0];
    assert.ok(first);
    if (completion === 'abort') first.caller.abort();
    else first.res.emit(completion);
    assert.equal(exchangeCode(waiting, owner()).status, 200);
    first.res.emit('finish');
    first.res.emit('close');
    first.caller.abort();
    assert.deepEqual(exchangeCode(newCode(), owner()), busy);
  });
}

test('unit: a full table accepts existing codes and rejects the wrong proof without consumption', () => {
  const store = new Store<{clientId: string; redirectUri: string; scope: string; proof: string}>();
  const entry = {clientId: 'demo-client', redirectUri: 'callback', scope: 'read:value', proof: challenge(verifier)};
  const code = store.put(entry);
  assert.ok(code);
  for (let i = 1; i < 8; i++) assert.ok(store.put(entry));
  assert.equal(store.put(entry), undefined);
  assert.equal(validCode(store, code, 'callback', 'b'.repeat(43)), false);
  assert.equal(validCode(store, code, 'wrong', verifier), false);
  assert.equal(validCode(store, code, 'callback', verifier), true);
  assert.ok(store.take(code));
  assert.equal(validCode(store, code, 'callback', verifier), false);
});

const claims = {
  issuer: 'http://127.0.0.1:8001', audience: 'http://127.0.0.1:8003',
  subject: 'demo-user', clientId: 'demo-client', scope: 'read:value',
  expiresAt: 32_000, tokenId: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
};

test('unit: signed tokens enforce audience, scope, signature and exact expiry', () => {
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const check = (token: string, now = 2000) => verifyToken(token, publicKey, claims.issuer, claims.audience, now);
  const token = signToken(claims, privateKey);
  assert.equal(check(token), 'valid');
  assert.equal(check(token, 1999), 'invalid');
  assert.equal(check(token, 32_000), 'invalid');
  const dot = token.indexOf('.');
  const original = token[dot + 1];
  assert.equal(check(token.slice(0, dot + 1) + (original === 'A' ? 'B' : 'A') + token.slice(dot + 2)), 'invalid');
  assert.equal(check(signToken({...claims, audience: claims.issuer}, privateKey)), 'invalid');
  assert.equal(check(signToken({...claims, scope: 'write:value'}, privateKey)), 'scope');
});

test('unit: a signed token expiring during verification is rejected at the cutoff', () => {
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const token = signToken(claims, privateKey);
  const check = (now: number) => verifyToken(token, publicKey, claims.issuer, claims.audience, () => now++);
  assert.equal(check(31_998), 'valid');
  assert.equal(check(31_999), 'invalid');
});

test('unit: token success rejects noncanonical and invalid payload claims', () => {
  const headers = new Map([['content-type', 'application/json;charset=utf-8'], ['cache-control', 'no-store'], ['pragma', 'no-cache']]);
  const envelope = (payload: string) => ({
    status: 200, headers, text: JSON.stringify({
      access_token: Buffer.from(payload).toString('base64url') + '.' + Buffer.alloc(64).toString('base64url'),
      token_type: 'Bearer', expires_in: 30, scope: 'read:value',
    }),
  });
  const check = (payload: string) => access(envelope(payload), claims.issuer, claims.audience, 2000);
  assert.equal(typeof check(JSON.stringify(claims)), 'string');
  for (const payload of ['null', JSON.stringify({...claims, subject: false}),
    JSON.stringify({...claims, issuer: claims.audience}), JSON.stringify({...claims, audience: claims.issuer}),
    JSON.stringify({...claims, clientId: 'other'}), JSON.stringify({...claims, scope: 'write:value'}),
    JSON.stringify({...claims, expiresAt: 2000}), JSON.stringify({...claims, expiresAt: 32_001}),
    JSON.stringify({...claims, tokenId: 'bad'}), JSON.stringify(claims, null, 1)]) {
    assert.throws(() => check(payload), {status: 502});
  }
});

test('unit: upstream semantic errors require exact known envelopes', () => {
  const headers = new Map([['content-type', 'application/json;charset=utf-8'], ['cache-control', 'no-store'], ['pragma', 'no-cache']]);
  assert.equal(access({status: 400, headers, text: '{"error":"invalid_grant"}'}, claims.issuer, claims.audience), undefined);
  assert.equal(authorized({status: 403, headers, text: '{"error":{"code":"insufficient_scope","message":"insufficient_scope"}}'}), false);
  for (const text of ['null', '[]', '{"error":"internal_error"}', '{"error":"invalid_grant","err\\u006fr":"invalid_grant"}']) {
    assert.throws(() => access({status: 400, headers, text}, claims.issuer, claims.audience));
  }
  for (const text of ['false', '[]', '{"error":{"code":"internal_error","message":"internal_error"}}',
    '{"error":{"code":"invalid_token","message":"unexpected"}}']) {
    assert.throws(() => authorized({status: 401, headers, text}));
  }
});

function paddedHead(fields: string, size: number): string {
  const prefix = fields + 'X-Pad: ';
  const suffix = '\r\n\r\n';
  const head = prefix + 'x'.repeat(size - Buffer.byteLength(prefix + suffix)) + suffix;
  assert.equal(Buffer.byteLength(head), size);
  return head;
}

async function settleBatch<T>(operations: Promise<T>[]): Promise<T[]> {
  const outcomes = await Promise.allSettled(operations);
  const failures = outcomes.flatMap(outcome => outcome.status === 'rejected' ? [outcome.reason] : []);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Concurrent fixture operations failed');
  return outcomes.flatMap(outcome => outcome.status === 'fulfilled' ? [outcome.value] : []);
}

async function codeFrom(t: TestContext, client: string) {
  const begin = await exchange(t, client + '/start');
  assert.equal(begin.status, 302);
  const authorize = begin.headers.get('location');
  assert.ok(authorize);
  const next = await exchange(t, authorize);
  assert.equal(next.status, 302);
  const callback = next.headers.get('location');
  assert.ok(callback);
  return {authorize, callback: new URL(callback)};
}

test('integration: independent AS, gateway, resource and user-agent process', async t => {
  const {env, client} = await laboratory(t);
  assert.equal(await start(t, 'run', env, false), '{"value":"authorized"}');
  const {callback} = await codeFrom(t, client);
  assert.equal((await exchange(t, callback.href)).text, '{"value":"authorized"}');
  assert.equal((await exchange(t, callback.href)).status, 400);
});

test('integration: CLI times out a valid late redirect before visiting its destination', async t => {
  let starts = 0;
  let visits = 0;
  const state = randomId();
  const auth = await listener(t, (_req, res) => {
    visits++;
    res.writeHead(302, {Location: client.origin + '/callback?' + new URLSearchParams({code: randomId(), state}), 'Content-Length': 0}).end();
  });
  const client = await listener(t, (req, res, guard) => {
    if (req.url !== '/start') {
      const text = '{"value":"authorized"}';
      res.writeHead(200, {'Content-Type': 'application/json;charset=utf-8', 'Content-Length': text.length}).end(text);
      return;
    }
    starts++;
    const timer = setTimeout(() => guard(() => {
      const query = new URLSearchParams({response_type: 'code', client_id: 'demo-client',
        redirect_uri: client.origin + '/callback', scope: 'read:value', state,
        code_challenge: challenge(verifier), code_challenge_method: 'S256'});
      res.writeHead(302, {Location: auth.origin + '/authorize?' + query, 'Content-Length': 0}).end();
    }), 700);
    res.once('close', () => clearTimeout(timer));
  });
  const resource = await listener(t);
  await startProcess(t, 'run', {
    AUTH_ORIGIN: auth.origin, CLIENT_ORIGIN: client.origin, RESOURCE_ORIGIN: resource.origin,
  }, false).expectAuthorizationFailure();
  assert.equal(starts, 1);
  assert.equal(visits, 0);
});

test('integration: CLI rejects malformed callback redirects before sending them', async t => {
  const state = randomId();
  let authVisits = 0;
  let callbackVisits = 0;
  let suffix = '';
  const auth = await listener(t, (_req, res) => {
    authVisits++;
    const location = client.origin + '/callback?code=' + randomId() + suffix;
    res.writeHead(302, {Location: location, 'Content-Length': 0}).end();
  });
  const client = await listener(t, (req, res) => {
    if (req.url !== '/start') {
      callbackVisits++;
      res.writeHead(404).end();
      return;
    }
    const query = new URLSearchParams({response_type: 'code', client_id: 'demo-client',
      redirect_uri: client.origin + '/callback', scope: 'read:value', state,
      code_challenge: challenge(verifier), code_challenge_method: 'S256'});
    res.writeHead(302, {Location: auth.origin + '/authorize?' + query, 'Content-Length': 0}).end();
  });
  const resource = await listener(t);
  const env = {AUTH_ORIGIN: auth.origin, CLIENT_ORIGIN: client.origin, RESOURCE_ORIGIN: resource.origin};
  const malformed = ['&state=' + state + '&access_token=fixture', '&state=' + state + '&state=' + state,
    '&state=' + randomId()];
  for (const [index, bad] of malformed.entries()) {
    suffix = bad;
    await startProcess(t, 'run', env, false).expectAuthorizationFailure();
    assert.equal(authVisits, index + 1);
    assert.equal(callbackVisits, 0);
  }
});

test('integration: wrong redirect stays local and a captured code requires the verifier', async t => {
  const {auth, client} = await laboratory(t);
  let visits = 0;
  const trap = await listener(t, (_req, res) => { visits++; res.writeHead(204).end(); });
  const args = new URLSearchParams({response_type: 'code', client_id: 'demo-client',
    redirect_uri: client + '/callback', scope: 'read:value', state: randomId(),
    code_challenge: challenge(verifier), code_challenge_method: 'S256'});
  const target = auth + '/authorize?';
  assert.equal((await exchange(t, target + args + '&state=' + randomId())).status, 400);
  const wrong = new URLSearchParams(args);
  wrong.set('redirect_uri', trap.origin + '/callback');
  const refusal = await exchange(t, target + wrong);
  assert.equal(refusal.status, 400);
  assert.equal(refusal.headers.get('location'), null);
  assert.equal(visits, 0);
  const newCode = async () => {
    const result = await exchange(t, target + args);
    assert.equal(result.status, 302);
    const code = new URL(result.headers.get('location') ?? '').searchParams.get('code');
    assert.ok(code);
    return code;
  };

  const code = await newCode();
  for (let i = 1; i < 8; i++) await newCode();
  assert.equal((await exchange(t, target + args)).status, 503);
  const body = new URLSearchParams({grant_type: 'authorization_code', client_id: 'demo-client', code,
    redirect_uri: client + '/callback', code_verifier: verifier});
  const headers = {'Content-Type': 'application/x-www-form-urlencoded'};
  const swap = (text: string) => exchange(t, auth + '/token', {method: 'POST', headers, body: text});
  assert.equal((await swap(body.toString().split('&code_verifier=')[0] ?? '')).text, '{"error":"invalid_request"}');
  assert.equal((await swap(body + '&code=duplicate')).text, '{"error":"invalid_request"}');
  const invalid = new URLSearchParams(body);
  invalid.set('code_verifier', 'b'.repeat(43));
  assert.equal((await swap(invalid.toString())).text, '{"error":"invalid_grant"}');

  const results = await settleBatch([swap(body.toString()), swap(body.toString())]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 400]);
  assert.equal(results.find(result => result.status === 400)?.text, '{"error":"invalid_grant"}');
  assert.equal(results.find(result => result.status === 200)?.headers.get('cache-control'), 'no-store');
});

test('integration: application counts the full serialized inbound header section', async t => {
  const {client} = await laboratory(t);
  const fields = 'GET /start HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n';
  const accepted = await raw(t, client, paddedHead(fields, 8192));
  assert.match(accepted, /^HTTP\/1\.1 302 /);
  assert.match(accepted, /\r\nLocation: http:\/\/127\.0\.0\.1:/i);
  const rejected = await raw(t, client, paddedHead(fields, 8193));
  assert.match(rejected, /^HTTP\/1\.1 400 /);
  assert.ok(rejected.endsWith('{"error":{"code":"invalid_request","message":"invalid_request"}}'));
});

test('integration: token parser rejection leaves code available for one valid exchange', async t => {
  const {auth, client} = await laboratory(t);
  const args = new URLSearchParams({response_type: 'code', client_id: 'demo-client',
    redirect_uri: client + '/callback', scope: 'read:value', state: randomId(),
    code_challenge: challenge(verifier), code_challenge_method: 'S256'});
  for (const [bad, status] of [['Bad@Header: x', 400], ['X-Long: ' + 'x'.repeat(9000), 431]]) {
    const issued = await exchange(t, auth + '/authorize?' + args);
    assert.equal(issued.status, 302);
    const code = new URL(issued.headers.get('location') ?? '').searchParams.get('code');
    assert.ok(code);
    const form = new URLSearchParams({grant_type: 'authorization_code', client_id: 'demo-client', code,
      redirect_uri: client + '/callback', code_verifier: verifier}).toString();
    const wire = await raw(t, auth, 'POST /token HTTP/1.1\r\nHost: ' + new URL(auth).host +
      '\r\n' + bad + '\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ' +
      Buffer.byteLength(form) + '\r\nConnection: close\r\n\r\n' + form);
    const boundary = wire.indexOf('\r\n\r\n');
    assert.ok(boundary > 0);
    const head = wire.slice(0, boundary);
    assert.ok(head.startsWith('HTTP/1.1 ' + status + ' '));
    assert.doesNotMatch(head, /\r\n(?:content-type|cache-control|pragma):/i);
    assert.equal(wire.slice(boundary + 4), '');
    const result = await exchange(t, auth + '/token', {method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'}, body: form});
    assert.equal(result.status, 200);
  }
});

test('integration: malformed or omitted Host preserves token routing and leaves the code available for one exchange', async t => {
  const {auth, client, resource} = await laboratory(t);
  const args = new URLSearchParams({response_type: 'code', client_id: 'demo-client',
    redirect_uri: client + '/callback', scope: 'read:value', state: randomId(),
    code_challenge: challenge(verifier), code_challenge_method: 'S256'});
  const issued = await exchange(t, auth + '/authorize?' + args);
  assert.equal(issued.status, 302);
  const code = new URL(issued.headers.get('location') ?? '').searchParams.get('code');
  assert.ok(code);

  const form = new URLSearchParams({grant_type: 'authorization_code', client_id: 'demo-client', code,
    redirect_uri: client + '/callback', code_verifier: verifier}).toString();
  const type = 'application/x-www-form-urlencoded';
  const formHeaders = 'Content-Type: ' + type + '\r\nContent-Length: ' + Buffer.byteLength(form) + '\r\n';
  const close = 'Connection: close\r\n\r\n';
  for (const [request, status] of [
    ['POST /token HTTP/1.1\r\nHost: 127.0.0.1, 127.0.0.2\r\n' + formHeaders + close + form, 400],
    ['POST /token HTTP/1.1\r\n' + formHeaders + close + form, 400],
    ['GET /token HTTP/1.1\r\n' + close, 405],
  ] as const) {
    const wire = await raw(t, auth, request);
    const [headers, body] = wire.split('\r\n\r\n');
    assert.ok(headers);
    assert.ok(headers.startsWith('HTTP/1.1 ' + status + ' '), wire);
    assert.match(headers, /(?:^|\r\n)Content-Type: application\/json;charset=utf-8(?:\r\n|$)/i);
    assert.match(headers, /(?:^|\r\n)Cache-Control: no-store(?:\r\n|$)/i);
    assert.match(headers, /(?:^|\r\n)Pragma: no-cache(?:\r\n|$)/i);
    if (status === 405) assert.match(headers, /(?:^|\r\n)Allow: POST(?:\r\n|$)/i);
    assert.equal(body, '{"error":"invalid_request"}');
  }

  const swap = () => exchange(t, auth + '/token', {method: 'POST', headers: {'Content-Type': type}, body: form});
  const result = await swap();
  assert.equal(result.status, 200);
  assert.ok(access({...result, headers: new Map(result.headers)}, auth, resource));
  const replay = await swap();
  assert.equal(replay.status, 400);
  assert.equal(replay.text, '{"error":"invalid_grant"}');
});

test('integration: a raw Latin-1 space in token media leaves the issued code available', async t => {
  const {auth, client} = await laboratory(t);
  const args = new URLSearchParams({response_type: 'code', client_id: 'demo-client',
    redirect_uri: client + '/callback', scope: 'read:value', state: randomId(),
    code_challenge: challenge(verifier), code_challenge_method: 'S256'});
  const issued = await exchange(t, auth + '/authorize?' + args);
  assert.equal(issued.status, 302);
  const code = new URL(issued.headers.get('location') ?? '').searchParams.get('code');
  assert.ok(code);
  const form = new URLSearchParams({grant_type: 'authorization_code', client_id: 'demo-client', code,
    redirect_uri: client + '/callback', code_verifier: verifier}).toString();
  const type = 'application/x-www-form-urlencoded';
  const wire = await raw(t, auth, Buffer.from('POST /token HTTP/1.1\r\nHost: ' + new URL(auth).host +
    '\r\nContent-Type: ' + type + ';charset\xa0=utf-8\r\nContent-Length: ' +
    Buffer.byteLength(form) + '\r\nConnection: close\r\n\r\n' + form, 'latin1'));
  assert.match(wire, /^HTTP\/1\.1 415 /);
  assert.match(wire, /Cache-Control: no-store/i);
  assert.match(wire, /Pragma: no-cache/i);
  assert.ok(wire.endsWith('{"error":"invalid_request"}'));
  assert.equal((await exchange(t, auth + '/token', {method: 'POST', headers: {'Content-Type': type}, body: form})).status, 200);
});

const malformedConnections = ['clo se', '\xff'];

test('integration: malformed Connection options leave each issued token code redeemable', async t => {
  const {auth, client} = await laboratory(t);
  for (const connection of malformedConnections) {
    const args = new URLSearchParams({response_type: 'code', client_id: 'demo-client',
      redirect_uri: client + '/callback', scope: 'read:value', state: randomId(),
      code_challenge: challenge(verifier), code_challenge_method: 'S256'});
    const issued = await exchange(t, auth + '/authorize?' + args);
    assert.equal(issued.status, 302);
    const code = new URL(issued.headers.get('location') ?? '').searchParams.get('code');
    assert.ok(code);
    const form = new URLSearchParams({grant_type: 'authorization_code', client_id: 'demo-client', code,
      redirect_uri: client + '/callback', code_verifier: verifier}).toString();
    const type = 'application/x-www-form-urlencoded';
    const wire = await raw(t, auth, Buffer.from('POST /token HTTP/1.1\r\nHost: ' + new URL(auth).host +
      '\r\nContent-Type: ' + type + '\r\nContent-Length: ' + Buffer.byteLength(form) +
      '\r\nConnection: ' + connection + '\r\n\r\n' + form, 'latin1'));
    const [headers, body] = wire.split('\r\n\r\n');
    assert.ok(headers);
    assert.match(headers, /^HTTP\/1\.1 400 /);
    assert.match(headers, /\r\nContent-Type: application\/json;charset=utf-8(?:\r\n|$)/i);
    assert.match(headers, /\r\nCache-Control: no-store(?:\r\n|$)/i);
    assert.match(headers, /\r\nPragma: no-cache(?:\r\n|$)/i);
    assert.equal(body, '{"error":"invalid_request"}');
    const result = await exchange(t, auth + '/token', {method: 'POST', headers: {'Content-Type': type}, body: form});
    assert.equal(result.status, 200);
  }
});

test('integration: resource rejects a damaged signature, the wrong audience and wrong scope', async t => {
  const {resource, auth, env} = await laboratory(t);
  const key = createPrivateKey(readFileSync(join(env.KEY_DIR, 'private.pem')));
  const current = {...claims, issuer: auth, audience: resource, expiresAt: Date.now() + 20_000};
  const valid = signToken(current, key);
  const dot = valid.indexOf('.');
  const tampered = valid.slice(0, dot + 1) + (valid[dot + 1] === 'A' ? 'B' : 'A') + valid.slice(dot + 2);
  for (const [token, status] of [
    [valid, 200], [tampered, 401], [signToken({...current, audience: auth}, key), 401],
    [signToken({...current, scope: 'write:value'}, key), 403],
  ] as const) {
    assert.equal((await exchange(t, resource + '/value', {headers: {Authorization: 'Bearer ' + token}})).status, status);
  }
});

test('integration: gateway makes no token request for unknown state and never follows a peer redirect', async t => {
  let tokenRequests = 0;
  let redirectVisits = 0;
  const destination = await listener(t, (_req, res) => { redirectVisits++; res.writeHead(204).end(); });
  const peer = await listener(t, (req, res) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/token');
    tokenRequests++;
    req.resume();
    res.writeHead(302, {Location: destination.origin + '/unexpected', 'Content-Length': '0'}).end();
  });
  const reserve = await listener(t);
  await reserve.close();
  const env = {AUTH_ORIGIN: peer.origin, CLIENT_ORIGIN: reserve.origin, RESOURCE_ORIGIN: destination.origin,
    PORT: new URL(reserve.origin).port};
  const client = await start(t, 'client', env);
  const initial = await exchange(t, client + '/start');
  assert.equal(initial.status, 302);
  const state = new URL(initial.headers.get('location') ?? '').searchParams.get('state');
  assert.ok(state);
  const code = randomId();
  const callback = client + '/callback?code=' + code + '&state=';
  assert.equal((await exchange(t, callback + randomId())).status, 400);
  assert.equal(tokenRequests, 0);
  assert.equal((await exchange(t, callback + state)).text, '{"error":{"code":"upstream_failure","message":"upstream_failure"}}');
  assert.equal(tokenRequests, 1);
  assert.equal(redirectVisits, 0);
  assert.equal((await exchange(t, callback + state)).status, 400);
  assert.equal(tokenRequests, 1);
});

test('integration: token transport envelopes are exact on routed HTTP errors', async t => {
  const {auth} = await laboratory(t);
  const host = new URL(auth).host;
  const formType = 'Content-Type: application/x-www-form-urlencoded\r\n';
  for (const [method, target, other, status] of [
    ['GET', '/token', '', 405],
    ['POST', '/token#fragment', formType + 'Content-Length: 0\r\n', 400],
    ['POST', '/token?x=1', formType + 'Content-Length: 0\r\n', 400],
    ['POST', '/token', formType + 'Content-Length: 0\r\nAuthorization: Basic unsupported\r\n', 400],
    ['POST', '/token', formType + 'Content-Length: 0\r\nExpect: 100-continue\r\n', 400],
    ['POST', '/token', formType + 'Content-Length: 0\r\nConnection: upgrade\r\nUpgrade: demo\r\n', 400],
    ['POST', '/token', formType + 'Content-Length: 0\r\nX-Test: x\r\nx-test: y\r\n', 400],
    ['POST', '/token', formType + 'Content-Length: 8193\r\n', 413],
    ['POST', '/token', 'Content-Type: text/plain\r\nContent-Length: 0\r\n', 415],
    ['POST', '/token', formType + 'Content-Length: 1\r\n', 408],
  ] as const) {
    const wire = await raw(t, auth, method + ' ' + target + ' HTTP/1.1\r\nHost: ' + host + '\r\n' + other + '\r\n');
    assert.ok(wire.startsWith('HTTP/1.1 ' + status), wire);
    assert.match(wire, /Cache-Control: no-store/i);
    assert.match(wire, /Pragma: no-cache/i);
    if (status === 405) assert.match(wire, /Allow: POST/i);
    assert.ok(wire.endsWith('{"error":"invalid_request"}'), wire);
  }
});

test('integration: absolute-form token errors leave the code available for local redemption', async t => {
  const {auth, client, resource} = await laboratory(t);
  const args = new URLSearchParams({response_type: 'code', client_id: 'demo-client',
    redirect_uri: client + '/callback', scope: 'read:value', state: randomId(),
    code_challenge: challenge(verifier), code_challenge_method: 'S256'});
  const issued = await exchange(t, auth + '/authorize?' + args);
  assert.equal(issued.status, 302);
  const code = new URL(issued.headers.get('location') ?? '').searchParams.get('code');
  assert.ok(code);
  const form = new URLSearchParams({grant_type: 'authorization_code', client_id: 'demo-client', code,
    redirect_uri: client + '/callback', code_verifier: verifier}).toString();
  const authHost = new URL(auth).host;
  const send = (method: string, target: string, hostFields: string) => raw(t, auth,
    method + ' ' + target + ' HTTP/1.1\r\n' + hostFields +
    'Content-Type: application/x-www-form-urlencoded\r\nContent-Length: ' +
    Buffer.byteLength(form) + '\r\nConnection: close\r\n\r\n' + form);
  const host = 'Host: ' + authHost + '\r\n';
  for (const [method, target, hostFields, status] of [
    ['GET', auth + '/token', host, 405],
    ['GET', resource + '/token?x=1', host, 405],
    ['POST', auth + '/token?x=1', host, 400],
    ['POST', resource + '/token', host, 400],
    ['POST', auth + '/token', '', 400],
    ['POST', auth + '/token', host + host, 400],
  ] as const) {
    const wire = await send(method, target, hostFields);
    const [head, body] = wire.split('\r\n\r\n');
    assert.ok(head && head.startsWith('HTTP/1.1 ' + status + ' '), wire);
    assert.match(head, /\r\nContent-Type: application\/json;charset=utf-8(?:\r\n|$)/i);
    assert.match(head, /\r\nCache-Control: no-store(?:\r\n|$)/i);
    assert.match(head, /\r\nPragma: no-cache(?:\r\n|$)/i);
    if (status === 405) assert.match(head, /\r\nAllow: POST(?:\r\n|$)/i);
    assert.equal(body, '{"error":"invalid_request"}');
  }
  // The request-target authority takes precedence over this other valid Host.
  const accepted = await send('POST', auth + '/token', 'Host: ' + new URL(resource).host + '\r\n');
  const [head, body] = accepted.split('\r\n\r\n');
  assert.ok(head && head.startsWith('HTTP/1.1 200 '), accepted);
  assert.match(head, /\r\nContent-Type: application\/json;charset=utf-8(?:\r\n|$)/i);
  assert.match(head, /\r\nCache-Control: no-store(?:\r\n|$)/i);
  assert.match(head, /\r\nPragma: no-cache(?:\r\n|$)/i);
  assert.ok(body);
  assert.ok(access({status: 200, headers: new Map([
    ['content-type', 'application/json;charset=utf-8'], ['cache-control', 'no-store'], ['pragma', 'no-cache'],
  ]), text: body}, auth, resource));
});

function oneByteChunks(payload: string): string {
  return Array.from(payload, char => '1\r\n' + char + '\r\n').join('') + '0\r\n\r\n';
}

test('integration: chunked token transport counts payload bytes and rejects fatal UTF-8', async t => {
  const {auth} = await laboratory(t);
  const head = 'POST /token HTTP/1.1\r\nHost: ' + new URL(auth).host +
    '\r\nConnection: close\r\nContent-Type: application/x-www-form-urlencoded\r\n';
  const send = (body: string) => raw(t, auth, head + 'Transfer-Encoding: chunked\r\n\r\n' + oneByteChunks(body));
  const wrongGrant = 'grant_type=other&client_id=demo-client&code=demo&redirect_uri=callback&code_verifier=';
  const bounded = await send(wrongGrant.padEnd(8192, 'a'));
  assert.match(bounded, /^HTTP\/1\.1 400 /);
  assert.ok(bounded.endsWith('{"error":"unsupported_grant_type"}'));
  const oversized = await send(wrongGrant.padEnd(8193, 'a'));
  assert.match(oversized, /^HTTP\/1\.1 413 /);
  assert.ok(oversized.endsWith('{"error":"invalid_request"}'));
  const declaredOversized = await raw(t, auth, head + 'Transfer-Encoding: chunked\r\n\r\n2001\r\n');
  assert.match(declaredOversized, /^HTTP\/1\.1 413 /);
  assert.ok(declaredOversized.endsWith('{"error":"invalid_request"}'));

  const invalid = Buffer.concat([Buffer.from(wrongGrant), Buffer.from([0xff])]);
  const malformed = await raw(t, auth, Buffer.concat([
    Buffer.from(head + 'Content-Length: ' + invalid.length + '\r\n\r\n'), invalid,
  ]));
  assert.match(malformed, /^HTTP\/1\.1 400 /);
  assert.ok(malformed.endsWith('{"error":"invalid_request"}'));
});

test('integration: detached CONNECT and bodyless framing obey route and method validation', async t => {
  const {client} = await laboratory(t);
  const header = ' HTTP/1.1\r\nHost: ' + new URL(client).host + '\r\nConnection: close\r\n';
  const connect = await raw(t, client, 'CONNECT ' + new URL(client).host + header + '\r\n');
  assert.match(connect, /^HTTP\/1\.1 404 /);
  assert.ok(connect.endsWith('{"error":{"code":"not_found","message":"not_found"}}'));
  for (const frame of ['Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n', 'Content-Length: 1\r\n\r\nx']) {
    const replied = await raw(t, client, 'GET /start' + header + frame);
    assert.match(replied, /^HTTP\/1\.1 400 /);
    assert.ok(replied.endsWith('{"error":{"code":"invalid_request","message":"invalid_request"}}'));
  }
});

for (const event of ['connect', 'upgrade'] as const) {
  test('integration: pipelined ' + event + ' leaves the first response in control', async t => {
    const origin = await start(t, 'test/fixture', {PORT: '0'});
    const host = new URL(origin).host;
    const headers = ' HTTP/1.1\r\nHost: ' + host + '\r\n';
    const first = 'GET /value' + headers + (event === 'upgrade' ? 'Content-Length: 0\r\n' : '') + '\r\n';
    const second = event === 'connect'
      ? 'CONNECT ' + host + headers + '\r\n'
      : 'GET /value' + headers + 'Connection: Upgrade\r\nUpgrade: demo\r\n\r\n';
    const reply = await raw(t, origin, first + second);
    assert.match(reply, /^HTTP\/1\.1 200 /);
    assert.equal(reply.slice(reply.indexOf('\r\n\r\n') + 4), '{"value":"authorized"}');
    const observed = await exchange(t, origin + '/observed');
    assert.equal(observed.status, 200);
    assert.equal(observed.text, event === 'connect'
      ? '{"handled":1,"connect":1,"upgrade":0}'
      : '{"handled":1,"connect":0,"upgrade":1}');
  });
}

test('integration: detached peer resets leave the authorization service and active flow healthy', async t => {
  const {auth, client} = await laboratory(t);
  const {callback} = await codeFrom(t, client);
  const host = new URL(auth).host;
  const reset = (request: string) => raw(t, auth, request, true);
  const version = ' HTTP/1.1\r\nHost: ' + host + '\r\n';
  const [active] = await settleBatch([
    exchange(t, callback.href),
    reset('CONNECT ' + host + version + '\r\n').then(() => undefined),
    reset('GET /authorize' + version + 'Connection: Upgrade\r\nUpgrade: demo\r\n\r\n').then(() => undefined),
  ]);
  assert.ok(active);
  assert.equal(active.status, 200);
  assert.equal(active.text, '{"value":"authorized"}');
  const next = await codeFrom(t, client);
  assert.equal((await exchange(t, next.callback.href)).text, '{"value":"authorized"}');
});

async function newCallback(t: TestContext, client: string): Promise<string> {
  const initial = await exchange(t, client + '/start');
  assert.equal(initial.status, 302);
  const state = new URL(initial.headers.get('location') ?? '').searchParams.get('state');
  assert.ok(state);
  return client + '/callback?code=' + randomId() + '&state=' + state;
}

for (const boundedHop of ['token', 'resource']) {
  test('integration: gateway enforces the serialized header boundary at the ' + boundedHop + ' response', async t => {
    let size = 8193;
    let token = '';
    let tokenBody = '';
    let resourceVisits = 0;
    const value = '{"value":"authorized"}';
    const cache = 'Cache-Control: no-store\r\nPragma: no-cache\r\n';
    const reply = (body: () => string, hop: string) =>
      (req: import('node:http').IncomingMessage, _res: import('node:http').ServerResponse,
        guard: (action: () => void) => void) => {
        req.once('end', () => guard(() => {
          if (req.url !== '/native-probe') {
            if (hop === 'resource') {
              assert.equal(req.url, '/value');
              assert.equal(req.method, 'GET');
              assert.equal(req.headers.authorization, 'Bearer ' + token);
              resourceVisits++;
            } else {
              assert.equal(req.url, '/token');
              assert.equal(req.method, 'POST');
            }
          }
          const text = body();
          const fields = 'HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\n' +
            'Connection: close\r\nContent-Length: ' + Buffer.byteLength(text) + '\r\n' +
            (hop === 'token' ? cache : '');
          req.socket.end((hop === boundedHop ? paddedHead(fields, size) : fields + '\r\n') + text);
        }));
        req.resume();
      };
    const auth = await listener(t, reply(() => tokenBody, 'token'));
    const resource = await listener(t, reply(() => value, 'resource'));
    const {privateKey} = generateKeyPairSync('ed25519');
    token = signToken({...claims, issuer: auth.origin, audience: resource.origin,
      expiresAt: Date.now() + 20_000}, privateKey);
    tokenBody = JSON.stringify({access_token: token, token_type: 'Bearer', expires_in: 30, scope: 'read:value'});
    const peer = boundedHop === 'token' ? auth.origin : resource.origin;
    assert.equal(await nativeStatus(t, peer + '/native-probe'), 200, 'Node must parse the 8193-byte response');

    const reserve = await listener(t);
    await reserve.close();
    const client = await start(t, 'client', {AUTH_ORIGIN: auth.origin, CLIENT_ORIGIN: reserve.origin,
      RESOURCE_ORIGIN: resource.origin, PORT: new URL(reserve.origin).port});
    const rejected = await exchange(t, await newCallback(t, client));
    assert.equal(rejected.status, 502);
    assert.equal(rejected.text, '{"error":{"code":"upstream_failure","message":"upstream_failure"}}');
    const afterRejected = boundedHop === 'token' ? 0 : 1;
    assert.equal(resourceVisits, afterRejected);

    size = 8192;
    const accepted = await exchange(t, await newCallback(t, client));
    assert.equal(accepted.status, 200);
    assert.equal(accepted.text, value);
    assert.equal(resourceVisits, afterRejected + 1);
  });
}

test('integration: gateway accepts the decoded chunk limit and rejects invalid token claims before forwarding', async t => {
  let resourceVisits = 0;
  let frame = '';
  let mediaType = 'application/json;charset=utf-8';
  const resource = await listener(t, (_req, res) => {
    resourceVisits++;
    const text = '{"value":"authorized"}';
    res.writeHead(200, {'Content-Type': 'application/json;charset=utf-8', 'Content-Length': text.length}).end(text);
  });
  const peer = await listener(t, (req, _res, guard) => {
    req.once('end', () => guard(() => {
      // Send exact wire bytes without Node re-encoding the hand-built chunks.
      req.socket.end(Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: ' + mediaType + '\r\n' +
        'Cache-Control: no-store\r\nPragma: no-cache\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n' + frame, 'latin1'));
    }));
    req.resume();
  });
  const reserve = await listener(t);
  await reserve.close();
  const client = await start(t, 'client', {AUTH_ORIGIN: peer.origin, CLIENT_ORIGIN: reserve.origin,
    RESOURCE_ORIGIN: resource.origin, PORT: new URL(reserve.origin).port});
  const {privateKey} = generateKeyPairSync('ed25519');
  const token = signToken({...claims, issuer: peer.origin, audience: resource.origin,
    expiresAt: Date.now() + 20_000}, privateKey);
  const envelope = (access_token: string) => JSON.stringify({access_token, token_type: 'Bearer', expires_in: 30, scope: 'read:value'});
  const good = envelope(token);
  frame = oneByteChunks(good);
  mediaType = 'application/json;charset\xa0=utf-8';
  const malformedMedia = await exchange(t, await newCallback(t, client));
  assert.equal(malformedMedia.status, 502);
  assert.equal(malformedMedia.text, '{"error":{"code":"upstream_failure","message":"upstream_failure"}}');
  assert.equal(resourceVisits, 0);
  mediaType = 'application/json;charset=utf-8';
  frame = oneByteChunks(good.padEnd(8192));
  assert.equal((await exchange(t, await newCallback(t, client))).text, '{"value":"authorized"}');
  assert.equal(resourceVisits, 1);
  for (const bad of [oneByteChunks(good.padEnd(8193)),
    oneByteChunks(envelope('bnVsbA.' + Buffer.alloc(64).toString('base64url'))),
    oneByteChunks(good).slice(0, -2),
    oneByteChunks(good) + 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n']) {
    frame = bad;
    const result = await exchange(t, await newCallback(t, client));
    assert.equal(result.status, 502);
    assert.equal(resourceVisits, 1);
  }
});

test('integration: callback rejects malformed peer headers and invalid resource responses, then recovers all eight permits', async t => {
  const jsonMedia = 'application/json;charset=utf-8';
  const success = '{"value":"authorized"}';
  const cases = [
    {name: 'wrong media', status: 200, media: 'text/plain', body: success},
    {name: 'duplicate keys', status: 200, media: jsonMedia, body: '{"value":"authorized","value":"authorized"}'},
    {name: 'malformed UTF-8', status: 200, media: jsonMedia,
      body: Buffer.concat([Buffer.from(success), Buffer.from([0xff])])},
    {name: 'oversized JSON', status: 200, media: jsonMedia, body: success.padEnd(8193)},
    {name: 'extra field', status: 200, media: jsonMedia, body: '{"value":"authorized","detail":"fixture"}'},
    {name: 'unauthenticated', status: 401, media: jsonMedia,
      body: '{"error":{"code":"invalid_token","message":"invalid_token"}}'},
    {name: 'insufficient scope', status: 403, media: jsonMedia,
      body: '{"error":{"code":"insufficient_scope","message":"insufficient_scope"}}'},
  ];
  let resourceReply: (typeof cases)[number] | undefined;
  let duplicateAt: 'token' | 'resource' | undefined;
  let malformedConnection: string | undefined;
  let token = '';
  let tokenVisits = 0;
  let resourceVisits = 0;
  const recovery = new Set<import('node:http').ServerResponse>();
  const resource = await listener(t, (req, res) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/value');
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    assert.ok(++resourceVisits <= tokenVisits);
    if (duplicateAt === 'resource') {
      res.writeHead(200, ['Content-Type', jsonMedia, 'Content-Type', jsonMedia,
        'Content-Length', String(Buffer.byteLength(success))]).end(success);
      return;
    }
    if (resourceReply) {
      const {status, media, body} = resourceReply;
      const authenticate = status === 401 ? { 'WWW-Authenticate': 'Bearer error="invalid_token"' } :
        status === 403 ? { 'WWW-Authenticate': 'Bearer error="insufficient_scope"' } : {};
      res.writeHead(status, {'Content-Type': media, 'Content-Length': Buffer.byteLength(body), ...authenticate}).end(body);
      return;
    }
    recovery.add(res);
    res.once('close', () => { recovery.delete(res); });
    if (recovery.size === 8) {
      for (const response of recovery) {
        response.writeHead(200, {'Content-Type': jsonMedia, 'Content-Length': Buffer.byteLength(success)}).end(success);
      }
    }
  });
  const auth = await listener(t, (req, res, guard) => {
    req.once('end', () => guard(() => {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/token');
      tokenVisits++;
      const body = JSON.stringify({access_token: token, token_type: 'Bearer', expires_in: 30, scope: 'read:value'});
      if (malformedConnection !== undefined) {
        req.socket.end(Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\n' +
          'Cache-Control: no-store\r\nPragma: no-cache\r\nContent-Length: ' + Buffer.byteLength(body) +
          '\r\nConnection: ' + malformedConnection + '\r\n\r\n' + body, 'latin1'));
        return;
      }
      if (duplicateAt === 'token') {
        res.writeHead(200, ['Content-Type', jsonMedia, 'Content-Type', jsonMedia,
          'Content-Length', String(Buffer.byteLength(body)), 'Cache-Control', 'no-store', 'Pragma', 'no-cache']).end(body);
        return;
      }
      res.writeHead(200, {'Content-Type': jsonMedia, 'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store', Pragma: 'no-cache'}).end(body);
    }));
    req.resume();
  });
  const {privateKey} = generateKeyPairSync('ed25519');
  token = signToken({...claims, issuer: auth.origin, audience: resource.origin,
    expiresAt: Date.now() + 20_000}, privateKey);
  const reserve = await listener(t);
  await reserve.close();
  const client = await start(t, 'client', {AUTH_ORIGIN: auth.origin, CLIENT_ORIGIN: reserve.origin,
    RESOURCE_ORIGIN: resource.origin, PORT: new URL(reserve.origin).port});
  for (const [hop, expectedResourceVisits] of [['token', 0], ['resource', 1]] as const) {
    duplicateAt = hop;
    const result = await exchange(t, await newCallback(t, client));
    assert.equal(result.status, 502, hop);
    assert.equal(result.text, '{"error":{"code":"upstream_failure","message":"upstream_failure"}}', hop);
    assert.equal(resourceVisits, expectedResourceVisits, hop);
    assert.equal(tokenVisits, expectedResourceVisits + 1, hop);
  }
  duplicateAt = undefined;
  for (const [index, fixture] of cases.entries()) {
    resourceReply = fixture;
    const result = await exchange(t, await newCallback(t, client));
    assert.equal(result.status, 502, fixture.name);
    assert.equal(result.text, '{"error":{"code":"upstream_failure","message":"upstream_failure"}}', fixture.name);
    assert.equal(tokenVisits, index + 3, fixture.name);
    assert.equal(resourceVisits, index + 2, fixture.name);
  }
  for (const [index, connection] of malformedConnections.entries()) {
    malformedConnection = connection;
    const result = await exchange(t, await newCallback(t, client));
    assert.equal(result.status, 502, connection);
    assert.equal(result.text, '{"error":{"code":"upstream_failure","message":"upstream_failure"}}');
    assert.equal(tokenVisits, cases.length + 3 + index);
    assert.equal(resourceVisits, cases.length + 1);
  }
  malformedConnection = undefined;
  resourceReply = undefined;
  const urls = await settleBatch(Array.from({length: 8}, () => newCallback(t, client)));
  const recovered = await settleBatch(urls.map(url => exchange(t, url)));
  for (const result of recovered) {
    assert.equal(result.status, 200);
    assert.equal(result.text, success);
  }
  assert.equal(tokenVisits, cases.length + malformedConnections.length + 10);
  assert.equal(resourceVisits, cases.length + 9);
});

test('integration: over-cap wire JSON retains the same decoded token response shape', async t => {
  let resourceVisits = 0;
  let payload = '';
  const resource = await listener(t, (_req, res) => { resourceVisits++; res.writeHead(500).end(); });
  const peer = await listener(t, (req, res) => {
    req.resume();
    res.writeHead(200, {'Content-Type': 'application/json;charset=utf-8', 'Cache-Control': 'no-store',
      Pragma: 'no-cache', 'Content-Length': Buffer.byteLength(payload)}).end(payload);
  });
  const reserve = await listener(t);
  await reserve.close();
  const client = await start(t, 'client', {AUTH_ORIGIN: peer.origin, CLIENT_ORIGIN: reserve.origin,
    RESOURCE_ORIGIN: resource.origin, PORT: new URL(reserve.origin).port});
  const {privateKey} = generateKeyPairSync('ed25519');
  const token = signToken({...claims, scope: 'read:value', issuer: peer.origin, audience: resource.origin,
    expiresAt: Date.now() + 20_000}, privateKey);
  const normal = JSON.stringify({access_token: token, token_type: 'Bearer', expires_in: 30, scope: 'read:value'});
  // JSON whitespace extends an otherwise identical maximally escaped document.
  payload = normal.replace(/"(?:[^"\\]|\\.)*"/g, match => {
    const value: unknown = JSON.parse(match);
    assert.equal(typeof value, 'string');
    if (typeof value !== 'string') throw new Error('Expected JSON string token');
    return '"' + Array.from(value, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '"';
  }).padEnd(8193);
  assert.deepEqual(JSON.parse(payload), JSON.parse(normal));
  const initial = await exchange(t, client + '/start');
  const state = new URL(initial.headers.get('location') ?? '').searchParams.get('state');
  assert.ok(state);
  const result = await exchange(t, client + '/callback?code=' + randomId() + '&state=' + state);
  assert.equal(result.status, 502);
  assert.equal(resourceVisits, 0);
});

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  const end = performance.now() + 400;
  while (!predicate()) {
    assert.ok(performance.now() < end, message);
    await delay(2);
  }
}

for (const hop of ['/token', '/value']) {
  test('integration: eight callback permits recover after cancellation and close on shutdown at ' + hop, async t => {
    const pending = new Set<import('node:http').ServerResponse>();
    let requests = 0;
    const {privateKey} = generateKeyPairSync('ed25519');
    const holdResponse = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
      requests++;
      req.resume();
      pending.add(res);
      req.socket.once('close', () => { pending.delete(res); });
    };
    const resource = await listener(t, (req, res) => {
      if (hop === '/value') {
        assert.equal(req.url, '/value');
        assert.equal(req.headers.authorization, 'Bearer ' + token);
        holdResponse(req, res);
      } else {
        assert.fail('resource called before the token response');
      }
    });
    let token = '';
    const auth = await listener(t, (req, res) => {
      assert.equal(req.url, '/token');
      if (hop === '/token') {
        holdResponse(req, res);
        return;
      }
      req.resume();
      const body = JSON.stringify({access_token: token, token_type: 'Bearer', expires_in: 30, scope: 'read:value'});
      res.writeHead(200, {'Content-Type': 'application/json;charset=utf-8', 'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store', Pragma: 'no-cache'}).end(body);
    });
    token = signToken({...claims, issuer: auth.origin, audience: resource.origin,
      expiresAt: Date.now() + 20_000}, privateKey);
    const reserve = await listener(t);
    await reserve.close();
    const service = startProcess(t, 'client', {AUTH_ORIGIN: auth.origin, CLIENT_ORIGIN: reserve.origin,
      RESOURCE_ORIGIN: resource.origin, PORT: new URL(reserve.origin).port});
    const client = await service.output;
    const operations: Array<{cancel: AbortController; done: Promise<{error: unknown} | undefined>}> = [];
    const hold = (url: string) => {
      const cancel = new AbortController();
      const done = exchange(t, url, {signal: cancel.signal}).then(() => undefined, (error: unknown) => ({error}));
      operations.push({cancel, done});
      return {cancel, done};
    };
    const isShutdownDisconnect = (error: unknown) => {
      const cause: unknown = error instanceof TypeError ? error.cause : undefined;
      return cause instanceof Error && 'code' in cause &&
        (cause.code === 'UND_ERR_SOCKET' || cause.code === 'ECONNRESET');
    };
    let stopping = false;
    let failure: {error: unknown} | undefined;
    try {
      const urls = await settleBatch(Array.from({length: 8}, () => newCallback(t, client)));
      const held = urls.map(hold);
      await waitFor(() => pending.size === 8, 'eight exchanges did not reach the peer');
      const retry = await newCallback(t, client);
      const refused = await exchange(t, retry);
      assert.equal(refused.status, 503);
      assert.equal(refused.text, '{"error":{"code":"busy","message":"busy"}}');
      assert.equal(requests, 8);
      const first = held[0];
      assert.ok(first);
      first.cancel.abort();
      const cancelled = await first.done;
      assert.ok(cancelled);
      if (cancelled.error !== first.cancel.signal.reason) throw cancelled.error;
      await waitFor(() => pending.size === 7, 'caller cancellation did not close the peer request');
      assert.equal((await exchange(t, urls[0] ?? '')).status, 400);
      hold(retry);
      await waitFor(() => pending.size === 8 && requests === 9, 'all eight permits were not available after cancellation');
      const busy = await exchange(t, await newCallback(t, client));
      assert.equal(busy.status, 503);
      assert.equal(requests, 9);
      stopping = true;
      await service.stop();
      await waitFor(() => pending.size === 0, 'gateway shutdown left peer sockets open');
      const outcomes = await settleBatch(operations.map(op => op.done));
      assert.equal(outcomes.length, 9);
      await settleBatch(outcomes.slice(1).map(async outcome => {
        assert.ok(outcome, 'a held callback returned an HTTP response during shutdown');
        if (!isShutdownDisconnect(outcome.error)) throw outcome.error;
      }));
    } catch (error) {
      failure = {error};
    } finally {
      for (const op of operations) op.cancel.abort();
      const outcomes = await settleBatch(operations.map(op => op.done));
      if (failure) {
        const reported = failure.error instanceof AggregateError ? failure.error.errors : [failure.error];
        const siblings = outcomes.flatMap((outcome, index) => {
          if (!outcome || outcome.error === operations[index]?.cancel.signal.reason ||
              (stopping && isShutdownDisconnect(outcome.error)) || reported.includes(outcome.error)) return [];
          return [outcome.error];
        });
        if (siblings.length) throw new AggregateError([...reported, ...siblings], 'Callback test and client operations failed');
        throw failure.error;
      }
    }
  });
}

test('integration: callback shares one deadline across both peer responses', async t => {
  const {privateKey} = generateKeyPairSync('ed25519');
  let visits = 0;
  let partialWrites = 0;
  let resourceCloses = 0;
  let lateFinishes = 0;
  let recovering = false;
  const recoveryResponses = new Set<import('node:http').ServerResponse>();
  const delayed = (res: import('node:http').ServerResponse, guard: (action: () => void) => void, text: string, cache = {}) => {
    const timer = setTimeout(() => guard(() => {
      res.writeHead(200, {'Content-Type': 'application/json;charset=utf-8',
        'Content-Length': Buffer.byteLength(text), ...cache}).end(text);
    }), 300);
    res.once('close', () => clearTimeout(timer));
  };
  const resource = await listener(t, (req, res, guard) => {
    assert.equal(req.url, '/value');
    visits++;
    req.socket.once('close', () => { resourceCloses++; });
    const text = '{"value":"authorized"}';
    if (recovering) {
      recoveryResponses.add(res);
      res.once('close', () => { recoveryResponses.delete(res); });
      if (recoveryResponses.size === 8) {
        for (const response of recoveryResponses) {
          response.writeHead(200, {'Content-Type': 'application/json;charset=utf-8',
            'Content-Length': text.length}).end(text);
        }
      }
      return;
    }
    const begin = setTimeout(() => guard(() => {
      res.writeHead(200, {'Content-Type': 'application/json;charset=utf-8', 'Content-Length': text.length});
      res.write(text.slice(0, 3));
      partialWrites++;
    }), 50);
    res.once('close', () => clearTimeout(begin));
    const finish = setTimeout(() => guard(() => {
      lateFinishes++;
      res.end(text.slice(3));
    }), 350);
    res.once('close', () => clearTimeout(finish));
  });
  let token = '';
  const auth = await listener(t, (req, res, guard) => {
    req.resume();
    const body = JSON.stringify({access_token: token, token_type: 'Bearer', expires_in: 30, scope: 'read:value'});
    const cache = {'Cache-Control': 'no-store', Pragma: 'no-cache'};
    if (recovering) {
      res.writeHead(200, {'Content-Type': 'application/json;charset=utf-8', 'Content-Length': Buffer.byteLength(body),
        ...cache}).end(body);
    } else {
      delayed(res, guard, body, cache);
    }
  });
  token = signToken({...claims, issuer: auth.origin, audience: resource.origin, expiresAt: Date.now() + 20_000}, privateKey);
  const reserve = await listener(t);
  await reserve.close();
  const client = await start(t, 'client', {AUTH_ORIGIN: auth.origin, CLIENT_ORIGIN: reserve.origin,
    RESOURCE_ORIGIN: resource.origin, PORT: new URL(reserve.origin).port});
  const result = await exchange(t, await newCallback(t, client));
  assert.equal(visits, 1);
  assert.equal(partialWrites, 1);
  assert.equal(result.status, 504);
  assert.equal(result.text, '{"error":{"code":"timeout","message":"timeout"}}');
  await waitFor(() => resourceCloses === 1, 'callback timeout left the resource socket open');
  assert.equal(lateFinishes, 0, 'resource completed before its socket was closed');
  recovering = true;
  const urls = await settleBatch(Array.from({length: 8}, () => newCallback(t, client)));
  const recovered = await settleBatch(urls.map(url => exchange(t, url)));
  for (const result of recovered) {
    assert.equal(result.status, 200);
    assert.equal(result.text, '{"value":"authorized"}');
  }
  assert.equal(visits, 9);
});
