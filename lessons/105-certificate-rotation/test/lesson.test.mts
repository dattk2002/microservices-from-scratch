import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { test } from 'node:test';
import { authorize, initial, rotate } from '../policy.mts';
import { createGateway } from '../gateway.mts';
import { admitProviderRequest } from '../provider.mts';

import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { IncomingMessage } from 'node:http';
import { PassThrough } from 'node:stream';
import { Socket } from 'node:net';
import { TLSSocket } from 'node:tls';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { credentials, validateLeaf } from '../certificate.mts';
import { decodeJSON, exact, Fault, providerReply, rotation } from '../contract.mts';
import { issue, writePKI } from '../pki.mts';
import { armLifetime, configuredPort, distinct, outboundDeadline, PeerBody, peerLength, providerOrigin, service, tlsOptions } from '../transport.mts';
import { call, chunked, directory, heldTLS, paddedHead, raw, reportPeerError, scope, start } from './fixture.mts';

test('unit: chunk observer detects an oversized declaration before payload or EOF', () => {
  const body = new PeerBody();
  body.push(Buffer.from('200'));
  assert.equal(body.invalid, false);
  body.push(Buffer.from('1\r\n'));
  assert.equal(body.invalid, true);
});

test('unit: fixture reports a reset before completing the probe write', () => {
  const reset = Object.assign(new Error('Truncated probe'), { code: 'ECONNRESET' });
  const failures: Error[] = [];
  const fail = (error: Error) => failures.push(error);
  reportPeerError(reset, true, false, fail);
  reportPeerError(reset, true, true, fail);
  reportPeerError(reset, false, true, fail);
  const unrelated = Object.assign(new Error('Unexpected TLS write failure'), { code: 'EPIPE' });
  reportPeerError(unrelated, true, true, fail);
  assert.equal(failures.length, 3);
  assert.equal(failures[0], reset);
  assert.equal(failures[1], reset);
  assert.equal(failures[2], unrelated);
});

test('unit: TLS admission requires a current authorized peer certificate', () => {
  const pins = rotate(initial('old-pin'), 'new-pin', () => 100, 250);
  for (const { authorized, resumed, fingerprint, reads, admitted } of [
    { authorized: true, resumed: false, fingerprint: 'old-pin', reads: 1, admitted: true },
    { authorized: true, resumed: true, fingerprint: 'old-pin', reads: 0, admitted: false },
    { authorized: false, resumed: false, fingerprint: 'old-pin', reads: 0, admitted: false },
    { authorized: true, resumed: false, fingerprint: undefined, reads: 1, admitted: false },
  ]) {
    let certificateReads = 0;
    const peer = {
      authorized,
      isSessionReused: () => resumed,
      getPeerX509Certificate() {
        certificateReads++;
        return fingerprint === undefined ? undefined : { fingerprint256: fingerprint };
      },
    };
    const admit = () => admitProviderRequest(pins, peer, () => 349, '/value', undefined);
    if (admitted) assert.doesNotThrow(admit);
    else assert.throws(admit, { status: 403, message: 'client_pin_denied' });
    assert.equal(certificateReads, reads);
  }
});

test('unit: provider checks the live pin cutoff before validating rotation generation', () => {
  const pins = rotate(initial('old-pin'), 'new-pin', () => 100, 250);
  const peer = (fingerprint256: string) => ({
    authorized: true,
    isSessionReused: () => false,
    getPeerX509Certificate: () => ({ fingerprint256 }),
  });
  const body = { generation: 'old' };
  assert.throws(() => admitProviderRequest(pins, peer('old-pin'), () => 349, '/rotate', body),
    { status: 409, message: 'invalid_generation' });
  for (const now of [350, 351]) {
    assert.throws(() => admitProviderRequest(pins, peer('old-pin'), () => now, '/rotate', body),
      { status: 403, message: 'client_pin_denied' });
    assert.throws(() => admitProviderRequest(pins, peer('new-pin'), () => now, '/rotate', body),
      { status: 409, message: 'invalid_generation' });
  }
});

test('unit: candidate expiry during credential staging rejects rotation', async () => {
  await scope(async own => {
    const manifest = writePKI(directory(own));
    const expires = new X509Certificate(readFileSync(join(dirname(manifest), 'client-new.pem'))).validToDate.getTime();
    let samples = 0;
    const wallClock = () => ++samples < 4 ? expires - 1 : expires;
    const config = credentials(manifest, wallClock);
    assert.throws(() => config.loadNext(), /validity/);
  });
});

test('unit: provider overlap starts after context installation', () => {
  let now = 100;
  const next = rotate(initial('old-pin'), 'new-pin', () => now, 1000, {
    assertCurrent() {},
    install() {
      now += 50;
      return () => { assert.fail('Valid context was rolled back'); };
    },
  });
  assert.equal(next.cutoff, 1150);
});

test('unit: expiry during context installation restores the previous context', () => {
  const old = initial('old-pin');
  let context = 'old';
  let expired = false;
  let published = old;
  assert.throws(() => {
    published = rotate(old, 'new-pin', () => 100, 1000, {
      install() {
        context = 'new';
        expired = true;
        return () => { context = 'old'; };
      },
      assertCurrent() {
        if (expired) throw new Error('Invalid candidate validity');
      },
    });
  }, /validity/);
  assert.equal(context, 'old');
  assert.equal(published, old);
});

test('unit: held TLS teardown reports an error emitted after secureConnect', async () => {
  const socket = new TLSSocket(new Socket());
  const problem = new Error('Late TLS fixture error');
  let closed = false;
  socket.once('close', () => { closed = true; });
  await assert.rejects(scope(async own => {
    const ready = heldTLS(own, 0, {}, () => socket);
    socket.emit('secureConnect');
    await ready;
    socket.emit('error', problem);
  }), error => error === problem && closed);
});

