import {upstreamError} from '../resource.mts';
import {Fault} from '../transport.mts';
import {Wire as FramedWire, outbound as profileOutbound, deadline as profileDeadline} from '../transport.mts';
import {origin as checkedPeerOrigin} from '../contract.mts';
import {cleanupStack, waitInScope} from './fixture.mts';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { ClientRequest } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { exact, json } from '../contract.mts';
import { liveClaimsAt, parseAccess, readJwks, signAccess, verifyAccess, verifySigned } from '../jose.mts';
import * as cli from '../run.mts';
import { installFirstRequestGate, framing, requestTarget, Wire } from '../transport.mts';
import { transition, type RotationState } from '../rotation.mts';
import { at, child, cleanup, firstFailure, ownedWait, peer, raw, request, until, type Later } from './fixture.mts';

test('unit: publish precedes sign and retirement waits for the maximum old expiry', () => {
  const initial: RotationState = { active: 'old', published: ['old'], maxOldExp: 42 };
  assert.throws(() => transition(initial, 'sign-new', 10));
  const published = transition(initial, 'publish-new', 10);
  assert.deepEqual(published.published, ['old', 'new']);
  const switched = transition(published, 'sign-new', 11);
  assert.equal(switched.active, 'new');
  assert.throws(() => transition(switched, 'retire-old', 41));
  for (const invalidClock of [NaN, Infinity, -1, 42.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => transition(switched, 'retire-old', invalidClock), /Invalid clock/);
  }
  const retired = transition(switched, 'retire-old', 42);
  assert.deepEqual(retired.published, ['new']);
  assert.deepEqual(transition(retired, 'publish-new', 43), retired);
  assert.deepEqual(transition(retired, 'retire-old', 41), retired);
});

test('unit: verifies the original bytes and rejects inputs outside the access-token profile', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const key = { ...publicKey.export({ format: 'jwk' }), kid: 'old', use: 'sig', alg: 'ES256' };
  const jwks = { keys: [key] };
  const claims = {
    iss: 'urn:lesson:106:issuer', aud: 'urn:lesson:106:resource', sub: 'demo-user',
    scope: 'read:value', iat: 20, exp: 42, jti: Buffer.alloc(16, 1).toString('base64url'),
  };
  const header = '{ "kid":"old", "typ":"at+jwt", "alg":"ES256" }';
  const payload = JSON.stringify(claims, null, 2);
  function compact(h: string, p: string) {
    const input = [h, p].map((s) => Buffer.from(s).toString('base64url')).join('.');
    return input + '.' + sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  }
  const literalIat = (value: string) => compact(header, payload.replace('"iat": 20', '"iat": ' + value));
  assert.equal(verifyAccess(literalIat('20.000000000000001'), jwks, 41), undefined);
  for (const value of ['20.0', '2e1', '200e-1']) {
    assert.deepEqual(verifyAccess(literalIat(value), jwks, 41), claims);
  }
  const token = compact(header, payload);
  assert.deepEqual(verifyAccess(token, jwks, 41), claims);
  assert.deepEqual(verifyAccess(signAccess(claims, privateKey, 'old'), jwks, 41), claims);
  assert.equal(verifyAccess(token, jwks, 42), undefined);
  for (const invalidClock of [NaN, Infinity, -1, 41.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(verifyAccess(token, jwks, invalidClock), undefined);
  }
  for (const invalid of [
    token + '=', token.slice(0, -86) + Buffer.alloc(64).toString('base64url'),
    compact(header.replace('old', 'new'), payload),
    compact(header.replace('ES256', 'none'), payload),
    compact(header.replace('ES256', 'HS256'), payload),
    compact(header.replace('at+jwt', 'JWT'), payload),
    compact(header, payload.replace('urn:lesson:106:resource', 'other')),
    compact(header, payload.replace('urn:lesson:106:issuer', 'other')),
    compact(header, payload.replace('read:value', 'read:values')),
    compact(header, payload.replace('{', '{"aud":"duplicate",')),
    compact(header.replace('{', '{"kid":"old",'), payload),
  ]) assert.equal(verifyAccess(invalid, jwks, 41), undefined);
  const zero = Buffer.alloc(32).toString('base64url');
  const offCurve = {...key, kid: 'new', x: zero, y: zero};
  for (const keys of [[key, key], [{...key, d: 'private'}], [offCurve], [key, offCurve]]) {
    assert.throws(() => readJwks({keys}));
  }

  let lookups = 0;
  const trusted = readJwks(jwks);
  const keys = new Map(trusted);
  const lookup = keys.get.bind(keys);
  keys.get = kid => {
    lookups++;
    return lookup(kid);
  };
  assert.equal(verifySigned(compact(header, '{"aud":0}'), keys, 41), undefined);
  assert.equal(lookups, 0, 'Invalid local claims must fail before key selection');
});

test('unit: access token parsing admits only rollout key IDs', () => {
  const now = 100;
  const tokenFor = (kid: string) => testToken('read:value', 30, now, kid).token;
  assert.equal(parseAccess(tokenFor('old'), now)?.kid, 'old');
  assert.equal(parseAccess(tokenFor('new'), now)?.kid, 'new');
  assert.equal(parseAccess(tokenFor('unexpected'), now), undefined);
});

test('unit: JWKS validation checks every own key', () => {
  const {token, jwks} = testToken('read:value', 2, 100);
  const [key] = jwks.keys;
  assert.ok(key);
  const {x, ...withoutX} = key;
  const invalidKeys = [
    Object.defineProperty({...key}, 'd', {value: 'private'}),
    Object.defineProperty({...withoutX, extra: true}, 'x', {value: x}),
    {...key, [Symbol('extra')]: true},
  ];
  for (const invalidKey of invalidKeys) {
    assert.throws(() => readJwks({keys: [invalidKey]}), /Invalid public key/);
    assert.equal(verifyAccess(token, {keys: [invalidKey]}, 100), undefined);
  }
});

test('unit: JWKS rejects properties outside the array schema', () => {
  const {jwks: {keys: [key]}} = testToken();
  assert.ok(key);
  const invalidArrays = [
    Object.assign([key], {d: 'unexpected'}),
    Object.defineProperty([key], 'extra', {value: true}),
    Object.assign([key], {[Symbol('extra')]: true}),
    Object.assign([key], {
      *[Symbol.iterator]() { yield key; yield {...key, kid: 'new'}; },
    }),
    new Array<unknown>(1),
  ];
  for (const keys of invalidArrays) {
    assert.throws(() => readJwks({keys}), /Invalid key set/);
  }
});

test('unit: absolute request targets use the local HTTP authority and preserve the literal path', () => {
  assert.deepEqual(requestTarget('http://localhost:8080/value', 8080),
    {path: '/value', query: undefined, valid: true});
  assert.deepEqual(requestTarget('http://LOCALHOST:8080/a/../value', 8080),
    {path: '/a/../value', query: undefined, valid: true});
  for (const target of [
    'https://localhost:8080/value', 'http://localhost:8081/value',
    'http://localhost.example:8080/value', 'http://user@localhost:8080/value',
  ]) assert.equal(requestTarget(target, 8080).valid, false, target);
});

function issued(value: unknown): string {
  assert.ok(exact(value, ['access_token', 'token_type', 'expires_in', 'scope']));
  assert.equal(value.token_type, 'Bearer');
  assert.equal(value.scope, 'read:value');
  assert.equal(typeof value.access_token, 'string');
  if (typeof value.access_token !== 'string') throw new Error('Expected token');
  return value.access_token;
}

function tokenKid(token: string): unknown {
  const [encoded] = token.split('.');
  assert.ok(encoded);
  const header = json(Buffer.from(encoded, 'base64url').toString('utf8'));
  assert.ok(exact(header, ['alg', 'typ', 'kid']));
  return header.kid;
}

