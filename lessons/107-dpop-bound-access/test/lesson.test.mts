import { assertActive, ownedWait } from './fixture.mts';
import {Wire as FramedWire, outbound as profileOutbound, deadline as profileDeadline} from '../transport.mts';
import {cleanupStack} from './fixture.mts';
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { ClientRequest } from 'node:http';
import { test } from 'node:test';
import { thumbprint } from '../proof.mts';
import { ReplayTable, ValidationClock } from '../replay.mts';

import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { tokenHandler } from '../auth.mts';
import { exact, grant, nowSeconds, origin } from '../contract.mts';
import { accessHeader, publicJwk, signCompact, verifyAccess } from '../jose.mts';
import { basic, initKeys, loadAuth, loadClient } from '../keys.mts';
import { makeProof, tokenHash, verifyProof, type ProofContext } from '../proof.mts';
import { valueHandler } from '../resource.mts';
import { deadline, Fault, listenerOrigin, outbound, Wire } from '../transport.mts';
import { at, child, cleanup, peer, raw, request, until } from './fixture.mts';

test('unit: listener origin omits the default port from DPoP endpoint URLs', () => {
  assert.equal(listenerOrigin(80) + '/token', 'http://127.0.0.1/token');
  assert.equal(listenerOrigin(80) + '/value', 'http://127.0.0.1/value');
  assert.equal(listenerOrigin(8080) + '/value', 'http://127.0.0.1:8080/value');
});

test('unit: peer origins reject port zero and normalize explicit default ports', () => {
  for (const protocol of ['http', 'https']) {
    assert.throws(() => origin(protocol + '://127.0.0.1:0'), /Expected loopback origin/);
  }
  assert.equal(origin('http://127.0.0.1:80'), 'http://127.0.0.1');
  assert.equal(origin('https://127.0.0.1:443'), 'https://127.0.0.1');
});

test('unit: public JWK validation rejects canonical off-curve coordinates', () => {
  const zero = Buffer.alloc(32).toString('base64url');
  assert.equal(publicJwk({kty: 'EC', crv: 'P-256', x: zero, y: zero}), undefined);
});

test('unit: RFC 7638 canonical member order for a public P-256 point', () => {
  assert.equal(thumbprint({ kty: 'EC', crv: 'P-256',
    x: 'axfR8uEsQkf4vOblY6RA8ncDfYEt6zOg9KE5RdiYwpY',
    y: 'T-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU' }),
  'xx0BcA-wMohw8atYDJOe6peGModklG2wRHBlXHMvl0M');
});

test('unit: a canonical off-curve JWK has no thumbprint', () => {
  const zero = Buffer.alloc(32).toString('base64url');
  assert.equal(thumbprint({kty: 'EC', crv: 'P-256', x: zero, y: zero}), undefined);
});

test('unit: replay admission distinguishes proof keys that share a live JTI', () => {
  const replay = new ReplayTable();
  assert.equal(replay.claim('first-thumbprint', 'shared-jti', 105, 100), 'claimed');
  assert.equal(replay.claim('second-thumbprint', 'shared-jti', 105, 100), 'claimed');
  assert.equal(replay.claim('first-thumbprint', 'shared-jti', 105, 101), 'replay');
  assert.equal(replay.claim('second-thumbprint', 'shared-jti', 105, 101), 'replay');
});

test('unit: a full replay table retains live entries until the exact cutoff', () => {
  const replay = new ReplayTable();
  for (let i = 0; i < 16; i++) assert.equal(replay.claim('key', String(i), 105, 100), 'claimed');
  assert.equal(replay.claim('other', '0', 106, 101), 'full');
  for (let i = 0; i < 16; i++) {
    assert.equal(replay.claim('key', String(i), 105, 104), 'replay', 'live entry ' + i);
  }
  assert.equal(replay.claim('other', '0', 110, 105), 'claimed');
});

test('unit: validation time does not roll back across the proof cutoff', () => {
  const clock = new ValidationClock();
  assert.equal(clock.observe(100), 100);
  assert.equal(clock.observe(105), 105);
  assert.equal(clock.observe(104), 105);
});


const form = 'grant_type=client_credentials';
const tokenUrl = 'http://127.0.0.1:8001/token';
const valueUrl = 'http://127.0.0.1:8002/value';
const keyPair = () => generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
const jti = Buffer.alloc(16).toString('base64url');

test('unit: proof expiration must be a safe NumericDate', () => {
  const key = keyPair();
  const jwk = publicJwk(key.publicKey.export({format: 'jwk'}));
  assert.ok(jwk);
  const context = {method: 'POST', url: tokenUrl} satisfies ProofContext;
  const max = Number.MAX_SAFE_INTEGER;
  const last = makeProof(context, key.privateKey, jwk, max - 5);
  assert.equal(verifyProof(last, context, max - 1)?.expiresSec, max);
  assert.equal(verifyProof(last, context, max), undefined);
  const overflow = makeProof(context, key.privateKey, jwk, max - 1);
  assert.equal(verifyProof(overflow, context, max - 1), undefined);
});

test('unit: auth rejects an unrepresentable final expiration before replay admission', t => {
  const issuer = keyPair();
  const client = keyPair();
  const jwk = publicJwk(client.publicKey.export({format: 'jwk'}));
  assert.ok(jwk);
  const secret = Buffer.alloc(32, 1);
  const max = Number.MAX_SAFE_INTEGER;
  const proof = makeProof({method: 'POST', url: tokenUrl}, client.privateKey, jwk, max - 30);
  const headers = new Map([['dpop', proof], ['authorization', basic(secret)]]);
  const last = tokenHandler(issuer.privateKey, secret, () => max - 30);
  assert.equal(verifyAccess(tokenOf(last(form, headers, tokenUrl).body), issuer.publicKey, max - 30)?.exp, max);

  const claim = t.mock.method(ReplayTable.prototype, 'claim');
  let second = max - 30;
  const overflow = tokenHandler(issuer.privateKey, secret, () => second++);
  const result = overflow(form, headers, tokenUrl);
  assert.equal(result.status, 500);
  assert.deepEqual(result.body, {error: 'server_error'});
  assert.equal(claim.mock.callCount(), 0);
});

test('unit: proof verifies method, URI, token hash, public key, signature and freshness', () => {
  const key = keyPair();
  const jwk = key.publicKey.export({format: 'jwk'});
  const ath = tokenHash('test-token');
  const expected = {method: 'GET', url: valueUrl, ath} satisfies Parameters<typeof verifyProof>[1];
  const header = {typ: 'dpop+jwt', alg: 'ES256', jwk};
  const claims = {jti, htm: 'GET', htu: valueUrl, iat: 100, ath};
  const valid = signCompact(header, claims, key.privateKey);
  assert.equal(verifyProof(valid, expected, 104)?.expiresSec, 105);
  assert.equal(verifyProof(valid, expected, 99), undefined);
  assert.equal(verifyProof(valid, expected, 105), undefined);
  for (const mutation of [{htm: 'POST'}, {htu: valueUrl + '?x=1'}, {ath: tokenHash('different-token')}]) {
    assert.equal(verifyProof(signCompact(header, {...claims, ...mutation}, key.privateKey), expected, 100), undefined);
  }
  assert.equal(verifyProof(signCompact({...header, jwk: key.privateKey.export({format: 'jwk'})}, claims, key.privateKey),
    expected, 100), undefined);
  assert.equal(verifyProof(signCompact(header, claims, keyPair().privateKey), expected, 100), undefined);
});

function signRawClaims(header: object, payload: string, key: KeyObject): string {
  return signRawJson(JSON.stringify(header), payload, key);
}