test('unit: provider origins cannot dial port zero', () => {
  for (const port of ['0', '00', '00000']) {
    assert.throws(() => providerOrigin(`https://127.0.0.1:${port}`), /Invalid PROVIDER_ORIGIN/);
  }
  assert.equal(providerOrigin('https://127.0.0.1'), 'https://127.0.0.1');
  assert.equal(providerOrigin('https://127.0.0.1:0443'), 'https://127.0.0.1');
  assert.equal(providerOrigin('https://127.0.0.1:49152'), 'https://127.0.0.1:49152');
  assert.throws(() => distinct(443, providerOrigin('https://127.0.0.1:0443')), /Ports must differ/);
  assert.equal(configuredPort({ PORT: '0' }), 0);
});

test('unit: TLS lifetime starts at TCP acquisition and handshake does not extend it', () => {
  let now = 100;
  let rawClosed = false;
  let secureClosed = false;
  const timers = new Map<() => void, number>();
  const schedule = (callback: () => void, ms: number) => {
    timers.set(callback, now + ms);
    return () => { timers.delete(callback); };
  };
  function advance(to: number, early = false) {
    now = to;
    for (const [callback, at] of [...timers]) {
      if (early || at <= now) {
        timers.delete(callback);
        callback();
      }
    }
  }
  const acquire = () => armLifetime(() => { rawClosed = true; }, () => now, schedule);
  const socket = acquire();
  now = 350;
  socket.attach(() => { secureClosed = true; });
  advance(599, true);
  assert.equal(socket.expired(), false);
  assert.deepEqual([rawClosed, secureClosed], [false, false]);
  advance(600);
  assert.equal(socket.expired(), true);
  assert.deepEqual([rawClosed, secureClosed], [true, true]);
  assert.equal(timers.size, 0);

  rawClosed = false;
  const released = acquire();
  released.release();
  assert.equal(timers.size, 0);
  advance(1100);
  assert.equal(rawClosed, false);
});

test('unit: admission checks the pin again at the exact cutoff', () => {
  const clock = () => now;
  let now = 100;
  const old = initial('old-pin');
  assert.equal(authorize(old, 'old-pin', clock), true);
  assert.equal(authorize(old, 'new-pin', clock), false);
  const overlap = rotate(old, 'new-pin', clock);
  assert.equal(authorize(overlap, 'new-pin', clock), true);
  now = 1099;
  assert.equal(authorize(overlap, 'old-pin', clock), true);
  assert.equal(rotate(overlap, 'new-pin', clock), overlap);
  now = 1100;
  assert.equal(authorize(overlap, 'old-pin', clock), false);
  now = 1101;
  assert.equal(authorize(overlap, 'old-pin', clock), false);
  assert.equal(authorize(overlap, 'new-pin', clock), true);
  assert.equal(authorize(overlap, 'unrecognized', clock), false);
});

test('unit: invalid candidates preserve the active snapshot', () => {
  const old = initial('old-pin');
  assert.equal(rotate(old, 'old-pin', () => 0), old);
  assert.throws(() => rotate(old, 'new-pin', () => 0, 99), RangeError);
  assert.throws(() => rotate(old, 'new-pin', () => 0, 5001), RangeError);
});


test('unit: decoded duplicate names and non-string rotation bodies are rejected', () => {
  assert.throws(() => decodeJSON(Buffer.from('{"generation":"new","generatio\\u006e":"new"}')), /invalid_json/);
  assert.throws(() => rotation({ generation: { toString: null } }), /invalid_body/);
  assert.throws(() => rotation(['new']), /invalid_body/);
  assert.throws(() => rotation({ generation: 'new', path: 'leaf.pem' }), /invalid_body/);
  assert.throws(() => rotation({ generation: 'old' }), /invalid_generation/);
  assert.doesNotThrow(() => rotation({ generation: 'new' }));
});

test('unit: peer business denial requires the exact error contract', () => {
  for (const body of [null, [], 'client_pin_denied', { error: { code: 'internal_error', message: 'internal_error' } },
    { error: { code: 'client_pin_denied', message: 'wrong' } }]) {
    assert.throws(() => providerReply(403, body), /upstream_failure/);
  }
  assert.throws(() => providerReply(421, { value: 'certificate-rotation' }), /upstream_failure/);
  assert.deepEqual(providerReply(403, { error: { code: 'client_pin_denied', message: 'client_pin_denied' } }), {
    status: 403, body: { error: { code: 'client_pin_denied', message: 'client_pin_denied' } },
  });
});

function invalidCriticalLeaf(authority: ReturnType<typeof issue>) {
  // Extension 1.2.3.4, critical TRUE, with a DER NULL inside extnValue.
  const extension = Buffer.from('300c06032a03040101ff04020500', 'hex');
  return issue('provider.local', 'server', Date.now(), authority, [extension]).pair;
}

test('unit: a signed leaf with an unsupported critical extension fails prevalidation', () => {
  const now = Date.now();
  const authority = issue('Rotation experiment CA', 'ca', now);
  const valid = issue('provider.local', 'server', now, authority);
  assert.doesNotThrow(() => validateLeaf(valid.certificate, authority.certificate, 'server', now));
  const client = issue('gateway.local', 'client', now, authority);
  assert.doesNotThrow(() => validateLeaf(client.certificate, authority.certificate, 'client', now));
  const candidate = new X509Certificate(invalidCriticalLeaf(authority).cert);
  assert.equal(candidate.verify(authority.certificate.publicKey), true);
  assert.throws(() => validateLeaf(candidate, authority.certificate, 'server', now), /certificate profile/i);
});

function offsetValidityLeaf(authority: ReturnType<typeof issue>, now: number) {
  return issue('provider.local', 'server', now, authority, [], end => {
    const digits = new Date(end).toISOString().slice(2, 19).replace(/\D/g, '');
    const encoded = Buffer.from(digits + '+0000');
    return Buffer.concat([Buffer.from([0x17, encoded.length]), encoded]);
  });
}

test('unit: a signed matching-key leaf with a numeric validity offset fails prevalidation', () => {
  const now = Date.now();
  const authority = issue('Rotation experiment CA', 'ca', now);
  const { certificate, key } = offsetValidityLeaf(authority, now);
  assert.equal(certificate.verify(authority.certificate.publicKey), true);
  assert.equal(certificate.checkPrivateKey(key), true);
  assert.ok(certificate.validFromDate.getTime() < now && now < certificate.validToDate.getTime());
  assert.throws(() => validateLeaf(certificate, authority.certificate, 'server', now), /certificate profile/i);
});