function testToken(scope = 'read:value', lifetime = 30, iat = Math.floor(Date.now() / 1000), kid = 'old') {
  const {privateKey, publicKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  const key = {...publicKey.export({format: 'jwk'}), kid, use: 'sig', alg: 'ES256'};
  const token = signAccess({
    iss: 'urn:lesson:106:issuer', aud: 'urn:lesson:106:resource', sub: 'demo-user',
    scope, iat, exp: iat + lifetime, jti: Buffer.alloc(16, 2).toString('base64url'),
  }, privateKey, kid);
  return {token, jwks: {keys: [key]}};
}

test('unit: verified claims must still be live after a clock rollback', () => {
  const {token, jwks} = testToken('read:value', 30, 100);
  const claims = verifySigned(token, readJwks(jwks), 100);
  assert.ok(claims);
  for (const now of [99, 130, NaN, Infinity, -1, 100.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(liveClaimsAt(claims, now), false, String(now));
  }
  assert.equal(liveClaimsAt(claims, 100), true);
  assert.equal(liveClaimsAt(claims, 129), true);
});

test('unit: CLI rejects a declared lifetime that contradicts the JWT', () => {
  const {token} = testToken('read:value', 2, 100);
  const headers = new Map([['cache-control', 'no-store'], ['pragma', 'no-cache']]);
  const body = {access_token: token, token_type: 'Bearer', expires_in: 2, scope: 'read:value'};
  assert.equal(cli.readIssuedToken(JSON.stringify(body), headers, 100), token);
  assert.throws(() => cli.readIssuedToken(JSON.stringify({...body, expires_in: 30}), headers, 100),
    error => error instanceof Fault && error.status === 502);
});

test('unit: CLI accepts only key IDs issued by the lesson issuer', () => {
  const headers = new Map([['cache-control', 'no-store'], ['pragma', 'no-cache']]);
  for (const kid of ['', 'unexpected', 'old', 'new']) {
    const {token} = testToken('read:value', 30, 100, kid);
    const body = JSON.stringify({access_token: token, token_type: 'Bearer', expires_in: 30, scope: 'read:value'});
    if (kid === 'old' || kid === 'new') assert.equal(cli.readIssuedToken(body, headers, 100), token);
    else assert.throws(() => cli.readIssuedToken(body, headers, 100), error => error instanceof Fault && error.status === 502);
  }
});

test('unit: CLI validates the exact lifetime number from JSON bytes', () => {
  const {token} = testToken('read:value', 2, 100);
  const headers = new Map([['cache-control', 'no-store'], ['pragma', 'no-cache']]);
  const body = (value: string) =>
    `{"access_token":"${token}","token_type":"Bearer","expires_in":${value},"scope":"read:value"}`;
  for (const value of ['2.0', '20e-1']) {
    assert.equal(cli.readIssuedToken(body(value), headers, 100), token);
  }
  assert.throws(() => cli.readIssuedToken(body('2.0000000000000001'), headers, 100));
});

test('unit: peer teardown rethrows the first captured value even when it is undefined', () => {
  firstFailure().rethrow();
  for (const cause of [undefined, null, false, 0, new Error('callback failed')]) {
    const failure = firstFailure();
    failure.capture(cause);
    failure.capture(new Error('later socket error'));
    assert.throws(() => failure.rethrow(), (thrown: unknown) => thrown === cause);
  }
});

test('unit: Content-Length accepts leading zeros in decimal lengths', () => {
  assert.equal(framing(new Map([['content-length', '02']])), 2);
  assert.equal(framing(new Map([['content-length', '0000']])), 0);
});

test('unit: a leading blank makes a partial peer head immediately invalid', () => {
  const invalid = new Wire();
  invalid.push(Buffer.from('\r\nHTTP/1.1 200 OK\r\n'));
  const valid = new Wire();
  valid.push(Buffer.from('HTTP/1.1 200 OK\r\n'));
  assert.equal(invalid.headInvalid, true);
  assert.equal(valid.headInvalid, false);
  assert.equal(valid.headValid, false);
});

test('unit: peer framing fails as soon as the received header cannot become valid', () => {
  for (const fields of [
    'Transfer-Encoding: gzip\r\nX-Other: ok\r\n',
    'Transfer-Encoding: gzip',
    'Transfer-Encoding: chunk ',
    'Content-Length: 8193',
    'Content-Length: +',
    'Content-Length: 1\r\nContent-Length:',
    'Content-Length: 1\r\nTransfer-Encoding:',
    'Transfer-Encoding: chunked\r\nContent-Length:',
    'Trailer:',
    'Content-Encoding:',
    'Upgrade:',
    'Expect:',
    'Connection: close;invalid',
    'Connection: close\x01',
    'Connection: close\xff',
    'Connection: close other',
    'Connection: close,,',
    'Connection: close,\r',
    'Connection: upgrade,',
  ]) {
    const wire = new Wire();
    const head = Buffer.from('HTTP/1.1 200 OK\r\n' + fields, 'latin1');
    for (const byte of head) wire.push(Buffer.from([byte]));
    assert.equal(wire.headInvalid, true, fields);
  }
});

test('unit: viable peer framing prefixes stay pending across reads', () => {
  const wire = new Wire();
  wire.push(Buffer.from('HTTP/1.1 200 OK\r\nX-Extension: \xff\r\nTransfer-Encoding: Chu', 'latin1'));
  assert.equal(wire.headInvalid, false);
  assert.equal(wire.headValid, false);
  wire.push(Buffer.from('nked \t\r'));
  assert.equal(wire.headInvalid, false);
  assert.equal(wire.headValid, false);
  wire.push(Buffer.from('\n\r\n'));
  assert.equal(wire.headValid, true);
});

test('unit: a partial Connection list can end in a comma before its next option', () => {
  const wire = new Wire();
  wire.push(Buffer.from('HTTP/1.1 200 OK\r\nContent-Length:0\r\nConnection: close , \t'));
  assert.equal(wire.headInvalid, false);
  assert.equal(wire.headValid, false);
  wire.push(Buffer.from('keep-alive \t\r\n\r\n'));
  assert.equal(wire.headValid, true);
});

test('unit: peer header prefixes reserve room for every missing terminator byte', () => {
  const start = 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\nX-Extension: ';
  const end = '\r\n\r\n';
  const exact = new Wire();
  exact.push(Buffer.from(start.padEnd(8188, '\xff'), 'latin1'));
  for (const byte of end) {
    assert.equal(exact.oversized, false);
    assert.equal(exact.headValid, false);
    exact.push(Buffer.from(byte));
  }
  assert.equal(exact.oversized, false);
  assert.equal(exact.headValid, true);

  for (const matched of [0, 1, 2, 3]) {
    const impossible = new Wire();
    impossible.push(Buffer.from(start.padEnd(8189, '\xff') + end.slice(0, matched), 'latin1'));
    assert.equal(impossible.oversized, true, `matched ${matched}`);
    assert.equal(impossible.headValid, false);
  }
});

test('unit: peer header budget reserves space for required framing', () => {
  const status = 'HTTP/1.1 200 OK';
  const padding = status + '\r\nX-Padding: ';
  const reported = new Wire();
  reported.push(Buffer.from(padding.padEnd(8188, 'x')));
  assert.equal(reported.oversized, true);

  for (const [prefix, suffix] of [
    [status.padEnd(8170, 'x'), '\r\nContent-Length:0\r\n\r\n'],
    [padding.padEnd(8170, 'x'), '\r\nContent-Length:0\r\n\r\n'],
    [padding.padEnd(8170, 'x') + '\r', '\nContent-Length:0\r\n\r\n'],
    [padding.padEnd(8170, 'x') + '\r\n', 'Content-Length:0\r\n\r\n'],
    [padding.padEnd(8170, 'x') + '\r\nContent-L', 'ength:0\r\n\r\n'],
    [padding.padEnd(8161, 'x') + '\r\nTransfer-E', 'ncoding:chunked\r\n\r\n'],
  ] as const) {
    assert.equal(Buffer.byteLength(prefix + suffix), 8192, suffix);
    const exact = new Wire();
    exact.push(Buffer.from(prefix));
    for (const byte of suffix) {
      assert.equal(exact.oversized, false, suffix);
      assert.equal(exact.headInvalid, false, suffix);
      exact.push(Buffer.from(byte));
    }
    assert.equal(exact.headValid, true, suffix);

    const larger = new Wire();
    larger.push(Buffer.from(prefix.replace('xxxxx', 'xxxxxx')));
    assert.equal(larger.oversized, true, suffix);
  }
});

test('unit: a peer cannot add missing framing once the blank line starts', () => {
  const prefix = 'HTTP/1.1 200 OK\r\nX-Extension: ok\r\n\r';
  for (const suffix of ['', '\n']) {
    const wire = new Wire();
    wire.push(Buffer.from(prefix + suffix));
    assert.equal(wire.headInvalid, true);
  }
});

test('unit: peer header budget includes bytes needed to finish framing fields', () => {
  const start = 'HTTP/1.1 200 OK\r\nX-Padding: ';
  for (const [field, rest, exactPrefixSize] of [
    ['Transfer-Encoding: c', 'hunked', 8182],
    ['Transfer-Encoding:', 'chunked', 8181],
    ['Content-Length: \t', '0', 8187],
    ['Connection: close,', 'x', 8187],
    ['Connection: upgrade', 'x', 8187],
    ['X-Extension', ':', 8187],
    ['Transfer-Encoding', 'X:', 8186],
  ] as const) {
    const setsFrame = field.startsWith('Content-Length:') || field.startsWith('Transfer-Encoding:');
    const head = setsFrame ? start : 'HTTP/1.1 200 OK\r\nContent-Length:0\r\nX-Padding: ';
    const prefix = (size: number) => head.padEnd(size - field.length - 2, 'x') + '\r\n' + field;
    const impossible = new Wire();
    impossible.push(Buffer.from(prefix(exactPrefixSize + 1)));
    assert.equal(impossible.oversized, true, field);

    const exact = new Wire();
    exact.push(Buffer.from(prefix(exactPrefixSize)));
    for (const byte of rest + '\r\n\r\n') {
      assert.equal(exact.oversized, false, field);
      assert.equal(exact.headInvalid, false, field);
      exact.push(Buffer.from(byte));
    }
    assert.equal(exact.headValid, true, field);
  }

  const suffix = '\r\nTransfer-Encoding: c';
  const reported = new Wire();
  reported.push(Buffer.from(start.padEnd(8188 - suffix.length, 'x') + suffix));
  assert.equal(reported.oversized, true);
});

test('unit: a pending CR commits the framing field value', () => {
  for (const field of ['Transfer-Encoding: c', 'Content-Length: \t', 'Connection: close,', 'Connection: upgrade']) {
    const wire = new Wire();
    wire.push(Buffer.from('HTTP/1.1 200 OK\r\n' + field + '\r'));
    assert.equal(wire.headInvalid, true, field);
  }
});

test('unit: unfinished chunk size rejects a prefix beyond the remaining payload budget', () => {
  for (const [mode, data, prefix] of [
    ['response', '', '200'],
    ['request', '1\r\n{\r\n', '80'],
  ] as const) {
    const wire = new Wire(mode);
    wire.push(Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n' + data));
    wire.begin('chunked');
    let failure: number | undefined;
    wire.onInvalidBody = status => { failure = status; };
    wire.push(Buffer.from(prefix));
    assert.equal(wire.bodyInvalid, false);
    wire.push(Buffer.from(mode === 'response' ? '1' : '00'));
    assert.equal(failure, 413);
    assert.equal(wire.bodyOversized, true);
  }
});

test('unit: first request boundary excludes later bytes and requires valid chunk framing', () => {
  const fixed = new Wire('request');
  fixed.push(Buffer.from('POST /issue HTTP/1.1\r\nContent-Length: 2\r\n\r\n{'));
  fixed.begin(2);
  assert.equal(fixed.bodyComplete, false);
  fixed.push(Buffer.from('}G@T'));
  assert.equal(fixed.bodyComplete, true);

  for (const [ending, complete] of [['\nG@T', true], ['X', false]] as const) {
    const chunked = new Wire('request');
    chunked.push(Buffer.from('POST /issue HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r'));
    chunked.begin('chunked');
    assert.equal(chunked.bodyComplete, false);
    chunked.push(Buffer.from(ending));
    assert.equal(chunked.bodyComplete, complete);
  }
});

function temporaryRoot(t: TestContext, prefix: string) {
  let pending: Promise<string> | undefined;
  cleanup(t, async () => {
    const root = await pending?.then(path => path, () => undefined);
    if (root !== undefined) await rm(root, {recursive: true, force: true});
  });
  return pending = mkdtemp(join(tmpdir(), prefix));
}

async function joinRequests<T extends readonly unknown[]>(pending: T): Promise<{[K in keyof T]: Awaited<T[K]>}>;
async function joinRequests(pending: readonly unknown[]) {
  const settled = await Promise.allSettled(pending);
  return settled.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

function wire(body: string | Buffer, status = '200 OK', extra = '', version = '1.1'): Buffer {
  return Buffer.concat([
    Buffer.from(`HTTP/${version} ${status}\r\nContent-Type: application/json;charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n${extra}\r\n`),
    Buffer.from(body),
  ]);
}

test('integration: imports stay silent with invalid environment', async t => {
  const proc = child(t, ['--input-type=module', '-e',
    'await import("./issuer.mts"); await import("./resource.mts"); await import("./run.mts");'],
  {PORT: 'invalid', KEY_DIR: '/missing', ISSUER_ORIGIN: 'invalid', RESOURCE_ORIGIN: 'invalid', TOKEN_TTL_SECONDS: 'broken'});
  assert.deepEqual(await proc.result(), {code: 0, stdout: '', stderr: ''});
});

test('integration: key initialization stays loadable under restrictive umasks', async t => {
  const root = await temporaryRoot(t, 'lesson106-umask-');
  for (const mask of ['0o400', '0o777']) {
    const KEY_DIR = join(root, mask);
    const init = await child(t, ['--import', 'data:text/javascript,process.umask(' + mask + ')',
      'issuer.mts', '--init', KEY_DIR]).result();
    assert.deepEqual(init, {code: 0, stdout: '', stderr: ''});
    const loaded = await child(t, ['--input-type=module', '-e',
      'import {loadKeys} from "./keys.mts"; loadKeys(process.env.KEY_DIR);'], {KEY_DIR}).result();
    assert.deepEqual(loaded, {code: 0, stdout: '', stderr: ''});
  }
});

test('integration: independent issuer, verifier and CLI follow ordered rollover', async t => {
  const root = await temporaryRoot(t, 'lesson106-');
  const KEY_DIR = join(root, 'keys');
  assert.equal((await child(t, ['issuer.mts', '--init', KEY_DIR]).result()).code, 0);
  const issuer = await child(t, ['issuer.mts'], {KEY_DIR, DEMO_CONTROL: '1', TOKEN_TTL_SECONDS: '2'}).port('issuer');
  const literalIssue = await request(t, issuer, '/issue', {body: '{}'});
  assert.equal(literalIssue.status, 200);
  assert.ok(exact(literalIssue.value, ['access_token', 'token_type', 'expires_in', 'scope']));
  assert.equal(literalIssue.value.expires_in, 2);
  assert.equal(typeof literalIssue.value.access_token, 'string');
  assert.ok(typeof literalIssue.value.access_token === 'string');
  const literalClaims = parseAccess(literalIssue.value.access_token, Math.floor(Date.now() / 1000));
  assert.ok(literalClaims);
  assert.equal(literalClaims.claims.exp - literalClaims.claims.iat, 2);
  const ISSUER_ORIGIN = at(issuer);
  const resource = await child(t, ['resource.mts'], {ISSUER_ORIGIN}).port('resource');
  assert.deepEqual(await child(t, ['run.mts'], {ISSUER_ORIGIN, RESOURCE_ORIGIN: at(resource)}).result(),
    {code: 0, stdout: '{"value":"authorized"}\n', stderr: ''});

  const jwksKids = async () => {
    const {status, value} = await request(t, issuer, '/jwks');
    assert.equal(status, 200);
    return [...readJwks(value).keys()];
  };
  assert.deepEqual(await jwksKids(), ['old']);
  const rotate = (action: string) => request(t, issuer, '/rotation', {body: JSON.stringify({action})});
  assert.equal((await rotate('sign-new')).status, 409);
  assert.equal((await request(t, issuer, '/rotation', {body: '{"action":{"toString":null}}'})).status, 400);
  const oldResponse = await request(t, issuer, '/issue', {body: '{}'});
  assert.equal(oldResponse.headers.get('cache-control'), 'no-store');
  const old = issued(oldResponse.value);
  assert.equal(tokenKid(old), 'old');
  assert.deepEqual((await rotate('publish-new')).value, {active: 'old', published: ['old', 'new']});
  assert.deepEqual(await jwksKids(), ['old', 'new']);
  assert.deepEqual((await rotate('sign-new')).value, {active: 'new', published: ['old', 'new']});
  assert.equal((await rotate('retire-old')).status, 409);
  const next = issued((await request(t, issuer, '/issue', {body: '{}'})).value);
  assert.equal(tokenKid(next), 'new');
  const both = await joinRequests([old, next].map(token => request(t, resource, '/value', {token})));
  for (const result of both) assert.deepEqual(result.value, {value: 'authorized'});

  const cutoff = performance.now() + 3200;
  for (;;) {
    const result = await request(t, resource, '/value', {token: old});
    if (result.status === 401) break;
    assert.equal(result.status, 200);
    assert.ok(performance.now() < cutoff);
    await ownedWait(t, 25);
  }
  const fresh = issued((await request(t, issuer, '/issue', {body: '{}'})).value);
  assert.equal(tokenKid(fresh), 'new');
  assert.deepEqual((await rotate('retire-old')).value, {active: 'new', published: ['new']});
  assert.deepEqual(await jwksKids(), ['new']);
  assert.deepEqual((await request(t, issuer, '/status')).value, {active: 'new', published: ['new']});
  assert.deepEqual((await request(t, resource, '/value', {token: fresh})).value, {value: 'authorized'});
});

test('integration: resource rejects malformed compact tokens before fetching JWKS', async t => {
  const {token, jwks} = testToken();
  const upstream = await peer(t, socket => { socket.end(wire(JSON.stringify(jwks))); });
  const port = await child(t, ['resource.mts'], {ISSUER_ORIGIN: at(upstream.port)}).port('resource');
  const [header, payload, signature] = token.split('.');
  const duplicate = Buffer.from('{"alg":"ES256","typ":"at+jwt","kid":"old","k\\u0069d":"old"}').toString('base64url');
  for (const invalid of [
    'invalid', token + '.', duplicate + '.' + payload + '.' + signature,
    header + '.e30.' + signature,
    testToken('read:value', 30, undefined, 'unexpected').token,
  ]) {
    const result = await request(t, port, '/value', {token: invalid});
    assert.equal(result.status, 401);
    assert.deepEqual(result.value, {error: {code: 'invalid_token', message: 'invalid_token'}});
    assert.equal(result.headers.get('www-authenticate'), 'Bearer error="invalid_token"');
  }
  assert.equal(upstream.requests(), 0);
  const missing = testToken('read:value', 30, undefined, 'new').token;
  assert.equal((await request(t, port, '/value', {token: missing})).status, 401);
  assert.equal(upstream.requests(), 1);
  assert.equal((await request(t, port, '/value', {token})).status, 200);
  assert.equal(upstream.requests(), 2);
});

test('integration: request fixture preserves an empty query delimiter on the wire', async t => {
  const upstream = await peer(t, (socket, input) => {
    assert.match(input, /^GET \/value\? HTTP\/1\.1\r\n/);
    socket.end(wire('{}'));
  });
  assert.equal((await request(t, upstream.port, '/value?')).status, 200);
  assert.equal(upstream.requests(), 1);
});

test('integration: origin and absolute targets accept the same local localhost authority', async t => {
  const {token, jwks} = testToken();
  const upstream = await peer(t, socket => { socket.end(wire(JSON.stringify(jwks))); });
  const port = await child(t, ['resource.mts'], {ISSUER_ORIGIN: at(upstream.port)}).port('resource');
  const host = 'localhost:' + port;
  for (const target of ['/value', 'http://' + host + '/value']) {
    const response = await raw(t, port, 'GET ' + target + ' HTTP/1.1\r\nHost: ' + host +
      '\r\nAuthorization: Bearer ' + token + '\r\n\r\n').done;
    assert.match(response, /^HTTP\/1\.1 200 /);
    assert.equal(response.split('\r\n\r\n')[1], '{"value":"authorized"}');
  }
  assert.equal(upstream.requests(), 2);
});

test('integration: CLI rejects an unsupported issuer key ID before visiting the resource', async t => {
  const resource = await peer(t, socket => { socket.end(wire('{"value":"authorized"}')); });
  let accessToken = '';
  const issuer = await peer(t, socket => {
    const body = JSON.stringify({access_token: accessToken, token_type: 'Bearer', expires_in: 30, scope: 'read:value'});
    socket.end(wire(body, '200 OK', 'Cache-Control: no-store\r\nPragma: no-cache\r\n'));
  });
  for (const kid of ['', 'unexpected']) {
    accessToken = testToken('read:value', 30, Math.floor(Date.now() / 1000), kid).token;
    const result = await child(t, ['run.mts'], {ISSUER_ORIGIN: at(issuer.port), RESOURCE_ORIGIN: at(resource.port)}).result();
    assert.deepEqual(result, {code: 1, stdout: '', stderr: 'authorization_failed\n'});
    assert.equal(resource.requests(), 0);
  }
  assert.equal(issuer.requests(), 2);
});

test('integration: CLI does not forward canonical segments with invalid decoded JSON or claims', async t => {
  const {token} = testToken();
  const [header, payload, signature] = token.split('.');
  const resource = await peer(t, socket => { socket.end(wire('{"value":"authorized"}')); });
  let accessToken = '';
  const issuer = await peer(t, socket => {
    const body = JSON.stringify({access_token: accessToken, token_type: 'Bearer', expires_in: 30, scope: 'read:value'});
    socket.end(wire(body, '200 OK', 'Cache-Control: no-store\r\nPragma: no-cache\r\n'));
  });
  for (const invalid of ['ew.' + payload + '.' + signature, header + '.e30.' + signature]) {
    accessToken = invalid;
    const result = await child(t, ['run.mts'], {ISSUER_ORIGIN: at(issuer.port), RESOURCE_ORIGIN: at(resource.port)}).result();
    assert.deepEqual(result, {code: 1, stdout: '', stderr: 'authorization_failed\n'});
    assert.equal(resource.requests(), 0);
  }
  assert.equal(issuer.requests(), 2);
});

test('integration: CLI rejects a contradictory lifetime before contacting the resource', async t => {
  const {token} = testToken('read:value', 2);
  const resource = await peer(t, socket => { socket.end(wire('{"value":"authorized"}')); });
  const issuer = await peer(t, socket => {
    const body = JSON.stringify({access_token: token, token_type: 'Bearer', expires_in: 30, scope: 'read:value'});
    socket.end(wire(body, '200 OK', 'Cache-Control: no-store\r\nPragma: no-cache\r\n'));
  });
  assert.deepEqual(await child(t, ['run.mts'], {
    ISSUER_ORIGIN: at(issuer.port), RESOURCE_ORIGIN: at(resource.port),
  }).result(), {code: 1, stdout: '', stderr: 'authorization_failed\n'});
  assert.equal(issuer.requests(), 1);
  assert.equal(resource.requests(), 0);
});

test('integration: a later parser failure preserves the pending first response', async t => {
  const {token, jwks} = testToken();
  const upstream = await peer(t, (socket, _input, later) => {
    later(100, () => { socket.end(wire(JSON.stringify(jwks))); });
  });
  const port = await child(t, ['resource.mts'], {ISSUER_ORIGIN: at(upstream.port)}).port('resource');
  const first = 'GET /value HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nAuthorization: Bearer ' + token + '\r\n\r\n';
  const next = 'GET /value HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\n';
  const scenarios = [
    {tail: 'G@T /bad HTTP/1.1\r\n\r\n', halfClose: false},
    {tail: next + 'X-Large: ' + 'x'.repeat(8192) + '\r\n\r\n', halfClose: false},
    {tail: next, halfClose: true},
  ];
  for (const {tail, halfClose} of scenarios) {
    const response = await raw(t, port, first + tail, halfClose).done;
    assert.match(response, /^HTTP\/1\.1 200 /);
    assert.equal(response.split('\r\n\r\n')[1], '{"value":"authorized"}');
  }
  assert.equal(upstream.requests(), 3);
});

test('integration: verifies framed JWKS before authorizing and contains redirects', async t => {
  const {token, jwks} = testToken();
  const body = JSON.stringify(jwks);
  const expanded = body.replace(/"(?:[^"\\]|\\[\s\S])*"/g, encoded => {
    const value: unknown = JSON.parse(encoded);
    if (typeof value !== 'string') throw new Error('Expected JSON string token');
    return '"' + value.split('').map(char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '"';
  });
  assert.deepEqual(json(expanded), jwks);
  const destination = await peer(t, socket => { socket.end(wire(body)); });
  let reply = wire(body);
  const source = await peer(t, (socket, head) => {
    assert.match(head, /^GET \/jwks HTTP\/1\.1\r\n/);
    assert.doesNotMatch(head, /authorization:/i);
    socket.write(reply); // Keep the TCP send side open after framed EOF.
  });
  const port = await child(t, ['resource.mts'], {ISSUER_ORIGIN: at(source.port)}).port('resource');
  assert.equal((await request(t, port, '/value', {token})).status, 200);
  reply = Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\n' +
    'Content-Length: 00' + Buffer.byteLength(body) + '\r\n\r\n' + body);
  assert.equal((await request(t, port, '/value', {token})).status, 200);
  reply = wire(body, '302 Found', 'Location: ' + at(destination.port) + '/jwks\r\n');
  assert.equal((await request(t, port, '/value', {token})).status, 502);
  assert.equal(destination.requests(), 0);

  for (const bytes of [
    wire(body, '200 OK', 'cOnTeNt-TyPe: application/json\r\n'),
    wire(body, '200 OK', 'Transfer-Encoding: chunked\r\n'),
    wire('null'), wire('[]'), wire('{"keys":[],"k\\u0065ys":[]}'),
    wire(JSON.stringify({keys: [jwks.keys[0], jwks.keys[0]]})),
    wire(JSON.stringify({keys: [{...jwks.keys[0], d: 'private'}]})),
    wire(expanded.padEnd(8193)),
    wire(Buffer.concat([Buffer.from(body), Buffer.from([0xff])])),
    wire(body, '200 OK', '', '1.0'),
    wire(body, '421 Misdirected Request'),
    Buffer.concat([wire(body), wire(body)]),
  ]) {
    reply = bytes;
    assert.deepEqual((await request(t, port, '/value', {token})).value, {error: {code: 'upstream_failure', message: 'upstream_failure'}});
  }
  const other = testToken('read:values');
  reply = wire(JSON.stringify(other.jwks));
  const denied = await request(t, port, '/value', {token: other.token});
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('www-authenticate'), 'Bearer error="insufficient_scope", scope="read:value"');
});