function signRawJson(header: string, payload: string, key: KeyObject): string {
  const input = Buffer.from(header).toString('base64url') + '.' +
    Buffer.from(payload).toString('base64url');
  return input + '.' + sign('sha256', Buffer.from(input), {key, dsaEncoding: 'ieee-p1363'}).toString('base64url');
}

test('unit: proof signature verifies against original compact JSON bytes', () => {
  const client = keyPair();
  const jwk = client.publicKey.export({format: 'jwk'});
  const header = `{ "jwk": ${JSON.stringify(jwk)}, "alg": "ES256", "typ": "dpop+jwt" }`;
  const claims = `{ "iat": 100, "htu": "${tokenUrl}", "htm": "POST", "jti": "${jti}" }`;
  const proof = signRawJson(header, claims, client.privateKey);
  assert.equal(verifyProof(proof, {method: 'POST', url: tokenUrl}, 100)?.jti, jti);
});

test('unit: access signature verifies against original compact JSON bytes', () => {
  const issuer = keyPair();
  const header = '{ "kid": "issuer", "typ": "at+jwt", "alg": "ES256" }';
  const claims = `{ "cnf": { "jkt": "${tokenHash('fixture')}" }, "exp": 130,
    "iat": 100, "jti": "${jti}", "scope": "read:value", "sub": "demo-user",
    "aud": "urn:lesson:107:resource", "iss": "urn:lesson:107:issuer" }`;
  const token = signRawJson(header, claims, issuer.privateKey);
  assert.equal(verifyAccess(token, issuer.publicKey, 100)?.exp, 130);
});

test('unit: signed proof rejects duplicate decoded jti and an inexact iat', () => {
  const key = keyPair();
  const header = {typ: 'dpop+jwt', alg: 'ES256', jwk: key.publicKey.export({format: 'jwk'})};
  const payload = JSON.stringify({jti, htm: 'POST', htu: tokenUrl, iat: 100});
  const context = {method: 'POST', url: tokenUrl} as const;
  const verify = (claims: string) => verifyProof(signRawClaims(header, claims, key.privateKey), context, 100);
  assert.equal(verify(payload)?.jti, jti);
  assert.equal(verify(payload.replace('"jti":', String.raw`"j\u0074i":"${jti}","jti":`)), undefined);
  assert.equal(verify(payload.replace('"iat":100', '"iat":100.000000000000001')), undefined);
});

test('unit: signed access token rejects duplicate decoded jti and an inexact exp', () => {
  const issuer = keyPair();
  const payload = JSON.stringify({iss: 'urn:lesson:107:issuer', aud: 'urn:lesson:107:resource',
    sub: 'demo-user', scope: 'read:value', jti, iat: 100, exp: 130, cnf: {jkt: tokenHash('fixture')}});
  const verify = (claims: string) =>
    verifyAccess(signRawClaims(accessHeader, claims, issuer.privateKey), issuer.publicKey, 100);
  assert.equal(verify(payload)?.exp, 130);
  assert.equal(verify(payload.replace('"jti":', String.raw`"j\u0074i":"${jti}","jti":`)), undefined);
  assert.equal(verify(payload.replace('"exp":130', '"exp":130.000000000000001')), undefined);
});

test('unit: malformed form never reaches client authentication', () => {
  for (const input of ['grant_type=%', 'grant_type=%FF', 'grant_type=x&grant%5ftype=y',
    'grant_type=x&client_id=demo-client', 'grant_type', '']) assert.equal(grant(input), undefined);
  assert.equal(grant('grant%5ftype=client%5Fcredentials'), 'client_credentials');
});

test('unit: failed Basic and grant validation leave a valid proof unclaimed', () => {
  const client = keyPair();
  const secret = Buffer.alloc(32, 1);
  const issue = tokenHandler(keyPair().privateKey, secret, () => 100);
  const proof = signCompact({typ: 'dpop+jwt', alg: 'ES256', jwk: client.publicKey.export({format: 'jwk'})},
    {jti, iat: 100, htm: 'POST', htu: tokenUrl}, client.privateKey);
  const headers = new Map([['dpop', proof], ['authorization', basic(Buffer.alloc(32, 2))]]);
  assert.deepEqual(issue('grant_type=wrong', headers, tokenUrl).body, {error: 'invalid_client'});
  const encodedSecret = secret.toString('base64url');
  headers.set('authorization', 'Basic ' + Buffer.from('other-client:' + encodedSecret).toString('base64'));
  const wrongClient = issue(form, headers, tokenUrl);
  assert.equal(wrongClient.status, 401);
  assert.deepEqual(wrongClient.body, {error: 'invalid_client'});
  headers.set('authorization', 'Basic ' + Buffer.from('demo-client:' + encodedSecret).toString('base64'));
  assert.deepEqual(issue('grant_type=wrong', headers, tokenUrl).body, {error: 'unsupported_grant_type'});
  assert.equal(issue(form, headers, tokenUrl).status, 200);
  assert.deepEqual(issue(form, headers, tokenUrl).body, {error: 'invalid_dpop_proof'});
});

test('unit: Basic credentials accept an ASCII space run and reject tab separators', () => {
  const client = keyPair();
  const secret = Buffer.alloc(32, 1);
  const issue = tokenHandler(keyPair().privateKey, secret, () => 100);
  const jwk = client.publicKey.export({format: 'jwk'});
  const proof = signCompact({typ: 'dpop+jwt', alg: 'ES256', jwk},
    {jti, iat: 100, htm: 'POST', htu: tokenUrl}, client.privateKey);
  const credential = Buffer.from('demo-client:' + secret.toString('base64url')).toString('base64');
  const requestToken = (separator: string) => issue(form,
    new Map([['authorization', 'Basic' + separator + credential], ['dpop', proof]]), tokenUrl);
  assert.deepEqual(requestToken(' \t').body, {error: 'invalid_client'});
  assert.equal(requestToken('  ').status, 200);
});

test('unit: DPoP credentials accept an ASCII space run and reject tab separators', () => {
  const issuer = keyPair();
  const client = keyPair();
  const jwk = client.publicKey.export({format: 'jwk'});
  const authorize = valueHandler(issuer.publicKey, () => 100);
  const raw = signCompact(accessHeader, {iss: 'urn:lesson:107:issuer',
    aud: 'urn:lesson:107:resource', sub: 'demo-user', scope: 'read:value',
    iat: 100, exp: 130, jti, cnf: {jkt: thumbprint(jwk)}}, issuer.privateKey);
  const proof = signCompact({typ: 'dpop+jwt', alg: 'ES256', jwk},
    {jti, htm: 'GET', htu: valueUrl, iat: 100,
      ath: createHash('sha256').update(raw, 'ascii').digest('base64url')}, client.privateKey);
  const requestValue = (separator: string) =>
    authorize(new Map([['authorization', 'DPoP' + separator + raw], ['dpop', proof]]), valueUrl);
  assert.deepEqual(requestValue(' \t'), {status: 401, code: 'invalid_token'});
  assert.equal(requestValue('  ').status, 200);
});

test('unit: advertised token lifetime starts at the final validation second', () => {
  const issuer = keyPair();
  const client = keyPair();
  const secret = Buffer.alloc(32, 1);
  const seconds = [100, 101];
  const issue = tokenHandler(issuer.privateKey, secret, () => {
    const second = seconds.shift();
    assert.ok(second !== undefined);
    return second;
  });
  const proof = signCompact({typ: 'dpop+jwt', alg: 'ES256', jwk: client.publicKey.export({format: 'jwk'})},
    {jti, iat: 100, htm: 'POST', htu: tokenUrl}, client.privateKey);
  const result = issue(form, new Map([['dpop', proof], ['authorization', basic(secret)]]), tokenUrl);
  assert.equal(result.status, 200);
  const token = tokenOf(result.body);
  const claims = verifyAccess(token, issuer.publicKey, 101);
  assert.equal(claims?.iat, 101);
  assert.equal(claims?.exp, 131);
});