test('unit: an early outbound timer keeps the connection alive until the exact cutoff', () => {
  let now = 100;
  let timedOut = false;
  const timers = new Map<() => void, number>();
  const budget = outboundDeadline(() => now, (callback, ms) => {
    timers.set(callback, now + ms);
    return () => { timers.delete(callback); };
  });
  const cancel = budget.arm(() => { timedOut = true; });
  try {
    now = 599.5;
    for (const callback of [...timers.keys()]) {
      timers.delete(callback);
      callback();
    }
    assert.equal(timedOut, false, 'An early timer must leave the outbound operation alive');
    now = 600;
    // Simulate delivery at the cutoff, even if the rounded delay runs later.
    assert.equal(timers.size, 1);
    for (const callback of [...timers.keys()]) {
      timers.delete(callback);
      callback();
    }
    assert.equal(timedOut, true);
  } finally {
    cancel();
  }
  assert.equal(timers.size, 0);
});

test('unit: an outbound reply loses to the deadline at and after 500 ms', () => {
  let now = 100;
  const deadline = outboundDeadline(() => now);
  const reply = providerReply(200, { value: 'certificate-rotation' });
  now = 599;
  assert.deepEqual(deadline.accept(reply), { status: 200, body: { value: 'certificate-rotation' } });
  const isTimeout = (error: unknown) => error instanceof Fault && error.status === 504 && error.message === 'timeout';
  now = 600;
  assert.throws(() => deadline.accept(reply), isTimeout);
  now = 601;
  assert.throws(() => deadline.accept(reply), isTimeout);
});

test('unit: peer framing rejects upgrade fields on an ordinary response', () => {
  const normal = ['Content-Type', 'application/json;charset=utf-8', 'Content-Length', '32'];
  assert.equal(peerLength([...normal, 'Connection', 'close'], '1.1'), 32);
  assert.throws(() => peerLength([...normal, 'Upgrade', 'probe'], '1.1'), /upgrade/i);
  assert.throws(() => peerLength([...normal, 'Connection', 'close, UpGrAdE'], '1.1'), /upgrade/i);
});

test('unit: peer framing permits fixed HTTP/1.0 and HTTP/1.1 and chunking only on HTTP/1.1', () => {
  const media = ['Content-Type', 'application/json;charset=utf-8'];
  const fixed = [...media, 'Content-Length', '32'];
  const chunks = [...media, 'Transfer-Encoding', 'chunked'];
  assert.equal(peerLength(fixed, '1.0'), 32);
  assert.equal(peerLength(fixed, '1.1'), 32);
  assert.equal(peerLength(chunks, '1.1'), undefined);
  assert.throws(() => peerLength(chunks, '1.0'), { status: 400, message: 'invalid_body' });
  for (const version of ['0.9', '1.2', '2.0', '3.0', '']) {
    for (const headers of [fixed, chunks]) {
      assert.throws(() => peerLength(headers, version), { status: 400, message: 'invalid_body' }, version);
    }
  }
});

test('unit: Connection options must be nonempty ASCII tokens separated by commas', () => {
  const normal = ['Content-Type', 'application/json;charset=utf-8', 'Content-Length', '32'];
  assert.equal(peerLength([...normal, 'Connection', 'close ,\tkeep-alive', 'X-Probe', 'ÿ'], '1.1'), 32);
  for (const invalid of ['', 'clo se', 'ÿ', 'close,', 'close, ,keep-alive', 'close,\u00a0keep-alive']) {
    assert.throws(() => peerLength([...normal, 'Connection', invalid], '1.1'), JSON.stringify(invalid));
  }
});

test('unit: detached HEAD returns representation metadata and an empty body', () => {
  const runtime = service({ controls: true }, () => assert.fail('Detached request reached application'));
  const socket = new PassThrough();
  const req = new IncomingMessage(new Socket());
  req.method = 'HEAD';
  let wire = '';
  socket.on('data', (bytes: Buffer) => { wire += bytes.toString(); });
  try {
    runtime.server.emit('upgrade', req, socket, Buffer.alloc(0));
    assert.match(wire, /Content-Length: [1-9]\d*\r\n\r\n$/i);
  } finally {
    socket.destroy();
    req.socket.destroy();
    runtime.stop();
  }
});

test('unit: a second detached event leaves the first response socket intact', () => {
  const runtime = service({ controls: true }, () => assert.fail('Detached request reached application'));
  const socket = new PassThrough();
  const req = new IncomingMessage(new Socket());
  try {
    runtime.server.emit('upgrade', req, socket, Buffer.alloc(0));
    assert.equal(socket.writableEnded, true);
    runtime.server.emit('connect', req, socket, Buffer.alloc(0));
    assert.equal(socket.destroyed, false);
  } finally {
    socket.destroy();
    req.socket.destroy();
    runtime.stop();
  }
});

const control = { method: 'POST', body: '{"generation":"new"}' };
const invalidControl = { ...control, body: '{"generation":"old"}' };
const invalidGeneration = { status: 409, body: { error: { code: 'invalid_generation', message: 'invalid_generation' } } };
const denied = { status: 403, body: { error: { code: 'client_pin_denied', message: 'client_pin_denied' } } };
const value = { status: 200, body: { value: 'certificate-rotation' } };
const providerURL = (port: number) => `https://127.0.0.1:${port}`;

function identities(manifest: string) {
  const config = credentials(manifest);
  const next = config.loadNext();
  return {
    config, next, old: tlsOptions(config.ca, config.old.client.cert, config.old.client.key),
    fresh: tlsOptions(config.ca, next.client.cert, next.client.key),
  };
}

async function untilClosed(port: number, fresh: ReturnType<typeof tlsOptions>, timeout: number) {
  const expires = performance.now() + timeout;
  while (performance.now() < expires) {
    const status = await call(port, '/status', { tls: fresh });
    assert.equal(status.status, 200);
    assert.ok(exact(status.body, ['generation', 'serverFingerprint', 'clientFingerprint', 'overlap']));
    if (status.body.overlap === 'closed') return;
    assert.equal(status.body.overlap, 'open');
    await delay(10);
  }
  assert.fail('Provider did not close overlap in time');
}