test('integration: a partial JWKS response with a leading blank fails while the peer stays open', async t => {
  const {token} = testToken();
  const upstream = await peer(t, socket => { socket.write('\r\nHTTP/1.1 200 OK\r\n'); });
  const port = await child(t, ['resource.mts'], {ISSUER_ORIGIN: at(upstream.port)}).port('resource');
  const result = await request(t, port, '/value', {token});
  assert.equal(result.status, 502);
  assert.deepEqual(result.value, {error: {code: 'upstream_failure', message: 'upstream_failure'}});
  await until(t, () => upstream.open() === 0);
});

test('integration: invalid JWKS transfer coding fails before the peer finishes its headers', async t => {
  const {token} = testToken();
  const upstream = await peer(t, socket => {
    socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\nContent-Type: application/json;charset=utf-8\r\n');
  });
  const port = await child(t, ['resource.mts'], {ISSUER_ORIGIN: at(upstream.port)}).port('resource');
  const result = await request(t, port, '/value', {token});
  assert.equal(result.status, 502);
  assert.deepEqual(result.value, {error: {code: 'upstream_failure', message: 'upstream_failure'}});
  await until(t, () => upstream.open() === 0);
});

test('integration: impossible partial JWKS headers fail while the peer stays open', async t => {
  const {token, jwks} = testToken();
  const start = 'HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\nContent-Length: 2\r\n';
  let partial = start + 'Connection: close;invalid';
  let invalidPrefix = true;
  const upstream = await peer(t, (socket, _input, _later, allowReset) => {
    if (invalidPrefix) allowReset();
    socket.write(partial);
  });
  const port = await child(t, ['resource.mts'], {ISSUER_ORIGIN: at(upstream.port)}).port('resource');
  const codingStart = 'HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\nX-Padding: ';
  const codingSuffix = '\r\nTransfer-Encoding: c';
  const incompleteCoding = codingStart.padEnd(8188 - codingSuffix.length, 'x') + codingSuffix;
  const invalidPrefixes = [
    partial, (start + 'X-Padding: ').padEnd(8192, 'x'), incompleteCoding, codingStart.padEnd(8188, 'x'),
  ];
  for (const [index, prefix] of invalidPrefixes.entries()) {
    partial = prefix;
    const result = await request(t, port, '/value', {token});
    assert.equal(result.status, 502);
    assert.deepEqual(result.value, {error: {code: 'upstream_failure', message: 'upstream_failure'}});
    assert.equal(upstream.requests(), index + 1);
    await until(t, () => upstream.open() === 0);
  }
  const body = JSON.stringify(jwks);
  const framed = start.replace('Content-Length: 2', 'Content-Length: ' + Buffer.byteLength(body)) + 'X-Padding: ';
  invalidPrefix = false;
  partial = framed.padEnd(8188, 'x') + '\r\n\r\n' + body;
  const result = await request(t, port, '/value', {token});
  assert.equal(result.status, 200);
  assert.deepEqual(result.value, {value: 'authorized'});
  assert.equal(upstream.requests(), invalidPrefixes.length + 1);
  await until(t, () => upstream.open() === 0);
});