test('unit: valid signatures and proofs still require issuer, audience and key binding', () => {
  const issuer = keyPair();
  const client = keyPair();
  const jwk = client.publicKey.export({format: 'jwk'});
  const authorize = valueHandler(issuer.publicKey, () => 100);
  const claims = {iss: 'urn:lesson:107:issuer', aud: 'urn:lesson:107:resource', sub: 'demo-user',
    scope: 'read:value', iat: 100, exp: 130, jti, cnf: {jkt: thumbprint(jwk)}};
  const access = (patch: object) => {
    const raw = signCompact(accessHeader, {...claims, ...patch}, issuer.privateKey);
    const proof = signCompact({typ: 'dpop+jwt', alg: 'ES256', jwk},
      {jti, htm: 'GET', htu: valueUrl, iat: 100, ath: tokenHash(raw)}, client.privateKey);
    return authorize(new Map([['authorization', 'DPoP ' + raw], ['dpop', proof]]), valueUrl);
  };
  for (const mutation of [{iss: 'wrong'}, {aud: 'wrong'}, {cnf: {jkt: tokenHash('other key')}}]) {
    assert.deepEqual(access(mutation), {status: 401, code: 'invalid_token'});
  }
  assert.deepEqual(access({scope: 'read:values'}), {status: 403, code: 'insufficient_scope'});
  assert.equal(access({}).status, 200);
});

test('unit: response wire distinguishes body EOF from pipelined response bytes', () => {
  const head = 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n';
  for (const extra of ['', head + '{}']) {
    const wire = new Wire();
    wire.push(Buffer.from(head + '{}' + extra));
    wire.begin(2);
    assert.equal(wire.complete(2), extra === '');
  }
});

async function setup(t: TestContext) {
  assertActive(t);
  const creating = mkdtemp(join(tmpdir(), 'lesson-107-'));
  cleanup(t, async () => rm(await creating, {recursive: true, force: true}));
  const directory = await creating;
  assertActive(t);
  const KEY_DIR = join(directory, 'keys');
  initKeys(KEY_DIR);
  return {KEY_DIR, ...loadClient(KEY_DIR)};
}

function tokenOf(value: unknown): string {
  assert.ok(exact(value, ['access_token', 'token_type', 'expires_in', 'scope']));
  assert.equal(value.token_type, 'DPoP');
  assert.equal(value.expires_in, 30);
  assert.equal(value.scope, 'read:value');
  assert.equal(typeof value.access_token, 'string');
  if (typeof value.access_token !== 'string') throw new Error('Missing token');
  return value.access_token;
}

test('integration: CLI obtains and uses a bound access token across separate processes', async t => {
  const {KEY_DIR} = await setup(t);
  const auth = child(t, ['auth.mts'], {KEY_DIR});
  const resource = child(t, ['resource.mts'], {KEY_DIR});
  const AUTH_ORIGIN = at(await auth.port('auth'));
  const RESOURCE_ORIGIN = at(await resource.port('resource'));
  const cli = child(t, ['run.mts'], {KEY_DIR, AUTH_ORIGIN, RESOURCE_ORIGIN});
  assert.deepEqual(await cli.result(), {code: 0, stdout: '{"value":"authorized"}\n', stderr: ''});
  await auth.stop();
  await resource.stop();
});

test('integration: Basic rejection preserves proof and concurrent reuse has one winner', async t => {
  const client = await setup(t);
  const auth = child(t, ['auth.mts'], {KEY_DIR: client.KEY_DIR});
  const port = await auth.port('auth');
  const proof = makeProof({method: 'POST', url: at(port) + '/token'}, client.proof, client.jwk, nowSeconds());
  const encodedSecret = client.secret.toString('base64url');
  const wrongClient = 'Basic ' + Buffer.from('other-client:' + encodedSecret).toString('base64');
  for (const Authorization of ['', basic(Buffer.alloc(32)), wrongClient]) {
    const result = await request(t, port, '/token', {body: form, headers: {DPoP: proof, ...(Authorization ? {Authorization} : {})}});
    assert.equal(result.status, 401);
    assert.equal(result.headers.get('www-authenticate'), 'Basic realm="lesson-107"');
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.deepEqual(result.value, {error: 'invalid_client'});
  }
  const Authorization = 'Basic ' + Buffer.from('demo-client:' + encodedSecret).toString('base64');
  const send = () => request(t, port, '/token', {body: form, headers: {Authorization, DPoP: proof}});
  const results = await Promise.allSettled([send(), send()]);
  const statuses = results.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value.status;
  });
  assert.deepEqual(statuses.sort(), [200, 400]);
  assert.deepEqual((await send()).value, {error: 'invalid_dpop_proof'});
});

async function checkReplayCapacity(
  t: TestContext,
  client: Awaited<ReturnType<typeof setup>>,
  context: ProofContext,
  use: (proof: string) => ReturnType<typeof request>,
  fullError: {status: number; value: unknown},
  replayError: {status: number; value: unknown},
) {
  const check = async (proof: string, expected: {status: number; value: unknown}) => {
    const {status, value} = await use(proof);
    assert.deepEqual({status, value}, expected);
  };
  const proof = (id: string, iat: number) => signCompact(
    {typ: 'dpop+jwt', alg: 'ES256', jwk: client.jwk},
    {jti: id, htm: context.method, htu: context.url, iat,
      ...(context.ath === undefined ? {} : {ath: context.ath})}, client.proof);
  const admittedAt = nowSeconds() - 2;
  const cutoff = admittedAt + 5;
  const admitted = Array.from({length: 16}, () =>
    proof(randomBytes(16).toString('base64url'), admittedAt));
  for (const signed of admitted) assert.equal((await use(signed)).status, 200);

  const rejectedId = randomBytes(16).toString('base64url');
  const rejectedAt = nowSeconds();
  await check(proof(rejectedId, rejectedAt), fullError);
  for (const signed of admitted) await check(signed, replayError);
  assert.ok(nowSeconds() < cutoff, 'All replay checks finished while the proofs were live');

  await until(t, () => nowSeconds() >= cutoff, 3500);
  const refreshedAt = nowSeconds();
  assert.ok(refreshedAt < rejectedAt + 5, 'An incorrectly claimed JTI would still be live');
  const refreshed = proof(rejectedId, refreshedAt);
  assert.equal((await use(refreshed)).status, 200);
  await check(refreshed, replayError);
}

test('integration: auth keeps all sixteen live proofs when replay capacity is full', async t => {
  const client = await setup(t);
  const auth = child(t, ['auth.mts'], {KEY_DIR: client.KEY_DIR});
  const port = await auth.port('auth');
  const Authorization = basic(client.secret);
  await checkReplayCapacity(t, client, {method: 'POST', url: at(port) + '/token'},
    DPoP => request(t, port, '/token', {body: form, headers: {Authorization, DPoP}}),
    {status: 503, value: {error: 'temporarily_unavailable'}},
    {status: 400, value: {error: 'invalid_dpop_proof'}});
});