test('integration: cooperative rollout switches TLS leaves and keeps new clients serving after cutoff', { timeout: 10000 }, async () => {
  await scope(async own => {
    const manifest = writePKI(directory(own));
    const { config, next, old, fresh } = identities(manifest);
    const provider = await start(own, 'provider', { PKI_MANIFEST: manifest, OVERLAP_MS: '2000' });
    const gateway = await start(own, 'gateway', { PKI_MANIFEST: manifest, PROVIDER_ORIGIN: providerURL(provider.port) });

    const first = await heldTLS(own, provider.port, old);
    assert.equal(first.getPeerX509Certificate()?.fingerprint256, config.old.server.pin);
    first.destroy();
    assert.deepEqual(await call(gateway.port, '/value'), value);
    assert.deepEqual(await call(provider.port, '/value', { tls: fresh }), denied);

    const rotated = await call(provider.port, '/rotate', { ...control, tls: old });
    assert.deepEqual(rotated, {
      status: 200,
      body: { generation: 'new', clientFingerprint: next.client.pin, serverFingerprint: next.server.pin, overlap: 'open' },
    });
    const replacement = await heldTLS(own, provider.port, fresh);
    const replacementCertificate = replacement.getPeerX509Certificate();
    assert.equal(replacementCertificate?.fingerprint256, next.server.pin);
    assert.equal(replacementCertificate?.subjectAltName, 'DNS:provider.local');
    replacement.destroy();
    assert.deepEqual(await call(provider.port, '/value', { tls: fresh }), value);
    assert.deepEqual(await call(gateway.port, '/value'), value);
    assert.deepEqual(await call(gateway.port, '/rotate', control), {
      status: 200, body: { generation: 'new', clientFingerprint: next.client.pin },
    });

    assert.deepEqual(await call(gateway.port, '/value'), value);
    await untilClosed(provider.port, fresh, 3500);
    assert.deepEqual(await call(provider.port, '/value', { tls: old }), denied);
    assert.deepEqual(await call(gateway.port, '/value'), value);
    const closed = await call(provider.port, '/status', { tls: fresh });
    assert.deepEqual(closed, { status: 200, body: { generation: 'new', clientFingerprint: next.client.pin, serverFingerprint: next.server.pin, overlap: 'closed' } });
    assert.deepEqual(await call(provider.port, '/rotate', { ...invalidControl, tls: old }), denied);
    assert.deepEqual(await call(provider.port, '/rotate', { ...invalidControl, tls: fresh }), invalidGeneration);
    assert.deepEqual(await call(gateway.port, '/rotate', invalidControl), invalidGeneration);
    assert.deepEqual(await call(provider.port, '/status', { tls: fresh }), closed);
    assert.deepEqual(await call(provider.port, '/rotate', { ...control, tls: fresh }),
      await call(provider.port, '/status', { tls: fresh }));
    assert.deepEqual(await call(provider.port, '/value', { tls: old }), denied);

    await provider.stop();
    assert.deepEqual(await call(gateway.port, '/health'), { status: 200, body: { ok: true } });
    assert.deepEqual(await call(gateway.port, '/value'), {
      status: 502, body: { error: { code: 'upstream_failure', message: 'upstream_failure' } },
    });
  });
});

test('integration: old handshake cannot admit a first HTTP request after overlap', { timeout: 7000 }, async () => {
  await scope(async own => {
    const manifest = writePKI(directory(own));
    const { old, fresh } = identities(manifest);
    const provider = await start(own, 'provider', { PKI_MANIFEST: manifest, OVERLAP_MS: '250' });
    const held = await heldTLS(own, provider.port, old);
    const first = await call(provider.port, '/rotate', { ...control, tls: old });
    const firstFinished = performance.now();
    assert.equal(first.status, 200);
    await delay(125);
    const retryStarted = performance.now();
    assert.deepEqual(await call(provider.port, '/rotate', { ...control, tls: fresh }), first);

    // The original cutoff is at most 250 ms after the first response.
    // A cutoff reset by the retry could not expire before this bound.
    const retryCutoffEarliest = retryStarted + 250;
    const observeBy = Math.min(firstFinished + 325, retryCutoffEarliest);
    await untilClosed(provider.port, fresh, observeBy - performance.now());
    const reply = await new Promise<string>((resolve, reject) => {
      let data = '';
      held.setEncoding('utf8').on('data', chunk => { data += chunk; });
      held.once('error', reject);
      held.once('close', () => resolve(data));
      if (held.destroyed) return reject(new Error('Held socket expired before request admission'));
      held.write('GET /value HTTP/1.1\r\nHost: provider.local\r\nConnection: close\r\n\r\n', error => {
        if (error) reject(error);
      });
    });
    assert.ok(performance.now() < retryCutoffEarliest, 'Old pin must be denied before a retried cutoff could expire');
    assert.match(reply, /^HTTP\/1\.1 403 /);
    assert.match(reply, /"code":"client_pin_denied"/);
  });
});