test('integration: resource denies a signed token after its clock steps behind iat', async t => {
  const {token, jwks} = testToken('read:value', 30, 100);
  const upstream = await peer(t, socket => { socket.write(wire(JSON.stringify(jwks))); });
  const preload = 'data:text/javascript,' + encodeURIComponent(
    'let reads = 0; Date.now = () => reads++ === 0 ? 100000 : 99000;',
  );
  const port = await child(t, ['--import', preload, 'resource.mts'],
    {ISSUER_ORIGIN: at(upstream.port)}).port('resource');
  const result = await request(t, port, '/value', {token});
  assert.equal(upstream.requests(), 1);
  assert.equal(result.status, 401);
  assert.deepEqual(result.value, {error: {code: 'invalid_token', message: 'invalid_token'}});
  assert.equal(result.headers.get('www-authenticate'), 'Bearer error="invalid_token"');
  await until(t, () => upstream.open() === 0);
});

test('integration: peer header limit and chunked EOF apply while TCP stays open', async t => {
  const {token, jwks} = testToken();
  const body = JSON.stringify(jwks);
  const head = 'HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\nTransfer-Encoding: chunked\r\nX-Padding: ';
  const suffix = 'z\r\n\r\n';
  const chunked = Array.from(body, char => '1\r\n' + char + '\r\n').join('') + '0\r\n\r\n';
  let reply = '';
  const upstream = await peer(t, socket => { socket.write(reply); });
  const port = await child(t, ['resource.mts'], {ISSUER_ORIGIN: at(upstream.port)}).port('resource');
  for (const [bytes, status] of [[8192, 200], [8193, 502]] as const) {
    reply = head + ' '.repeat(bytes - head.length - suffix.length) + suffix + chunked;
    assert.equal((await request(t, port, '/value', {token})).status, status);
  }
  // Announce a complete header but leave the invalid chunked body unfinished.
  // A peer error must win immediately rather than waiting for EOF or the deadline.
  for (const invalid of ['1;extension=x\r\n{\r\n', '2001']) {
    reply = head + suffix + invalid;
    const result = await request(t, port, '/value', {token});
    assert.equal(result.status, 502);
    assert.deepEqual(result.value, {error: {code: 'upstream_failure', message: 'upstream_failure'}});
  }
});

