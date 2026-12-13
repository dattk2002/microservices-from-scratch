import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { nowSeconds } from '../contract.mts';
import { accessHeader, publicJwk, signCompact } from '../jose.mts';
import { thumbprint } from '../proof.mts';
import { run, withShutdown } from '../run.mts';
import { Fault, type PeerResponse } from '../transport.mts';

test('unit: CLI keeps signal handlers through pending cleanup', async () => {
  const signals = new EventEmitter();
  let release = () => {};
  const cleanup = new Promise<void>(resolve => { release = resolve; });
  let aborted = false;
  const done = withShutdown(signals, async signal => {
    signal.addEventListener('abort', () => { aborted = true; });
    await cleanup;
  });
  try {
    assert.equal(signals.emit('SIGTERM'), true);
    assert.equal(aborted, true);
    assert.equal(signals.emit('SIGTERM'), true);
    assert.equal(signals.emit('SIGINT'), true);
  } finally {
    release();
    await done;
  }
  assert.equal(signals.listenerCount('SIGTERM'), 0);
  assert.equal(signals.listenerCount('SIGINT'), 0);
});

test('unit: CLI classifies malformed peer contracts as 502', async () => {
  const pair = () => generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  const issuer = pair();
  const proof = pair();
  const jwk = publicJwk(proof.publicKey.export({format: 'jwk'}));
  assert.ok(jwk);
  const client = {issuer: issuer.publicKey, jwk, proof: proof.privateKey, secret: Buffer.alloc(32)};
  const iat = nowSeconds();
  const claims = {
    iss: 'urn:lesson:107:issuer', aud: 'urn:lesson:107:resource', sub: 'demo-user',
    scope: 'read:value', iat, exp: iat + 30, jti: Buffer.alloc(16).toString('base64url'),
    cnf: {jkt: thumbprint(jwk)},
  };
  const access_token = signCompact(accessHeader, claims, issuer.privateKey);
  const expired = signCompact(accessHeader, {...claims, iat: iat - 30, exp: iat}, issuer.privateKey);
  const envelope = {access_token, token_type: 'DPoP', expires_in: 30, scope: 'read:value'};
  const accepted = JSON.stringify(envelope);
  const headers = new Map([['cache-control', 'no-store'], ['pragma', 'no-cache']]);
  const token = {status: 200, text: accepted, headers};
  const value = {status: 200, text: '{"value":"authorized"}', headers: new Map<string, string>()};
  const cases: Record<string, PeerResponse[]> = {
    'token syntax': [{...token, text: '{'}],
    'token duplicate': [{...token, text: accepted.slice(0, -1) + String.raw`,"sc\u006fpe":"read:value"}`}],
    'token shape': [{...token, text: JSON.stringify({...envelope, expires_in: '30'})}],
    'token JWT': [{...token, text: JSON.stringify({...envelope, access_token: 'bad.jwt.value'})}],
    'expired token': [{...token, text: JSON.stringify({...envelope, access_token: expired})}],
    'token cache': [{...token, headers: new Map([['cache-control', 'no-store']])}],
    'resource syntax': [token, {...value, text: '{'}],
    'resource duplicate': [token, {...value, text: String.raw`{"value":"authorized","v\u0061lue":"authorized"}`}],
    'resource shape': [token, {...value, text: '{"value":"unauthorized"}'}],
  };
  const auth = 'http://127.0.0.1:8001';
  const resource = 'http://127.0.0.1:8002';
  const signal = new AbortController().signal;
  for (const [name, responses] of Object.entries(cases)) {
    let calls = 0;
    await assert.rejects(run(auth, resource, client, signal, async url => {
      assert.equal(url.pathname, calls++ === 1 ? '/value' : '/token');
      const next = responses.shift();
      assert.ok(next);
      return next;
    }), (error: unknown) => error instanceof Fault && error.status === 502, name);
    assert.equal(responses.length, 0, name);
  }
  assert.deepEqual(await run(auth, resource, client, signal, async url =>
    url.pathname === '/token' ? token : value), {value: 'authorized'});

  const controller = new AbortController();
  await assert.rejects(run(auth, resource, client, controller.signal, async url => {
    if (url.pathname === '/token') return token;
    controller.abort();
    return value;
  }), (error: unknown) => error === controller.signal.reason);

  const timeout = new Fault(504);
  await assert.rejects(run(auth, resource, client, signal, async () => { throw timeout; }),
    (error: unknown) => error === timeout);
});