test('integration: corrupt and repeated candidate leaves leave context and pins active', { timeout: 8000 }, async () => {
  await scope(async own => {
    const dir = directory(own);
    const authority = issue('Rotation experiment CA', 'ca', Date.now());
    const manifest = writePKI(dir, authority);
    const { old, fresh, config } = identities(manifest);
    const provider = await start(own, 'provider', { PKI_MANIFEST: manifest });
    const gateway = await start(own, 'gateway', { PKI_MANIFEST: manifest, PROVIDER_ORIGIN: providerURL(provider.port) });
    const before = await call(provider.port, '/status', { tls: old });
    assert.deepEqual(before, {
      status: 200,
      body: {
        generation: 'old', clientFingerprint: config.old.client.pin,
        serverFingerprint: config.old.server.pin, overlap: 'pending',
      },
    });
    const oldClientFingerprint = new X509Certificate(readFileSync(join(dir, 'client-old.pem'))).fingerprint256;
    const gatewayBefore = {
      status: 200, body: { generation: 'old', clientFingerprint: oldClientFingerprint },
    };
    const newClientFingerprint = new X509Certificate(readFileSync(join(dir, 'client-new.pem'))).fingerprint256;
    assert.deepEqual(await call(gateway.port, '/status'), gatewayBefore);

    const candidates = [['server', 'broken'], ['client', 'wrong-key'],
      ['server', 'critical-extension'], ['server', 'validity-offset'], ['server', 'duplicate'], ['client', 'duplicate']] as const;
    for (const [role, kind] of candidates) {
      const cert = join(dir, `${role}-new.pem`);
      const key = join(dir, `${role}-new.key`);
      const savedCert = readFileSync(cert);
      const savedKey = readFileSync(key);
      if (kind === 'broken') writeFileSync(cert, 'bad certificate');
      else if (kind === 'critical-extension' || kind === 'validity-offset') {
        const candidate = kind === 'validity-offset'
          ? offsetValidityLeaf(authority, Date.now()).pair
          : invalidCriticalLeaf(authority);
        writeFileSync(cert, candidate.cert);
        writeFileSync(key, candidate.key);
      } else {
        copyFileSync(join(dir, `${role}-old.key`), key);
        if (kind === 'duplicate') {
          copyFileSync(join(dir, `${role}-old.pem`), cert);
          // The candidate still duplicates the running leaf after replacing
          // the files that originally supplied that leaf.
          writeFileSync(join(dir, `${role}-old.pem`), savedCert);
          writeFileSync(join(dir, `${role}-old.key`), savedKey);
        }
      }

      const invalid = { status: 409, body: { error: { code: 'invalid_generation', message: 'invalid_generation' } } };
      assert.deepEqual(await call(provider.port, '/rotate', { ...control, tls: old }), invalid);
      assert.deepEqual(await call(gateway.port, '/rotate', control), invalid);
      assert.deepEqual(await call(provider.port, '/status', { tls: old }), before);
      assert.deepEqual(await call(gateway.port, '/status'), gatewayBefore, `${role} ${kind}`);
      assert.deepEqual(await call(provider.port, '/value', { tls: fresh }), denied);
      assert.deepEqual(await call(gateway.port, '/value'), value);
      const socket = await heldTLS(own, provider.port, old);
      assert.equal(socket.getPeerX509Certificate()?.fingerprint256, config.old.server.pin);
      socket.destroy();
      writeFileSync(cert, savedCert);
      writeFileSync(key, savedKey);
      if (kind === 'duplicate') {
        writeFileSync(join(dir, `${role}-old.pem`), config.old[role].cert);
        writeFileSync(join(dir, `${role}-old.key`), config.old[role].key);
      }
    }
    assert.equal((await call(provider.port, '/rotate', { ...control, tls: old })).status, 200);
    // The provider's default overlap is 1000 ms. Bound polling from this
    // original rotation, allowing time to observe the transition over HTTP.
    const observeBy = performance.now() + 1750;
    const gatewayAfter = {
      status: 200, body: { generation: 'new', clientFingerprint: newClientFingerprint },
    };
    assert.deepEqual(await call(gateway.port, '/rotate', control), gatewayAfter);
    assert.deepEqual(await call(gateway.port, '/status'), gatewayAfter);
    await untilClosed(provider.port, fresh, observeBy - performance.now());
    assert.deepEqual(await call(provider.port, '/value', { tls: old }), denied);
    assert.deepEqual(await call(gateway.port, '/value'), value);
  });
});

test('integration: restart resets old pin with reused PKI and fresh CA rejects previous client', { timeout: 10000 }, async () => {
  await scope(async own => {
    const manifest = writePKI(directory(own));
    const { config, old, fresh } = identities(manifest);
    const env = { PKI_MANIFEST: manifest, OVERLAP_MS: '100' };
    const provider = await start(own, 'provider', env);
    assert.equal((await call(provider.port, '/rotate', { ...control, tls: old })).status, 200);
    await untilClosed(provider.port, fresh, 700);
    assert.deepEqual(await call(provider.port, '/value', { tls: old }), denied);
    await provider.stop();
    const restarted = await start(own, 'provider', env);
    assert.deepEqual(await call(restarted.port, '/value', { tls: old }), value);
    assert.deepEqual(await call(restarted.port, '/value', { tls: fresh }), denied);

    const newManifest = writePKI(directory(own));
    const newExperiment = identities(newManifest);
    const isolated = await start(own, 'provider', { PKI_MANIFEST: newManifest });
    const stranded = tlsOptions(newExperiment.config.ca, config.old.client.cert, config.old.client.key);
    await assert.rejects(call(isolated.port, '/value', { tls: stranded }), /certificate|socket hang up|alert|reset/i);
    assert.deepEqual(await call(isolated.port, '/value', { tls: newExperiment.old }), value);
  });
});

test('integration: provider closes an idle authenticated TLS socket within its lifetime bound', { timeout: 4000 }, async () => {
  await scope(async own => {
    const manifest = writePKI(directory(own));
    const { old, config } = identities(manifest);
    const provider = await start(own, 'provider', { PKI_MANIFEST: manifest });
    const socket = await heldTLS(own, provider.port, old);
    const closed = once(socket, 'close');
    void closed.catch(() => {});
    const timer = setTimeout(() => socket.destroy(new Error('Idle TLS socket exceeded lifetime bound')), 650);
    own(() => { clearTimeout(timer); });
    assert.equal(socket.getPeerX509Certificate()?.fingerprint256, config.old.server.pin);
    socket.resume();
    assert.deepEqual(await closed, [false]);
  });
});