test('integration: stolen token, Bearer substitution and query fail before proof consumption', async t => {
  const client = await setup(t);
  const other = await setup(t);
  const auth = child(t, ['auth.mts'], {KEY_DIR: client.KEY_DIR});
  const resource = child(t, ['resource.mts'], {KEY_DIR: client.KEY_DIR});
  const ap = await auth.port('auth');
  const rp = await resource.port('resource');
  const DPoP = makeProof({method: 'POST', url: at(ap) + '/token'}, client.proof, client.jwk, nowSeconds());
  const token = tokenOf((await request(t, ap, '/token', {body: form, headers: {Authorization: basic(client.secret), DPoP}})).value);
  const context = {method: 'GET', url: at(rp) + '/value', ath: tokenHash(token)} as const;
  const wrong = makeProof(context, other.proof, other.jwk, nowSeconds());
  const right = makeProof(context, client.proof, client.jwk, nowSeconds());
  const use = (path: string, authorization: string, proof: string) =>
    request(t, rp, path, {headers: {Authorization: authorization, DPoP: proof}});
  assert.deepEqual((await use('/value', 'DPoP ' + token, wrong)).value,
    {error: {code: 'invalid_token', message: 'invalid_token'}});
  assert.equal((await use('/value', 'Bearer ' + token, right)).status, 401);
  assert.equal((await use('/value?x=1', 'DPoP ' + token, right)).status, 400);
  assert.deepEqual((await use('/value', 'DPoP ' + token, right)).value, {value: 'authorized'});
  assert.deepEqual((await use('/value', 'DPoP ' + token, right)).value,
    {error: {code: 'invalid_dpop_proof', message: 'invalid_dpop_proof'}});
});

test('integration: invalid ath leaves the same proof key and JTI available for correction', async t => {
  const client = await setup(t);
  const auth = child(t, ['auth.mts'], {KEY_DIR: client.KEY_DIR});
  const resource = child(t, ['resource.mts'], {KEY_DIR: client.KEY_DIR});
  const ap = await auth.port('auth');
  const rp = await resource.port('resource');
  const issued = await request(t, ap, '/token', {body: form, headers: {
    Authorization: basic(client.secret),
    DPoP: makeProof({method: 'POST', url: at(ap) + '/token'}, client.proof, client.jwk, nowSeconds()),
  }});
  assert.equal(issued.status, 200);
  const token = tokenOf(issued.value);
  const header = {typ: 'dpop+jwt', alg: 'ES256', jwk: client.jwk};
  const claims = {jti, htm: 'GET', htu: at(rp) + '/value', iat: nowSeconds()};
  const use = (ath: string) => request(t, rp, '/value', {headers: {
    Authorization: 'DPoP ' + token,
    DPoP: signCompact(header, {...claims, ath}, client.proof),
  }});
  const rejected = await use(createHash('sha256').update(token + '.', 'ascii').digest('base64url'));
  assert.equal(rejected.status, 401);
  assert.deepEqual(rejected.value, {error: {code: 'invalid_dpop_proof', message: 'invalid_dpop_proof'}});
  const accepted = await use(createHash('sha256').update(token, 'ascii').digest('base64url'));
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.value, {value: 'authorized'});
});

test('integration: resource rejects the seventeenth live proof and retains all admitted proofs', async t => {
  const client = await setup(t);
  const auth = child(t, ['auth.mts'], {KEY_DIR: client.KEY_DIR});
  const resource = child(t, ['resource.mts'], {KEY_DIR: client.KEY_DIR});
  const ap = await auth.port('auth');
  const rp = await resource.port('resource');
  const proof = makeProof({method: 'POST', url: at(ap) + '/token'}, client.proof, client.jwk, nowSeconds());
  const issued = await request(t, ap, '/token', {body: form, headers: {
    Authorization: basic(client.secret), DPoP: proof,
  }});
  assert.equal(issued.status, 200);
  const token = tokenOf(issued.value);
  const context = {method: 'GET', url: at(rp) + '/value', ath: tokenHash(token)} as const;
  await checkReplayCapacity(t, client, context,
    DPoP => request(t, rp, '/value', {headers: {Authorization: 'DPoP ' + token, DPoP}}),
    {status: 503, value: {error: {code: 'busy', message: 'busy'}}},
    {status: 401, value: {error: {code: 'invalid_dpop_proof', message: 'invalid_dpop_proof'}}});
});

test('integration: inbound accepts transfer-coding OWS with a separately written body', async t => {
  const {KEY_DIR} = await setup(t);
  const observer = `
    import { channel } from 'node:diagnostics_channel';
    channel('http.server.request.start').subscribe(({request}) => {
      if (request.url === '/token') console.log('TOKEN_HEADERS');
    });
  `;
  const auth = child(t, ['--import', 'data:text/javascript,' + encodeURIComponent(observer), 'auth.mts'], {KEY_DIR});
  const port = await auth.port('auth');
  const pending = raw(t, port, 'POST /token HTTP/1.1\r\nHost: 127.0.0.1:' + port +
    '\r\nContent-Type: application/x-www-form-urlencoded\r\nTransfer-Encoding: chunked\t\r\n\r\n');
  await auth.waitForOutput('TOKEN_HEADERS');
  pending.socket.end(form.length.toString(16) + '\r\n' + form + '\r\n0\r\n\r\n');
  assert.match(await pending.done, /^HTTP\/1.1 401 /);
});