test('integration: header caps count serialized OWS and detached HEAD sends no payload', async t => {
  const {token, jwks} = testToken();
  const body = JSON.stringify(jwks);
  const upstream = await peer(t, socket => { socket.end(wire(body)); });
  const port = await child(t, ['resource.mts'], {ISSUER_ORIGIN: at(upstream.port)}).port('resource');
  const host = 'Host: 127.0.0.1:' + port + '\r\n';
  const auth = 'Authorization: Bearer ' + token + '\r\n';
  const prefix = 'GET /value HTTP/1.1\r\n' + host + auth + 'X-Extension: ';
  const suffix = '\r\n\r\n';
  for (const size of [8192, 8193]) {
    const padded = prefix + ' '.repeat(size - prefix.length - suffix.length - 1) + 'z' + suffix;
    const line = await raw(t, port, padded).done;
    assert.match(line, size === 8192 ? /^HTTP\/1\.1 200 / : /^HTTP\/1\.1 (400|431) /);
  }
  for (const extra of [
    'aUtHoRiZaTiOn: Bearer ' + token + '\r\n',
    'Expect: 100-continue\r\n',
    'Expect: unsupported\r\n',
    'Connection: close;invalid\r\n',
    'Content-Length: 0\r\nTransfer-Encoding: chunked\r\n',
  ]) {
    const answer = await raw(t, port, 'GET /value HTTP/1.1\r\n' + host + auth + extra + '\r\n').done;
    assert.match(answer, /^HTTP\/1\.1 400 /);
  }
  const opaque = Buffer.from('GET /value HTTP/1.1\r\n' + host + auth + 'X-Opaque: \xff\r\n\r\n', 'latin1');
  assert.match(await raw(t, port, opaque).done, /^HTTP\/1\.1 200 /);
  const first = 'GET ' + at(port) + '/value HTTP/1.1\r\n' + host + auth + '\r\n';
  for (const later of [
    'CONNECT 127.0.0.1:80 HTTP/1.1\r\n' + host + '\r\n',
    'GET /value HTTP/1.1\r\n' + host + 'Connection: Upgrade\r\nUpgrade: x\r\n\r\n',
  ]) {
    const result = await raw(t, port, first + later, true).done;
    assert.match(result, /^HTTP\/1\.1 200 /);
    assert.equal(result.split('\r\n\r\n')[1], '{"value":"authorized"}');
  }
  const head = await raw(t, port, 'HEAD /value HTTP/1.1\r\n' + host + 'Connection: Upgrade\r\nUpgrade: x\r\n\r\n').done;
  assert.match(head, /^HTTP\/1\.1 405 /);
  assert.match(head, /\r\nAllow: GET\r\n/i);
  assert.match(head, /\r\nContent-Length: [1-9][0-9]*\r\n/i);
  assert.equal(head.split('\r\n\r\n')[1], '');
});