async function partialClientHello(own: Parameters<typeof directory>[0], port: number) {
  const socket = new Socket();
  let connectedAt = 0;
  let writeComplete = false;
  let problem: Error | undefined;
  let reset: { error: Error; at: number } | undefined;
  let reported: unknown;
  const closed = new Promise<number>(resolve => socket.once('close', () => resolve(performance.now())));
  const deadline = setTimeout(() => {
    problem ??= new Error('Incomplete TLS socket leaked');
    socket.destroy();
  }, 750);
  own(async () => {
    clearTimeout(deadline);
    socket.destroy();
    await closed;
    if (problem && problem !== reported) throw problem;
  });
  socket.once('close', () => clearTimeout(deadline));
  socket.on('error', (error: NodeJS.ErrnoException) => {
    if (writeComplete && error.code === 'ECONNRESET') reset ??= { error, at: performance.now() };
    else problem ??= error;
  });
  socket.once('connect', () => {
    connectedAt = performance.now();
    deadline.refresh();
  });

  try {
    const prematureClose = closed.then(() => {
      throw problem ?? new Error('Incomplete TLS socket closed before the probe write completed');
    });
    const connecting = once(socket, 'connect');
    socket.connect(port, '127.0.0.1');
    await Promise.race([connecting, prematureClose]);
    await Promise.race([new Promise<void>((resolve, reject) => {
      // TLS handshake record declares 60 bytes, with only the ClientHello
      // message type supplied. The server must wait for the remaining bytes.
      socket.write(Buffer.from([22, 3, 1, 0, 60, 1]), error => {
        if (error) {
          problem ??= error;
          reject(problem);
        } else {
          writeComplete = true;
          resolve();
        }
      });
    }), prematureClose]);
  } catch (error) {
    reported = error;
    throw error;
  }

  return {
    socket,
    connectedAt,
    async waitClosed(earliest: number, latest: number) {
      const closedAt = await closed;
      if (problem) {
        reported = problem;
        throw problem;
      }
      if (reset && (reset.at < earliest || reset.at > latest)) throw reset.error;
      assert.ok(closedAt >= earliest && closedAt <= latest,
        `Incomplete TLS socket closed ${closedAt - connectedAt} ms after TCP connect`);
    },
  };
}

test('integration: incomplete TLS socket stays open until near its lifetime deadline', { timeout: 4000 }, async () => {
  await scope(async own => {
    const manifest = writePKI(directory(own));
    const provider = await start(own, 'provider', { PKI_MANIFEST: manifest });
    const probe = await partialClientHello(own, provider.port);
    await probe.waitClosed(probe.connectedAt + 400, probe.connectedAt + 750);
  });
});

test('integration: provider shutdown closes incomplete and authenticated TLS sockets early', { timeout: 6000 }, async () => {
  await scope(async own => {
    const manifest = writePKI(directory(own));
    const { old } = identities(manifest);
    const provider = await start(own, 'provider', { PKI_MANIFEST: manifest });
    const pending = await partialClientHello(own, provider.port);
    // A completed HTTP exchange proves the provider is processing connections.
    const secure = await heldTLS(own, provider.port, old);
    const secureClosed = once(secure, 'close').then(args => ({ args, at: performance.now() }));
    void secureClosed.catch(() => {});
    secure.resume();
    assert.deepEqual(await call(provider.port, '/health', { tls: old }), { status: 200, body: { ok: true } });

    assert.equal(pending.socket.destroyed, false);
    assert.equal(secure.destroyed, false);
    const shutdownAt = performance.now();
    const stopped = provider.stop();
    const [, secureClose] = await Promise.all([
      pending.waitClosed(shutdownAt, pending.connectedAt + 400),
      secureClosed,
      stopped,
    ]);
    assert.deepEqual(secureClose.args, [false]);
    assert.ok(secureClose.at < pending.connectedAt + 400, 'Shutdown must also close authenticated TLS early');
    assert.equal(provider.exitCode(), 0);
  });
});

test('integration: gateway bounds HTTP control requests and rejects detached framing', { timeout: 7000 }, async () => {
  await scope(async own => {
    const manifest = writePKI(directory(own));
    const provider = await start(own, 'provider', { PKI_MANIFEST: manifest });
    const gateway = await start(own, 'gateway', { PKI_MANIFEST: manifest, PROVIDER_ORIGIN: providerURL(provider.port) });
    const prefix = 'Host: 127.0.0.1\r\nConnection: close\r\n';
    assert.match(await raw(gateway.port, `GET /health?unsafe=1 HTTP/1.1\r\n${prefix}\r\n`), /^HTTP\/1\.1 400 /);
    assert.match(await raw(gateway.port, `GET /health HTTP/1.1\r\n${prefix}Host: duplicate\r\n\r\n`), /^HTTP\/1\.1 400 /);
    assert.match(await raw(gateway.port, `GET /health HTTP/1.1\r\n${prefix}X-Probe:${' '.repeat(8192)}x\r\n\r\n`), /^HTTP\/1\.1 431 /);
    assert.match(await raw(gateway.port, `GET /health HTTP/1.1\r\n${prefix}Content-Length: 1\r\n\r\nx`), /^HTTP\/1\.1 400 /);
    assert.match(await raw(gateway.port, `GET /health HTTP/1.1\r\n${prefix}Expect: 100-continue\r\n\r\n`), /^HTTP\/1\.1 400 /);
    assert.match(await raw(gateway.port, 'GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: example\r\n\r\n'), /^HTTP\/1\.1 400 /);
    const healthHead = `GET /health HTTP/1.1\r\n${prefix}`;
    assert.match(await raw(gateway.port, paddedHead(healthHead, 8192)), /^HTTP\/1\.1 200 /);
    assert.match(await raw(gateway.port, paddedHead(healthHead, 8193)), /^HTTP\/1\.1 431 /);
    const detached = await raw(gateway.port, `CONNECT localhost:1 HTTP/1.1\r\n${prefix}\r\n`);
    assert.match(detached, /^HTTP\/1\.1 405 /);
    assert.match(detached, /\r\nAllow: GET\r\n/i);
    assert.equal((await call(gateway.port, '/rotate', { ...control, headers: { 'content-type': 'text/plain' } })).status, 415);
    assert.equal((await call(gateway.port, '/rotate', { ...control, body: ' '.repeat(8192) + control.body })).status, 413);
    assert.equal((await call(gateway.port, '/rotate', { ...control, body: '{"generation":{"toString":null}}' })).status, 400);
    const rotateHead = `POST /rotate HTTP/1.1\r\n${prefix}Content-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n`;
    const before = await call(gateway.port, '/status');
    assert.equal(before.status, 200);
    assert.match(await raw(gateway.port, rotateHead + chunked(control.body.padEnd(8193))), /^HTTP\/1\.1 413 /);
    assert.deepEqual(await call(gateway.port, '/status'), before);
    for (const version of ['1.0', '0.9', '2.0', '1.2']) {
      const reply = await raw(gateway.port, rotateHead.replace('HTTP/1.1', `HTTP/${version}`) + chunked(control.body));
      assert.match(reply, /^HTTP\/1\.1 400 /, version);
      assert.deepEqual(await call(gateway.port, '/status'), before, version);
    }
    for (const malformed of ['clo se', 'ÿ']) {
      assert.match(await raw(gateway.port, rotateHead.replace('Connection: close', `Connection: ${malformed}`) +
        chunked(control.body)), /^HTTP\/1\.1 400 /);
    }
    assert.deepEqual(await call(gateway.port, '/status'), before);
    for (const [path, status, code] of [
      ['/health', 405, 'method_not_allowed'], ['/unknown', 404, 'not_found'],
    ] as const) {
      const head = await raw(gateway.port,
        `HEAD ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: probe\r\n\r\n`);
      assert.match(head, new RegExp(`^HTTP/1\\.1 ${status} `));
      assert.match(head, /\r\nContent-Type: application\/json;charset=utf-8\r\n/i);
      assert.ok(head.includes(`Content-Length: ${Buffer.byteLength(JSON.stringify({ error: { code, message: code } }))}\r\n`));
      assert.equal(head.includes('\r\nAllow: GET\r\n'), status === 405);
      assert.equal(head.split('\r\n\r\n')[1], '');
    }
    const atLimit = await raw(gateway.port, rotateHead + chunked(control.body.padEnd(8192)));
    assert.match(atLimit, /^HTTP\/1\.1 200 /);
    assert.match(atLimit, /"generation":"new"/);
    const fixed10 = `POST /rotate HTTP/1.0\r\n${prefix}Content-Type: application/json\r\n` +
      `Content-Length: ${control.body.length}\r\n\r\n${control.body}`;
    assert.match(await raw(gateway.port, fixed10), /^HTTP\/1\.1 200 /);
  });
});