test('integration: HTTP profile bounds headers and decoded body independently', async t => {
  const {KEY_DIR, secret, proof, jwk} = await setup(t);
  const auth = child(t, ['auth.mts'], {KEY_DIR});
  const port = await auth.port('auth');
  const host = 'Host: 127.0.0.1:' + port + '\r\n';
  const post = (extra: string, body: string | Buffer = '', halfClose = false) =>
    raw(t, port, Buffer.concat([Buffer.from('POST /token HTTP/1.1\r\n' + host + extra + '\r\n', 'latin1'),
      Buffer.from(body)]), halfClose).done;
  const type = 'Content-Type: application/x-www-form-urlencoded\r\n';
  const length = 'Content-Length: ' + form.length + '\r\n';
  assert.match(await post(type + length + 'X-Extension: \xff\r\n', form, true), /^HTTP\/1.1 401 /);
  assert.match(await post(type + length + 'DPoP: x\r\nDPoP: y\r\n', form), /^HTTP\/1.1 400 /);
  assert.match(await post(type + length + 'Authorization: Basic YQ==\r\nAuthorization: Basic Yg==\r\n', form),
    /^HTTP\/1.1 400 /);
  assert.match(await post(type + length + 'Transfer-Encoding: chunked\r\n', form), /^HTTP\/1.1 400 /);
  const expected = await post(type + length + 'Expect: 100-continue\r\n');
  assert.match(expected, /^HTTP\/1.1 400 /);
  assert.match(expected, /"error":"invalid_request"/);
  assert.match(await post(type + length + 'Connection: clo\xa0se\r\n', form), /^HTTP\/1.1 400 /);
  const overhead = Buffer.byteLength('POST /token HTTP/1.1\r\n' + host + type + length + 'X-Extension:x\r\n\r\n');
  const exactPadding = ' '.repeat(8192 - overhead);
  assert.match(await post(type + length + 'X-Extension:' + exactPadding + 'x\r\n', form), /^HTTP\/1.1 401 /);
  assert.match(await post(type + length + 'X-Extension:' + exactPadding + ' x\r\n', form), /^HTTP\/1.1 (400|431) /);
  assert.match(await post(length, form), /^HTTP\/1.1 415 /);
  assert.match(await post(type + 'Content-Length: 8193\r\n'), /^HTTP\/1.1 413 /);
  assert.match(await post(type + 'Content-Length: 1\r\n', Buffer.from([255])), /^HTTP\/1.1 400 /);
  const chunks = 'Transfer-Encoding: chunked\r\n';
  assert.match(await post(type + chunks, [...form].map(c => '1\r\n' + c + '\r\n').join('') + '0\r\n\r\n'), /^HTTP\/1.1 401 /);
  const chunked = (body: string) => [...body].map(c => '1\r\n' + c + '\r\n').join('') + '0\r\n\r\n';
  assert.match(await post(type + chunks, chunked(form.padEnd(8192, 'x'))), /^HTTP\/1.1 401 /);
  assert.match(await post(type + chunks, chunked(form.padEnd(8193, 'x'))), /^HTTP\/1.1 413 /);
  assert.match(await post(type + chunks, '1;x=y\r\nx\r\n0\r\n\r\n'), /^HTTP\/1.1 400 /);
  assert.match(await post(type + chunks, '1\r\nx\r\n0\r\nExtra: y\r\n\r\n'), /^HTTP\/1.1 400 /);
  assert.match(await post(type + length, form.slice(0, -1)), /^HTTP\/1.1 408 /);
  for (const next of [
    'CONNECT localhost:80 HTTP/1.1\r\n' + host + '\r\n',
    'GET /token HTTP/1.1\r\n' + host + 'Connection: upgrade\r\nUpgrade: websocket\r\n\r\n',
    'INVALID METHOD\r\n\r\n',
  ]) {
    const reply = await post(type + length, form + next);
    assert.match(reply, /^HTTP\/1.1 401 /);
    assert.equal(reply.match(/HTTP\/1\.1/g)?.length, 1);
  }
  const connect = await raw(t, port, 'CONNECT 127.0.0.1:' + port + ' HTTP/1.1\r\n' + host + '\r\n').done;
  assert.match(connect, /^HTTP\/1\.1 400 /);
  assert.match(connect, /\r\nConnection: close\r\n/i);
  const detached = await raw(t, port,
    'HEAD /token HTTP/1.1\r\n' + host + 'Connection: upgrade\r\nUpgrade: websocket\r\n\r\n').done;
  assert.match(detached, /^HTTP\/1.1 405 /);
  assert.match(detached, /Allow: POST/i);
  assert.ok(detached.endsWith('\r\n\r\n'));
  const authorization = basic(secret);
  const signedProof = makeProof({method: 'POST', url: at(port) + '/token'}, proof, jwk, nowSeconds());
  const upgraded = await post(type + length + 'Connection: upgrade\r\nUpgrade: websocket\r\n' +
    'Authorization: ' + authorization + '\r\nDPoP: ' + signedProof + '\r\n', form);
  assert.match(upgraded, /^HTTP\/1\.1 400 /);
  assert.match(upgraded, /\r\nConnection: close\r\n/i);
  assert.match(upgraded, /\r\n\r\n\{"error":"invalid_request"\}$/);
  const ordinary = await request(t, port, '/token', {body: form, headers: {
    Authorization: authorization, DPoP: signedProof,
  }});
  assert.equal(ordinary.status, 200);
  tokenOf(ordinary.value);
  assert.match(await raw(t, port, 'POST ' + at(port) + '/token HTTP/1.1\r\n' + host + type + length + '\r\n' + form).done,
    /^HTTP\/1.1 401 /);
  assert.match(await raw(t, port, 'POST /x/../token HTTP/1.1\r\n' + host + type + length + '\r\n' + form).done,
    /^HTTP\/1.1 404 /);
  assert.match(await raw(t, port, 'POST /token HTTP/1.0\r\n' + host + type + length + '\r\n' + form).done,
    /^HTTP\/1\.[01] 400 /);
  await auth.stop();
});

test('integration: partial body progress does not extend the receive deadline', async t => {
  const {KEY_DIR} = await setup(t);
  const auth = child(t, ['auth.mts'], {KEY_DIR});
  const port = await auth.port('auth');
  const prefix = form.slice(0, -8);
  const pending = raw(t, port, partialToken(port, prefix));
  let offset = prefix.length;
  const progress = setInterval(() => {
    if (!pending.socket.connecting && !pending.socket.destroyed && offset < form.length) {
      pending.socket.write(form.charAt(offset++));
    }
  }, 100);
  try {
    const reply = await pending.done;
    assert.match(reply, /^HTTP\/1.1 408 /);
    assert.match(reply, /"error":"invalid_request"/);
    assert.ok(offset > prefix.length, 'Received deadline while the body was progressing');
  } finally {
    clearInterval(progress);
  }
  await auth.stop();
});

function partialToken(port: number, prefix: string): string {
  return 'POST /token HTTP/1.1\r\nHost: 127.0.0.1:' + port +
    '\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ' + form.length +
    '\r\n\r\n' + prefix;
}

test('integration: reset and shutdown release pending token body reads', async t => {
  const {KEY_DIR} = await setup(t);
  // Track only the timeout armed by the token handler before its first await.
  // The connection watchdog is already armed when request-start is published.
  const observer = `
    import assert from 'node:assert/strict';
    import { createHook } from 'node:async_hooks';
    import { channel } from 'node:diagnostics_channel';

    let arming;
    const pending = new Map();
    const hook = createHook({
      init(id, type) {
        if (!arming || type !== 'Timeout') return;
        arming.ids.push(id);
        pending.set(id, arming);
      },
      before(id) {
        const read = pending.get(id);
        if (read) read.fired = true;
      },
      destroy(id) {
        const read = pending.get(id);
        if (!read) return;
        pending.delete(id);
        read.releasedAt = performance.now();
        report(read);
      },
    }).enable();

    function report(read) {
      if (!read.closed || read.releasedAt === undefined) return;
      assert.equal(read.fired, false, 'The body deadline fired after cancellation');
      assert.ok(read.releasedAt - read.startedAt < 500, 'The timer survived the receive budget');
      console.log('BODY_RELEASED');
    }

    const starts = channel('http.server.request.start');
    function observe({request, server}) {
      if (request.url !== '/token' || request.headers['content-type'] !== 'application/x-www-form-urlencoded') return;
      const read = {ids: [], startedAt: performance.now(), closed: false, fired: false};
      arming = read;
      server.once('request', () => { arming = undefined; });
      const readers = request.listenerCount('data');
      request.once('data', () => {
        assert.equal(read.ids.length, 1, 'An active body deadline must be observed');
        assert.ok(!request.complete);
        assert.equal(request.listenerCount('data'), readers + 1);
        console.log('BODY_PENDING');
      });
      request.once('close', () => queueMicrotask(() => {
        assert.ok(!request.complete);
        assert.equal(request.listenerCount('data'), readers, 'The body reader is still attached');
        read.closed = true;
        report(read);
      }));
    }
    starts.subscribe(observe);
    process.once('exit', () => {
      starts.unsubscribe(observe);
      hook.disable();
    });
  `;
  const auth = child(t, ['--import', 'data:text/javascript,' + encodeURIComponent(observer), 'auth.mts'], {KEY_DIR});
  const port = await auth.port('auth');
  const reset = raw(t, port, partialToken(port, 'g'));
  await auth.waitForOutput('BODY_PENDING');
  reset.socket.resetAndDestroy();
  assert.equal(await reset.done, '');
  await auth.waitForOutput('BODY_RELEASED');
  assert.equal((await request(t, port, '/token', {body: form})).status, 401);

  const shutdown = raw(t, port, partialToken(port, 'g'));
  await auth.waitForOutput('BODY_PENDING', 2);
  await auth.stop();
  assert.equal(await shutdown.done, '');
  await auth.waitForOutput('BODY_RELEASED', 2);
});