test('integration: peer EOF deadline, bounded admission, cancellation, and shutdown', async t => {
  const {token, jwks} = testToken();
  const body = JSON.stringify(jwks);
  const firstByte = wire(body).subarray(0, -1);
  const upstream = await peer(t, (socket, _input, _later, allowReset) => {
    allowReset();
    socket.write(firstByte);
  });
  const service = child(t, ['resource.mts'], {ISSUER_ORIGIN: at(upstream.port)});
  const port = await service.port('resource');
  assert.equal((await request(t, port, '/value', {token})).status, 504);
  await until(t, () => upstream.open() === 0);
  const inbound = 'GET /value HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nAuthorization: Bearer ' + token + '\r\n\r\n';
  const invalid = testToken('read:value', 30, undefined, 'unexpected').token;
  const heldDeadline = performance.now() + 500;
  const beforeHeldDeadline = async (predicate: () => boolean) => {
    await until(t, predicate, heldDeadline - performance.now());
    assert.ok(performance.now() < heldDeadline, 'Held request deadline elapsed');
  };
  const held = Array.from({length: 8}, () => raw(t, port, inbound));
  await beforeHeldDeadline(() => upstream.requests() === 9 && upstream.open() === 8);
  assert.equal((await request(t, port, '/value', {token})).status, 503);
  assert.equal((await request(t, port, '/value', {token: invalid})).status, 401);
  assert.equal(upstream.requests(), 9);
  const first = held[0];
  assert.ok(first);
  first.socket.resetAndDestroy();
  await first.done;
  await beforeHeldDeadline(() => upstream.open() === 7);
  const replacement = raw(t, port, inbound);
  await beforeHeldDeadline(() => upstream.requests() === 10 && upstream.open() === 8);
  await service.stop();
  const shutdownReplies = await joinRequests([...held.slice(1), replacement].map(client => client.done));
  assert.deepEqual(shutdownReplies, Array<string>(8).fill(''), 'Shutdown must close held callers without an HTTP response');
  await beforeHeldDeadline(() => upstream.open() === 0);
});