test('integration: detached pipeline and client FIN preserve the first gateway response', { timeout: 7000 }, async () => {
  await scope(async own => {
    const manifest = writePKI(directory(own));
    const peer = await start(own, 'fixture', { PKI_MANIFEST: manifest, FIXTURE_MODES: 'fixed' });
    const gateway = createGateway({
      credentials: credentials(manifest), controls: true, origin: providerURL(peer.port),
    });
    own(async () => {
      const closed = gateway.server.listening ? once(gateway.server, 'close') : undefined;
      gateway.stop();
      await closed;
    });
    const listening = once(gateway.server, 'listening', { signal: AbortSignal.timeout(1000) });
    gateway.server.listen(0, '127.0.0.1');
    await listening;
    const address = gateway.server.address();
    assert.ok(address && typeof address !== 'string');
    const before = await call(address.port, '/status');
    assert.equal(before.status, 200);
    const first = 'GET /value HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n';
    const detached: string[] = [];
    let pending = false;
    gateway.server.prependListener('request', (request, response) => {
      if (request.url !== '/value') return;
      pending = true;
      response.once('finish', () => { pending = false; });
    });
    for (const event of ['connect', 'upgrade'] as const) {
      gateway.server.prependListener(event, () => { detached.push(pending ? event : 'late'); });
    }
    const tails = [
      'CONNECT localhost:1 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n',
      `POST /rotate HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: probe\r\nContent-Type: application/json\r\nContent-Length: ${control.body.length}\r\n\r\n${control.body}`,
      '',
    ];
    for (const tail of tails) {
      const reply = await raw(address.port, first + tail, true);
      const [head, body, ...extra] = reply.split('\r\n\r\n');
      assert.match(head ?? '', /^HTTP\/1\.1 200 /);
      assert.equal(body, '{"value":"certificate-rotation"}');
      assert.deepEqual(extra, []);
    }
    assert.deepEqual(detached, ['connect', 'upgrade']);
    assert.deepEqual(await call(address.port, '/status'), before);
    assert.equal(peer.requests(), 3);
  });
});

test('integration: gateway validates full TLS wire and contains redirects', { timeout: 9000 }, async () => {
  await scope(async own => {
    const manifest = writePKI(directory(own));
    const sink = await start(own, 'fixture', {});
    const bad = ['duplicate', 'oversize-head', 'oversize-body', 'no-charset', 'utf8', 'extra-response',
      'wrong-error', 'wrong-schema', 'encoding', 'misdirected', 'switch', 'upgrade-200',
      'http10-chunked', 'http09-chunked', 'http20-chunked', 'connection-space', 'connection-obs-text', 'head-8193', 'chunked-8193', 'redirect'];
    const accepted = ['fixed', 'http10-fixed', 'chunked', 'head-8192', 'chunked-8192'];
    const peer = await start(own, 'fixture', {
      PKI_MANIFEST: manifest, FIXTURE_MODES: [...accepted, 'denied', ...bad, 'partial-body', 'fixed'].join(','),
      REDIRECT_PORT: String(sink.port),
    });
    assert.notEqual(peer.port, sink.port);
    const gateway = await start(own, 'gateway', { PKI_MANIFEST: manifest, PROVIDER_ORIGIN: providerURL(peer.port) });
    for (const mode of accepted) assert.deepEqual(await call(gateway.port, '/value'), value, mode);
    assert.deepEqual(await call(gateway.port, '/value'), denied);
    const failure = { status: 502, body: { error: { code: 'upstream_failure', message: 'upstream_failure' } } };
    for (const mode of bad) assert.deepEqual(await call(gateway.port, '/value'), failure, mode);
    assert.deepEqual(await call(sink.port, '/status'), { status: 200, body: { requests: 0 } });
    assert.deepEqual(await call(gateway.port, '/value'), {
      status: 504, body: { error: { code: 'timeout', message: 'timeout' } },
    });
    const expectedReleases = accepted.length + bad.length + 2; // denial and partial body
    const releaseDeadline = performance.now() + 300;
    while (peer.released() < expectedReleases && performance.now() < releaseDeadline) await delay(5);
    assert.equal(peer.released(), expectedReleases);
    assert.equal(peer.sentResponses(), expectedReleases - 1);
    assert.equal(peer.partialBodies(), 1);
    assert.equal(peer.completedBodies(), 0, 'The peer must observe cancellation before sending the rest of the body');
    assert.deepEqual(await call(gateway.port, '/value'), value);
  });
});