test('integration: CLI contains redirect and closes stalled and canceled peers', async t => {
  const {KEY_DIR} = await setup(t);
  const destination = await peer(t, socket => { socket.end(); });
  const redirect = await peer(t, socket => { socket.end(
    'HTTP/1.1 302 Found\r\nLocation: ' + at(destination.port) + '/token\r\nContent-Length: 0\r\n\r\n'); },
    {expectCancellationReset: true});
  const cli = (port: number) => child(t, ['run.mts'], {
    KEY_DIR, AUTH_ORIGIN: at(port), RESOURCE_ORIGIN: at(destination.port),
  });
  const rejected = {code: 1, stdout: '', stderr: 'authorization_failed\n'};
  assert.deepEqual(await cli(redirect.port).result(), rejected);
  assert.equal(redirect.requests(), 1);
  assert.equal(destination.requests(), 0);
  let requestAt = 0;
  let closedAt = 0;
  const stall = await peer(t, socket => {
    requestAt = performance.now();
    closedAt = 0;
    socket.once('close', () => { closedAt = performance.now(); });
    socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\nContent-Length: 20\r\n\r\n{');
  }, {expectCancellationReset: true});
  assert.deepEqual(await cli(stall.port).result(), rejected);
  await until(t, () => stall.open() === 0);
  assert.ok(closedAt - requestAt >= 350, 'The ordinary deadline must fall outside the cancellation window');
  const canceled = cli(stall.port);
  await until(t, () => stall.requests() === 2);
  assert.equal(stall.open(), 1, 'The stalled request must still be pending at SIGTERM');
  canceled.signal();
  const [result] = await Promise.all([canceled.result(), until(t, () => closedAt !== 0, 350)]);
  assert.ok(closedAt - requestAt < 350, 'SIGTERM must close the peer socket before the ordinary deadline');
  assert.ok(performance.now() - requestAt < 350, 'The canceled child and its output must close within the same window');
  assert.deepEqual(result, rejected);
  assert.equal(stall.open(), 0);
  assert.equal(destination.requests(), 0);
});

test('unit: rollback cannot revive a proof pruned at the cutoff', () => {
  const key = keyPair();
  let time = 100;
  const secret = Buffer.alloc(32, 1);
  const issue = tokenHandler(keyPair().privateKey, secret, () => time);
  const authorization = basic(secret);
  const make = (iat: number, id: string) => signCompact(
    {typ: 'dpop+jwt', alg: 'ES256', jwk: key.publicKey.export({format: 'jwk'})},
    {jti: id, htm: 'POST', htu: tokenUrl, iat}, key.privateKey);
  const send = (dpop: string) => issue(form, new Map([['authorization', authorization], ['dpop', dpop]]), tokenUrl);
  const first = make(100, jti);
  assert.equal(send(first).status, 200);
  time = 105;
  assert.equal(send(make(105, Buffer.alloc(16, 2).toString('base64url'))).status, 200);
  time = 104;
  assert.deepEqual(send(first).body, {error: 'invalid_dpop_proof'});
});

test('integration: invalid environment is inert when importing all entrypoints', async t => {
  const imported = child(t, ['--input-type=module', '--eval',
    "await import('./auth.mts'); await import('./resource.mts'); await import('./run.mts');"],
  {PORT: 'bad', AUTH_ORIGIN: 'bad', RESOURCE_ORIGIN: 'bad', KEY_DIR: ''});
  assert.deepEqual(await imported.result(), {code: 0, stdout: '', stderr: ''});
});

function responseWire(body: Buffer | string, extra = '', version = '1.1') {
  return Buffer.concat([Buffer.from('HTTP/' + version + ' 200 OK\r\nContent-Type: application/json;charset=utf-8\r\n' +
    'Content-Length: ' + Buffer.byteLength(body) + '\r\n' + extra + '\r\n', 'latin1'), Buffer.from(body)]);
}

test('integration: outbound settles after local request and socket close', async t => {
  for (const valid of [true, false]) {
    const server = await peer(t, socket => {
      socket.write(responseWire(valid ? '{}' : Buffer.from([255])));
    }, {expectCancellationReset: true});
    const created = channel('http.client.request.created');
    let requestClosed = false;
    let socketClosed = false;
    let localRequest: ClientRequest | undefined;
    let requestClose: Promise<void> | undefined;
    let socketClose: Promise<void> | undefined;
    const observe = (event: unknown) => {
      if (typeof event !== 'object' || event === null || !('request' in event) ||
          !(event.request instanceof ClientRequest)) return;
      const request = event.request;
      localRequest = request;
      requestClose = new Promise<void>(resolve => request.once('close', () => {
        requestClosed = true;
        resolve();
      }));
      request.once('socket', socket => {
        socketClose = new Promise<void>(resolve => socket.once('close', () => {
          socketClosed = true;
          resolve();
        }));
      });
    };
    created.subscribe(observe);
    try {
      const call = outbound(new URL('/value', at(server.port)), {
        method: 'GET', end: deadline(), signal: t.signal, statuses: [200],
      });
      if (valid) assert.equal((await call).text, '{}');
      else await assert.rejects(call, error => error instanceof Fault && error.status === 502);
      assert.equal(requestClosed, true);
      assert.equal(socketClosed, true);
    } finally {
      created.unsubscribe(observe);
      localRequest?.destroy();
      await requestClose;
      await socketClose;
    }
  }
});

test('integration: outbound bounds decoded chunked bytes and rejects extensions and trailers', async t => {
  const head = 'HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\n' +
    'Transfer-Encoding: chunked\r\n\r\n';
  const body = '{"value":"authorized"}'.padEnd(8192, ' ');
  const encode = (text: string) => [...text].map(byte => '1\r\n' + byte + '\r\n').join('');
  const cases = [
    {wire: head + encode(body) + '0\r\n\r\n', want: 200},
    {wire: head + encode(body + ' ') + '0\r\n\r\n', want: 502},
    {wire: head + '2;extra=yes\r\n{}\r\n0\r\n\r\n', want: 502},
    {wire: head + '2\r\n{}\r\n0\r\nX-Trailer: extra\r\n\r\n', want: 502},
  ];
  for (const {wire, want} of cases) {
    // Keep the peer open so success must follow the terminating chunk.
    const server = await peer(t, socket => { socket.write(wire); }, {expectCancellationReset: true});
    const call = outbound(new URL('/value', at(server.port)), {
      method: 'GET', end: deadline(), signal: t.signal, statuses: [200],
    });
    if (want === 200) assert.equal((await call).text, body);
    else await assert.rejects(call, error => error instanceof Fault && error.status === want);
    assert.equal(server.requests(), 1);
    await until(t, () => server.open() === 0);
  }
});

test('integration: child result reclaims descendant-owned stdout after parent exit', async t => {
  const {requireReaper} = await import('./fixture.mts');
  requireReaper();
  const parent = child(t, ['--input-type=module', '--eval', `
    import { spawn } from 'node:child_process';
    const descendant = spawn(process.execPath, ['--eval',
      "setTimeout(() => console.log('descendant survived'), 1500)"],
      {stdio: ['ignore', 'inherit', 'inherit']});
    descendant.once('spawn', () => {
      console.log('parent exited');
      descendant.unref();
    });
  `]);
  assert.deepEqual(await parent.result(), {code: 0, stdout: 'parent exited\n', stderr: ''});
});

test('integration: peer teardown preserves the original scheduled failure after cleanup', async t => {
  const scope = cleanupStack();
  const cause = new Error('scheduled peer callback failed');
  let ran = false;
  try {
    const server = await peer(t, (_socket, _request, later) => {
      later(2000, () => { throw new Error('Canceled timer ran'); });
      later(10, () => {
        ran = true;
        throw cause;
      });
    }, {scope});
    const client = raw(t, server.port, 'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    await until(t, () => ran);
    await assert.rejects(scope.close(), error => error === cause);
    assert.equal(server.open(), 0);
    assert.equal(server.pendingTimers(), 0);
    await client.done;
  } finally {
    await scope.close().catch(error => { if (error !== cause) throw error; });
  }
});

test('integration: outbound separates framed EOF, invalid wire and deadline', async t => {
  const good = responseWire('{"value":"authorized"}');
  const body = '{"value":"authorized"}';
  const padding = ' '.repeat(8192 - (responseWire(body, 'X-Test:x\r\n').length - Buffer.byteLength(body)));
  const exact = responseWire(body, 'X-Test:' + padding + 'x\r\n');
  const over = responseWire(body, 'X-Test:' + padding + '\tx\r\n');
  assert.equal(exact.indexOf('\r\n\r\n') + 4, 8192);
  assert.equal(over.indexOf('\r\n\r\n') + 4, 8193);
  const cases = [
    {wire: good, want: 200},
    {wire: exact, want: 200},
    {wire: over, want: 502},
    {wire: Buffer.concat([good, good]), want: 502},
    {wire: responseWire(Buffer.from([255])), want: 502},
    {wire: responseWire('{}', 'Content-Type: application/json;charset=utf-8\r\n'), want: 502},
    {wire: responseWire('{}', '', '1.0'), want: 502},
    {wire: Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\n'), want: 502},
    {wire: responseWire('{"value":"authorized"}').subarray(0, -1), want: 504},
  ];
  for (const {wire, want} of cases) {
    const server = await peer(t, socket => { socket.write(wire); }, {expectCancellationReset: true});
    const call = outbound(new URL('/value', at(server.port)), {
      method: 'GET', end: deadline(), signal: t.signal, statuses: [200],
    });
    if (want === 200) assert.equal((await call).text, '{"value":"authorized"}');
    else await assert.rejects(call, error => error instanceof Fault && error.status === want);
    assert.equal(server.requests(), 1);
    await until(t, () => server.open() === 0);
  }
});

test('integration: partial response progress does not extend the outbound deadline', async t => {
  const complete = responseWire('{"value":"authorized"}');
  let sent = 0;
  const server = await peer(t, (socket, _request, later) => {
    const split = complete.length - 8;
    socket.write(complete.subarray(0, split));
    for (let offset = split; offset < complete.length; offset++) {
      later(100 * (offset - split + 1), () => {
        socket.write(complete.subarray(offset, offset + 1));
        sent++;
        if (offset === complete.length - 1) socket.end();
      });
    }
  }, {expectCancellationReset: true});
  await assert.rejects(outbound(new URL('/value', at(server.port)), {
    method: 'GET', end: deadline(), signal: t.signal, statuses: [200],
  }), error => error instanceof Fault && error.status === 504);
  assert.equal(server.requests(), 1);
  assert.ok(sent > 0 && sent < 8);
  await until(t, () => server.open() === 0);
});

const tokenCacheHeaders = 'Cache-Control: no-store\r\nPragma: no-cache\r\n';

function signedTokenEnvelope(client: Awaited<ReturnType<typeof setup>>, issuer: KeyObject) {
  const iat = nowSeconds();
  const access_token = signCompact(accessHeader, {
    iss: 'urn:lesson:107:issuer', aud: 'urn:lesson:107:resource', sub: 'demo-user', scope: 'read:value',
    iat, exp: iat + 30, jti, cnf: {jkt: thumbprint(client.jwk)},
  }, issuer);
  return {access_token, token_type: 'DPoP', expires_in: 30, scope: 'read:value'};
}

function tokenResponse(client: Awaited<ReturnType<typeof setup>>, issuer: KeyObject) {
  return responseWire(JSON.stringify(signedTokenEnvelope(client, issuer)), tokenCacheHeaders);
}

test('integration: CLI rejects malformed token envelopes before contacting resource', async t => {
  const client = await setup(t);
  const {issuer} = loadAuth(client.KEY_DIR);
  const envelope = signedTokenEnvelope(client, issuer);
  const valid = JSON.stringify(envelope);
  const cases = [
    {name: 'token_type', body: JSON.stringify({...envelope, token_type: 'Bearer'}), headers: tokenCacheHeaders},
    {name: 'expires_in', body: JSON.stringify({...envelope, expires_in: 29}), headers: tokenCacheHeaders},
    {name: 'scope', body: JSON.stringify({...envelope, scope: 'read:values'}), headers: tokenCacheHeaders},
    {name: 'extra field', body: JSON.stringify({...envelope, extra: true}), headers: tokenCacheHeaders},
    {name: 'duplicate decoded field', body: valid.slice(0, -1) + String.raw`,"sc\u006fpe":"read:value"}`,
      headers: tokenCacheHeaders},
    {name: 'Cache-Control', body: valid, headers: 'Cache-Control: public\r\nPragma: no-cache\r\n'},
    {name: 'Pragma', body: valid, headers: 'Cache-Control: no-store\r\n'},
  ];

  const resource = await peer(t, (socket, wire) => {
    const token = /^authorization: DPoP ([A-Za-z0-9_.-]+)\r$/im.exec(wire)?.[1];
    const proof = /^dpop: ([A-Za-z0-9_.-]+)\r$/im.exec(wire)?.[1];
    assert.equal(token, envelope.access_token);
    assert.ok(token && proof);
    const ath = createHash('sha256').update(token, 'ascii').digest('base64url');
    const claims = verifyProof(proof, {method: 'GET', url: at(resource.port) + '/value', ath}, nowSeconds());
    assert.ok(claims, 'The CLI proof must bind to the full compact access token sent to the resource');
    socket.end(responseWire('{"value":"authorized"}'));
  });
  const run = async (body: string, headers: string) => {
    const auth = await peer(t, socket => { socket.end(responseWire(body, headers)); });
    const cli = child(t, ['run.mts'], {KEY_DIR: client.KEY_DIR,
      AUTH_ORIGIN: at(auth.port), RESOURCE_ORIGIN: at(resource.port)});
    const result = await cli.result();
    assert.equal(auth.requests(), 1);
    await until(t, () => auth.open() === 0 && resource.open() === 0);
    return result;
  };
  for (const {name, body, headers} of cases) {
    assert.deepEqual(await run(body, headers), {code: 1, stdout: '', stderr: 'authorization_failed\n'}, name);
    assert.equal(resource.requests(), 0, name);
  }
  assert.deepEqual(await run(valid, tokenCacheHeaders), {code: 0, stdout: '{"value":"authorized"}\n', stderr: ''});
  assert.equal(resource.requests(), 1);
});

test('integration: CLI accepts timely final framed EOF when local close crosses the cutoff', async t => {
  const client = await setup(t);
  const {issuer} = loadAuth(client.KEY_DIR);
  const auth = await peer(t, socket => { socket.end(tokenResponse(client, issuer)); });
  const resource = await peer(t, socket => {
    socket.write(responseWire('{"value":"authorized"}'));
  }, {expectCancellationReset: true});
  const cli = child(t, ['--import', './test/hold-final-close.mts', 'run.mts'], {
    KEY_DIR: client.KEY_DIR, AUTH_ORIGIN: at(auth.port), RESOURCE_ORIGIN: at(resource.port),
  });
  assert.deepEqual(await cli.result(), {
    code: 0, stdout: '{"value":"authorized"}\n', stderr: 'final_socket_closed\n',
  });
  assert.equal(resource.requests(), 1);
});

test('integration: CLI shares one deadline across individually timely hops', async t => {
  const client = await setup(t);
  const {issuer} = loadAuth(client.KEY_DIR);
  const auth = await peer(t, (socket, _request, later) => {
    later(300, () => { socket.end(tokenResponse(client, issuer)); });
  });
  const resource = await peer(t, (socket, _request, later) => {
    later(300, () => { socket.end(responseWire('{"value":"authorized"}')); });
  }, {expectCancellationReset: true});
  const cli = child(t, ['run.mts'], {KEY_DIR: client.KEY_DIR,
    AUTH_ORIGIN: at(auth.port), RESOURCE_ORIGIN: at(resource.port)});
  assert.deepEqual(await cli.result(), {code: 1, stdout: '', stderr: 'authorization_failed\n'});
  assert.equal(auth.requests(), 1);
  assert.equal(resource.requests(), 1);
  await until(t, () => auth.open() === 0 && resource.open() === 0);
});

test('integration: CLI rejects a peer JSON response with a duplicate decoded member', async t => {
  const client = await setup(t);
  const {issuer} = loadAuth(client.KEY_DIR);
  const auth = await peer(t, socket => { socket.end(tokenResponse(client, issuer)); });
  const resource = await peer(t, socket => {
    socket.end(responseWire(String.raw`{"value":"authorized","v\u0061lue":"authorized"}`));
  });
  const cli = child(t, ['run.mts'], {KEY_DIR: client.KEY_DIR,
    AUTH_ORIGIN: at(auth.port), RESOURCE_ORIGIN: at(resource.port)});
  assert.deepEqual(await cli.result(), {code: 1, stdout: '', stderr: 'authorization_failed\n'});
  assert.equal(resource.requests(), 1);
  await until(t, () => auth.open() === 0 && resource.open() === 0);
});

test('unit: cleanup joins every resource after failure in reverse acquisition order', async () => {
  const scope = cleanupStack();
  const order: string[] = [];
  const cause = new Error('original fixture failure');
  scope.add(() => {order.push('directory');});
  scope.add(async () => {order.push('peer'); throw cause;});
  scope.add(() => {order.push('child');});
  await assert.rejects(scope.close(), error => error === cause);
  assert.deepEqual(order, ['child', 'peer', 'directory']);
});

test('unit: wire retains decoded bytes through chunked EOF with valid coding OWS', () => {
  const wire = new FramedWire();
  wire.push(Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\t\r\n\r\n2\r\n{}\r\n0\r\n\r\n'));
  wire.begin('chunked');
  assert.equal(wire.bodyComplete, true);
  assert.deepEqual(wire.responsePayload, Buffer.from('{}'));
});

test('integration: valid chunk coding OWS completes before TCP FIN', async t => {
  const upstream = await peer(t, socket => {
    socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\nTransfer-Encoding: chunked\t\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n');
  });
  const result = await profileOutbound(new URL(at(upstream.port) + '/value'), {
    method: 'GET', end: profileDeadline(), signal: new AbortController().signal, statuses: [200],
  });
  assert.equal(result.status, 200);
  assert.equal(result.text, '{}');
  await until(t, () => upstream.open() === 0);
});

test('unit: request observation adapts transfer-coding OWS across every header split', () => {
  const start = 'POST /issue HTTP/1.1\r\nX-Opaque: \xff\t\r\n';
  const end = '\r\n\r\n3\r\n{\t}\r\n0\r\n\r\nGET / HTTP/1.1\r\nTransfer-Encoding: chunked\t\r\n\r\n';
  const original = Buffer.from(start + 'tRaNsFeR-EnCoDiNg:\tchunked\t' + end, 'latin1');
  const expected = Buffer.from(start + 'tRaNsFeR-EnCoDiNg: chunked ' + end, 'latin1');

  for (let split = 0; split <= original.length; split++) {
    const wire = new FramedWire('request');
    const bytes = Buffer.from(original);
    wire.push(bytes.subarray(0, split));
    wire.push(bytes.subarray(split));
    assert.ok(wire.headValid);
    assert.deepEqual(bytes, expected, 'split at byte ' + split);
  }
});


test('integration: valid chunked ingress OWS survives split header and body', async t => {
  const service = child(t, ['--input-type=module', '-e', `
    import {launch, response} from './transport.mts';
    launch('ingress', {'/probe': {method: 'POST', form: true,
      handle({res, body}) {response(res, 200, {bytes: body.length});}}});
  `]);
  const port = await service.port('ingress');
  const client = raw(t, port, 'POST /probe HTTP/1.1\r\nHost: 127.0.0.1:' + port +
    '\r\nContent-Type: application/x-www-form-urlencoded\r\nTransfer-Encoding: chunked\t\r\n\r\n');
  await ownedWait(t, 20);
  client.socket.write('3\r\nx=1\r\n0\r\n\r\n');
  const reply = await client.done;
  assert.match(reply, /^HTTP\/1\.1 200 /);
  assert.match(reply, /\{"bytes":3\}/);
});


test('unit: expiry at final authorization rejects without claiming the proof JTI', () => {
  const issuer = keyPair();
  const client = keyPair();
  const jwk = client.publicKey.export({format: 'jwk'});
  const samples = [129, 130, 130, 130, 130, 130];
  const authorize = valueHandler(issuer.publicKey, () => {
    const second = samples.shift();
    assert.ok(second !== undefined);
    return second;
  });
  const access = (iat: number, exp: number) => signCompact(accessHeader, {
    iss: 'urn:lesson:107:issuer', aud: 'urn:lesson:107:resource', sub: 'demo-user',
    scope: 'read:value', iat, exp, jti, cnf: {jkt: thumbprint(jwk)},
  }, issuer.privateKey);
  const old = access(100, 130);
  const fresh = access(130, 160);
  const proof = (token: string) => signCompact({typ: 'dpop+jwt', alg: 'ES256', jwk}, {
    jti, htm: 'GET', htu: valueUrl, iat: 129,
    ath: createHash('sha256').update(token, 'ascii').digest('base64url'),
  }, client.privateKey);
  const use = (token: string) => authorize(new Map([
    ['authorization', 'DPoP ' + token], ['dpop', proof(token)],
  ]), valueUrl);
  assert.deepEqual(use(old), {status: 401, code: 'invalid_token'});
  assert.deepEqual(use(fresh), {status: 200, code: undefined});
  assert.deepEqual(use(fresh), {status: 401, code: 'invalid_dpop_proof'});
  assert.deepEqual(samples, []);
});

test('integration: repeated SIGTERM during final socket close joins before CLI exit', async t => {
  const client = await setup(t);
  const {issuer} = loadAuth(client.KEY_DIR);
  const auth = await peer(t, socket => { socket.end(tokenResponse(client, issuer)); });
  const resource = await peer(t, socket => {
    socket.write(responseWire('{"value":"authorized"}'));
  }, {expectCancellationReset: true});
  const cli = child(t, ['--import', './test/hold-final-close.mts', 'run.mts'], {
    KEY_DIR: client.KEY_DIR, AUTH_ORIGIN: at(auth.port), RESOURCE_ORIGIN: at(resource.port),
    TEST_HOLD_CLOSE_BARRIER: '1',
  });
  await cli.waitForOutput('final_socket_close_held');
  assert.ok(cli.signal());
  await cli.waitForOutput('first_sigterm_received');
  assert.ok(cli.signal());
  assert.deepEqual(await cli.result(), {code: 1,
    stdout: 'final_socket_close_held\nfirst_sigterm_received\n',
    stderr: 'final_socket_closed\nauthorization_failed\n'});
  assert.equal(resource.requests(), 1);
});