test('integration: request body caps count decoded chunks and leave pipelined bytes outside the body', async t => {
  const root = await temporaryRoot(t, 'lesson106-wire-');
  const KEY_DIR = join(root, 'keys');
  assert.equal((await child(t, ['issuer.mts', '--init', KEY_DIR]).result()).code, 0);
  const port = await child(t, ['issuer.mts'], {KEY_DIR, DEMO_CONTROL: '1'}).port('issuer');
  const head = 'POST /issue HTTP/1.1\r\nHost: 127.0.0.1:' + port +
    '\r\nTransfer-Encoding: chunked\r\nContent-Type: application/json\r\n\r\n';
  const paddedLength = 'POST /issue HTTP/1.1\r\nHost: 127.0.0.1:' + port +
    '\r\nContent-Length: 02\r\nContent-Type: application/json\r\n\r\n{}';
  assert.match(await raw(t, port, paddedLength).done, /^HTTP\/1\.1 200 /);
  assert.match(await raw(t, port, head + '2001').done, /^HTTP\/1\.1 413 /);
  for (const size of [8192, 8193]) {
    const body = '{}'.padEnd(size);
    assert.deepEqual(json(body), {});
    const chunks = body.replace(/[\s\S]/g, '$&\r\n').split('\r\n').slice(0, -1)
      .map(char => '1\r\n' + char + '\r\n').join('');
    const result = await raw(t, port, head + chunks + '0\r\n\r\n').done;
    assert.match(result, size === 8192 ? /^HTTP\/1\.1 200 / : /^HTTP\/1\.1 413 /);
  }
  const pipelined = 'CONNECT 127.0.0.1:80 HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\n\r\n';
  assert.match(await raw(t, port, head + '2\r\n{}\r\n0\r\n\r\n' + pipelined, true).done, /^HTTP\/1\.1 200 /);
  assert.match(await raw(t, port, head + '1\r\n{\r\n').done, /^HTTP\/1\.1 408 /);
  const malformed = await raw(t, port, head + 'X\r\n').done;
  const [errorHead, errorBody] = malformed.split('\r\n\r\n');
  assert.match(errorHead ?? '', /^HTTP\/1\.1 400 /);
  assert.match(errorHead ?? '', /\r\nContent-Type: application\/json;charset=utf-8(?:\r\n|$)/i);
  assert.match(errorHead ?? '', /\r\nCache-Control: no-store(?:\r\n|$)/i);
  assert.match(errorHead ?? '', /\r\nPragma: no-cache(?:\r\n|$)/i);
  assert.deepEqual(json(errorBody ?? ''), {error: {code: 'invalid_request', message: 'invalid_request'}});
  for (const invalid of ['2;extension=x\r\n{}\r\n0\r\n\r\n', '2\r\n{}\r\n0\r\nX-Trailer: x\r\n\r\n']) {
    assert.match(await raw(t, port, head + invalid).done, /^HTTP\/1\.1 400 /);
  }
  const paced = raw(t, port, head + '1\r\n{\r\n');
  let writes = 0;
  async function sendChunks() {
    while (writes < 8) {
      await ownedWait(t, 90);
      if (paced.socket.destroyed) break;
      writes++;
      paced.socket.write(writes === 8 ? '1\r\n}\r\n0\r\n\r\n' : '1\r\n \r\n');
    }
  }
  const [answer] = await joinRequests([paced.done, sendChunks()] as const);
  assert.match(answer, /^HTTP\/1\.1 408 /);
  assert.ok(writes >= 3, 'Body made progress before its original deadline');
});

test('integration: issuer accepts split chunked transfer coding with trailing HTAB', async t => {
  const root = await temporaryRoot(t, 'lesson106-split-');
  const KEY_DIR = join(root, 'keys');
  assert.equal((await child(t, ['issuer.mts', '--init', KEY_DIR]).result()).code, 0);
  const port = await child(t, ['issuer.mts'], {KEY_DIR, DEMO_CONTROL: '1'}).port('issuer');
  const client = raw(t, port, 'POST /issue HTTP/1.1\r\nHost: 127.0.0.1:' + port +
    '\r\nContent-Type: application/json\r\nTransfer-Encoding: chu');
  await once(client.socket, 'connect', {signal: t.signal});
  await ownedWait(t, 15);
  client.socket.write('nked\t\r\n\r\n1\r\n{\r\n');
  await ownedWait(t, 15);
  client.socket.end('1\r\n}\r\n0\r\n\r\n');

  const reply = await client.done;
  assert.match(reply, /^HTTP\/1\.1 200 /);
  issued(json(reply.split('\r\n\r\n')[1] ?? ''));
});

test('integration: CLI hops share one 500 ms budget through framed body EOF', async t => {
  const {token} = testToken();
  const headers = 'Cache-Control: no-store\r\nPragma: no-cache\r\n';
  const tokenBody = JSON.stringify({access_token: token, token_type: 'Bearer', expires_in: 30, scope: 'read:value'});
  function slow(socket: import('node:net').Socket, bytes: Buffer, later: Later) {
    later(340, () => { socket.end(bytes.subarray(-1)); });
    socket.write(bytes.subarray(0, -1));
  }
  const issuer = await peer(t, (socket, input, later) => {
    assert.match(input, /^POST \/issue HTTP\/1\.1\r\n/);
    slow(socket, wire(tokenBody, '200 OK', headers), later);
  });
  const resource = await peer(t, (socket, input, later, allowReset) => {
    assert.match(input, /^GET \/value HTTP\/1\.1\r\n/);
    assert.ok(input.includes('Authorization: Bearer ' + token + '\r\n'));
    allowReset();
    slow(socket, wire('{"value":"authorized"}'), later);
  });
  const result = await child(t, ['run.mts'], {ISSUER_ORIGIN: at(issuer.port), RESOURCE_ORIGIN: at(resource.port)}).result();
  assert.equal(issuer.requests(), 1);
  assert.equal(resource.requests(), 1);
  assert.deepEqual(result, {code: 1, stdout: '', stderr: 'authorization_failed\n'});
});

// Removing the gate would allow a second native response allocation before the
// application sees the later request. Exercise that boundary without sockets.
test('unit: first-message gate delegates only once and suppresses later detachment', () => {
  let allocations = 0;
  const parser = {onIncoming() { allocations++; return 0; }};
  assert.equal(installFirstRequestGate({parser}), true);
  assert.equal(parser.onIncoming(), 0);
  const later = {upgrade: true};
  assert.equal(Reflect.apply(parser.onIncoming, parser, [later, true]), 1);
  assert.equal(later.upgrade, false);
  assert.equal(allocations, 1);
  for (const invalid of [{}, {parser: null}, {parser: {onIncoming: 0}}]) {
    assert.equal(installFirstRequestGate(invalid), false);
  }
});

test('integration: first response stays usable and a second message never dispatches', async t => {
  const service = child(t, ['--input-type=module', '-e', `
    import {launch, response} from './transport.mts';
    let count = 0;
    const server = launch('gate', {'/value': {method: 'GET', async handle({res}) {
      await new Promise(resolve => setTimeout(resolve, 30));
      response(res, 200, {value: 42});
    }}});
    server.on('request', () => count++);
    process.once('SIGTERM', () => console.log('DISPATCHES ' + count));
  `]);
  const port = await service.port('gate');
  const reply = await raw(t, port, 'GET /value HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\n\r\n' +
    'GET /value HTTP/1.0\r\n\r\n').done;
  assert.match(reply, /^HTTP\/1\.1 200 /);
  assert.match(reply, /\{"value":42\}/);
  await service.stop();
  assert.match((await service.result()).stdout, /DISPATCHES 1\n/);
});