test('integration: stalled oversized TLS framing is rejected and releases capacity', { timeout: 9000 }, async () => {
  await scope(async own => {
    const manifest = writePKI(directory(own));
    const modes = Array.from({ length: 8 }, () => 'stalled-oversize-chunk');
    modes.push('stalled-oversize-head', 'fixed');
    const peer = await start(own, 'fixture', { PKI_MANIFEST: manifest, FIXTURE_MODES: modes.join(',') });
    const gateway = await start(own, 'gateway', { PKI_MANIFEST: manifest, PROVIDER_ORIGIN: providerURL(peer.port) });
    const failure = { status: 502, body: { error: { code: 'upstream_failure', message: 'upstream_failure' } } };
    for (const mode of modes.slice(0, -1)) assert.deepEqual(await call(gateway.port, '/value'), failure, mode);
    const expected = modes.length - 1;
    const expires = performance.now() + 300;
    while (peer.released() < expected && performance.now() < expires) await delay(5);
    assert.equal(peer.requests(), expected);
    assert.equal(peer.sentResponses(), expected);
    assert.equal(peer.released(), expected);
    assert.deepEqual(await call(gateway.port, '/value'), value);
  });
});

function cancelledBy(error: unknown, reason: Error): boolean {
  return error instanceof Error && error.name === 'AbortError' && error.cause === reason;
}

test('integration: eight stalled calls bound gateway capacity and expire without retry', { timeout: 8000 }, async () => {
  await scope(async own => {
    const manifest = writePKI(directory(own));
    const peer = await start(own, 'fixture', { PKI_MANIFEST: manifest, FIXTURE_MODES: 'hold' });
    const gateway = await start(own, 'gateway', { PKI_MANIFEST: manifest, PROVIDER_ORIGIN: providerURL(peer.port) });
    const abort = new AbortController();
    const teardown = new Error('Capacity fixture teardown');
    const pending: Promise<PromiseSettledResult<Awaited<ReturnType<typeof call>>>>[] = [];
    own(async () => {
      abort.abort(teardown);
      const failures: unknown[] = [];
      for (const result of await Promise.all(pending)) {
        if (result.status === 'rejected' && !cancelledBy(result.reason, teardown)) failures.push(result.reason);
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'Capacity fixture calls failed');
    });
    for (let i = 0; i < 8; i++) {
      pending.push(call(gateway.port, '/value', { signal: abort.signal }).then(
        value => ({ status: 'fulfilled', value }),
        (reason: unknown) => ({ status: 'rejected', reason }),
      ));
    }
    const expires = performance.now() + 390;
    while (peer.requests() < 8 && performance.now() < expires) await delay(5);
    assert.equal(peer.requests(), 8);
    assert.deepEqual(await call(gateway.port, '/value'), {
      status: 503, body: { error: { code: 'busy', message: 'busy' } },
    });
    const results = await Promise.all(pending);
    // Cleanup reports rejected calls with their original errors.
    if (results.some(result => result.status === 'rejected')) return;
    for (const result of results) {
      assert.equal(result.status, 'fulfilled');
      assert.deepEqual(result.value, { status: 504, body: { error: { code: 'timeout', message: 'timeout' } } });
    }
    assert.equal(peer.requests(), 8);
    assert.equal((await call(gateway.port, '/value')).status, 504);
    assert.equal(peer.requests(), 9);
  });
});

test('integration: caller disconnect and gateway shutdown close in-flight HTTPS connections', { timeout: 7000 }, async () => {
  await scope(async own => {
    const manifest = writePKI(directory(own));
    const peer = await start(own, 'fixture', { PKI_MANIFEST: manifest, FIXTURE_MODES: 'hold' });
    const gateway = await start(own, 'gateway', { PKI_MANIFEST: manifest, PROVIDER_ORIGIN: providerURL(peer.port) });

    async function waitCount(counter: () => number, want: number, expires = performance.now() + 180) {
      while (counter() < want && performance.now() < expires) await delay(5);
      assert.equal(counter(), want);
    }
    function pendingCall(expected: (error: unknown) => boolean) {
      const abort = new AbortController();
      const teardown = new Error('Disconnect fixture teardown');
      const checked = Promise.resolve().then(() => call(gateway.port, '/value', { signal: abort.signal })).then(
        () => assert.fail('The pending call unexpectedly completed'),
        (error: unknown) => {
          if (!expected(error) && !cancelledBy(error, teardown)) throw error;
        },
      );
      void checked.catch(() => {}); // Cleanup awaits the original promise.
      own(async () => {
        abort.abort(teardown);
        await checked;
      });
      return { abort: (reason: Error) => abort.abort(reason), checked };
    }
    const reset = new Socket();
    const resetClosed = new Promise<void>(resolve => { reset.once('close', () => resolve()); });
    own(async () => {
      reset.destroy();
      await resetClosed;
    });
    let resetError: Error | undefined;
    reset.on('error', error => { resetError = error; });
    const connected = once(reset, 'connect', { signal: AbortSignal.timeout(500) });
    reset.connect(gateway.port, '127.0.0.1');
    await connected;
    reset.write('GET /value HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    await waitCount(peer.requests, 1);
    reset.resetAndDestroy();
    await resetClosed;
    assert.equal(resetError, undefined);
    await waitCount(peer.released, 1);

    const releaseDeadline = performance.now() + 400;
    const closing = pendingCall(error => error instanceof Error && /socket hang up|reset/.test(error.message));
    await waitCount(peer.requests, 2);
    const stopping = gateway.stop();
    void stopping.catch(() => {}); // start() owns and joins this same promise during cleanup.
    await waitCount(peer.released, 2, releaseDeadline);
    assert.ok(performance.now() < releaseDeadline, 'Shutdown must release the peer before the ordinary outbound deadline');
    await stopping;
    assert.equal(gateway.exitCode(), 0);
    await closing.checked;
  });
});