test('unit: wire retains decoded bytes through chunked EOF with valid coding OWS', () => {
  const wire = new FramedWire();
  wire.push(Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\t\r\n\r\n2\r\n{}\r\n0\r\n\r\n'));
  wire.begin('chunked');
  assert.equal(wire.bodyComplete, true);
  assert.deepEqual(wire.responsePayload, Buffer.from('{}'));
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

test('unit: fixture cleanup aborts and joins a pending wait while the caller stays active', async () => {
  const scope = cleanupStack();
  const caller = new AbortController();
  let settled = false;
  scope.add(() => assert.equal(settled, true, 'Cleanup advanced before the timer settled'));
  const timer = waitInScope(scope, caller.signal, 100);
  const rejected = assert.rejects(timer.catch(error => {
    settled = true;
    throw error;
  }), {name: 'AbortError'});
  await Promise.all([scope.close(), rejected]);
  assert.equal(caller.signal.aborted, false);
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

test('integration: valid chunk coding OWS completes before TCP FIN', async t => {
  const upstream = await peer(t, socket => {
    socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\nTransfer-Encoding: chunked\t\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n');
  });
  const target = new URL(at(upstream.port) + '/value');
  const events = channel('http.client.request.start');
  let requestClosed = false;
  let socketClosed = false;
  function observe(event: unknown) {
    if (!event || typeof event !== 'object' || !('request' in event) ||
        !(event.request instanceof ClientRequest)) return;
    const req = event.request;
    if (req.path !== target.pathname || req.getHeader('host') !== target.host) return;
    req.once('close', () => { requestClosed = true; });
    const watchSocket = (socket: import('node:net').Socket) => {
      socket.once('close', () => { socketClosed = true; });
    };
    if (req.socket) watchSocket(req.socket);
    else req.once('socket', watchSocket);
  }
  cleanup(t, () => { events.unsubscribe(observe); });
  events.subscribe(observe);
  const controller = new AbortController();
  let pending: ReturnType<typeof profileOutbound> | undefined;
  cleanup(t, async () => {
    controller.abort();
    await pending?.then(() => {}, () => {});
  });
  pending = profileOutbound(target, {
    method: 'GET', end: profileDeadline(), signal: AbortSignal.any([t.signal, controller.signal]), statuses: [200],
  });
  const result = await pending;
  assert.equal(requestClosed, true, 'Outbound settled before the local ClientRequest close event');
  assert.equal(socketClosed, true, 'Outbound settled before the local socket close event');
  assert.equal(result.status, 200);
  assert.equal(result.text, '{}');
  await until(t, () => upstream.open() === 0);
});

test('unit: peer origin rejects a configured port zero', () => {
  for (const url of ['http://127.0.0.1:0', 'https://127.0.0.1:0']) assert.throws(() => checkedPeerOrigin(url));
});


test('integration: bodyless routes cap decoded chunked payload before rejecting it', async t => {
  const server = child(t, ['--input-type=module', '--eval', `
    import {launch, response} from './transport.mts';
    launch('probe', {'/value': {method: 'GET', handle: ({res}) => response(res, 200, {unexpected: true})}});
  `]);
  const port = await server.port('probe');
  const head = 'GET /value HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\n';
  assert.match(await raw(t, port, head + 'Content-Length: 8193\r\n\r\n').done, /^HTTP\/1\.1 413 /);
  for (const [size, status] of [[0, 200], [8192, 400], [8193, 413]] as const) {
    const body = '1\r\nx\r\n'.repeat(size) + '0\r\n\r\n';
    const reply = await raw(t, port, head + 'Transfer-Encoding: chunked\r\n\r\n' + body).done;
    assert.match(reply, new RegExp('^HTTP/1\\.1 ' + status + ' '), 'Decoded payload bytes: ' + size);
  }
});


test('integration: resource starts its JWKS budget after receiving an empty chunked body', {timeout: 15000}, async t => {
  const {token, jwks} = testToken();
  const upstream = await peer(t, (socket, _input, later) => {
    later(175, () => { socket.end(wire(JSON.stringify(jwks))); });
  });
  const preload = `
    import {IncomingMessage} from 'node:http';
    const original = IncomingMessage.prototype.on;
    IncomingMessage.prototype.on = function(event, listener) {
      const result = Reflect.apply(original, this, [event, listener]);
      if (event === 'data' && this.url === '/value' && listener.name === 'data') console.log('BODY_PENDING');
      return result;
    };
  `;
  const service = child(t, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), 'resource.mts'],
    {ISSUER_ORIGIN: at(upstream.port)});
  const port = await service.port('resource');
  const sent = raw(t, port, 'GET /value HTTP/1.1\r\nHost: 127.0.0.1:' + port +
    '\r\nAuthorization: Bearer ' + token + '\r\nTransfer-Encoding: chunked\r\n\r\n');
  await service.waitForOutput('BODY_PENDING');
  await ownedWait(t, 375);
  sent.socket.write('0\r\n\r\n');
  assert.match(await sent.done, /^HTTP\/1\.1 200 /);
  assert.equal(upstream.requests(), 1);
});


test('unit: resource preserves a peer failure classified before teardown crosses cutoff', () => {
  assert.deepEqual(upstreamError(new Fault(502), -1), {status: 502, code: 'upstream_failure'});
  assert.deepEqual(upstreamError(new Fault(504), Infinity), {status: 504, code: 'timeout'});
  assert.deepEqual(upstreamError(new Error('local validation'), -1), {status: 504, code: 'timeout'});
});


for (const terminate of [false, true]) {
  test('integration: CLI ' + (terminate ? 'handles SIGTERM during final socket close' :
    'publishes timely final framed EOF after local close crosses cutoff'), {timeout: 15000}, async t => {
    const {token} = testToken();
    const issuer = await peer(t, socket => {
      socket.end(wire(JSON.stringify({access_token: token, token_type: 'Bearer', expires_in: 30, scope: 'read:value'}),
        '200 OK', 'Cache-Control: no-store\r\nPragma: no-cache\r\n'));
    });
    const resource = await peer(t, socket => { socket.write(wire('{"value":"authorized"}')); });
    const cli = child(t, ['--import', './test/hold-final-close.mts', 'run.mts'], {
      ISSUER_ORIGIN: at(issuer.port), RESOURCE_ORIGIN: at(resource.port),
      HOLD_FINAL_CLOSE_FOR_SIGTERM: terminate ? '1' : '0',
    });
    if (terminate) {
      await until(t, () => cli.stderr().includes('final_socket_close_held\n'));
      assert.ok(cli.signal(), 'Expected SIGTERM to reach the CLI holding the socket close');
      await until(t, () => cli.stderr().includes('first_sigterm_received\n'));
      assert.ok(cli.signal(), 'Expected a second SIGTERM while final socket close is pending');
      assert.deepEqual(await cli.result(), {
        code: 1, stdout: '', stderr: 'final_socket_close_held\nfirst_sigterm_received\nfinal_socket_closed\nauthorization_failed\n',
      });
    } else {
      assert.deepEqual(await cli.result(), {code: 0, stdout: '{"value":"authorized"}\n', stderr: 'final_socket_closed\n'});
    }
    assert.equal(resource.requests(), 1);
  });
}


test('integration: CLI starts its shared RPC budget after synchronous configuration work', {timeout: 15000}, async t => {
  const {token} = testToken();
  const issuer = await peer(t, (socket, _input, later) => {
    later(150, () => { socket.end(wire(JSON.stringify({access_token: token, token_type: 'Bearer', expires_in: 30, scope: 'read:value'}),
      '200 OK', 'Cache-Control: no-store\r\nPragma: no-cache\r\n')); });
  });
  const resource = await peer(t, (socket, _input, later) => {
    later(150, () => { socket.end(wire('{"value":"authorized"}')); });
  });
  const preload = `const env = process.env; let paused = false;
    process.env = new Proxy(env, {get(target, key) {
      if (key === 'ISSUER_ORIGIN' && !paused) {
        paused = true; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      }
      return Reflect.get(target, key);
    }});`;
  const cli = child(t, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), 'run.mts'],
    {ISSUER_ORIGIN: at(issuer.port), RESOURCE_ORIGIN: at(resource.port)});
  assert.deepEqual(await cli.result(), {code: 0, stdout: '{"value":"authorized"}\n', stderr: ''});
  assert.equal(issuer.requests(), 1);
  assert.equal(resource.requests(), 1);
});


for (const valid of [true, false]) {
  test('integration: resource classifies timely JWKS before delayed local close ' + (valid ? 'valid' : 'malformed'), {timeout: 15000}, async t => {
    const {token, jwks} = testToken();
    const upstream = await peer(t, socket => {
      socket.write(wire(valid ? JSON.stringify(jwks) : '{malformed'));
    });
    const service = child(t, ['--import', './test/hold-jwks-close.mts', 'resource.mts'], {ISSUER_ORIGIN: at(upstream.port)});
    const port = await service.port('resource');
    const result = await request(t, port, '/value', {token});
    assert.equal(result.status, valid ? 200 : 502);
    assert.equal(upstream.requests(), 1);
  });
}

test('unit: CLI peer contract errors retain upstream 502', () => {
  const headers = new Map([['cache-control', 'no-store'], ['pragma', 'no-cache']]);
  for (const text of ['{', '{}', '{"scope":"a","sc\\u006fpe":"b"}']) {
    assert.throws(() => cli.readIssuedToken(text, headers, 100), error => error instanceof Fault && error.status === 502);
  }
});
