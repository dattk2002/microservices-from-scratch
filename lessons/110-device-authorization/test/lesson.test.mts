import {origin as checkedPeerOrigin} from '../contract.mts';
import {channel as observeChannel} from 'node:diagnostics_channel';
import {ClientRequest as ObservedClientRequest} from 'node:http';
import {Fault as ObservedFault, outbound as profileOutbound, deadline as profileDeadline} from '../transport.mts';
import {Wire as FramedWire} from '../transport.mts';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseAccess, verifyParsed } from '../jose.mts';
import { test } from 'node:test';
import { decide, poll, type Grant } from '../grant.mts';
import { initialInterval, nextInterval } from '../scheduler.mts';

const pending: Grant = { state: 'pending', expiresAt: 30000, interval: 1000, nextPoll: 1000 };
test('unit: polling updates from the actual attempt, even after approval', () => {
  assert.deepEqual(poll(pending, 999), { outcome: 'slow_down', interval: 6000, nextPoll: 6999 });
  assert.deepEqual(poll(pending, 1000), { outcome: 'authorization_pending', interval: 1000, nextPoll: 2000 });
  assert.deepEqual(poll({ ...pending, state: 'approved' }, 999), { outcome: 'slow_down', interval: 6000, nextPoll: 6999 });
  assert.deepEqual(poll({ ...pending, state: 'approved' }, 1000), { outcome: 'mint' });
});
test('unit: decision and poll apply terminal state and expiry in order', () => {
  assert.equal(decide(undefined, 'approve', 0), 'invalid_user_code');
  assert.equal(decide(pending, 'approve', 0), 'recorded');
  assert.equal(decide({ ...pending, state: 'approved' }, 'approve', 0), 'recorded');
  assert.equal(decide({ ...pending, state: 'denied' }, 'deny', 0), 'recorded');
  assert.equal(decide({ ...pending, state: 'approved' }, 'deny', 0), 'invalid_decision');
  assert.equal(decide({ ...pending, state: 'approved' }, 'approve', 30000), 'invalid_decision');
  assert.equal(decide({ ...pending, state: 'consumed' }, 'approve', 0), 'invalid_decision');
  assert.deepEqual(poll(undefined, 30000), { outcome: 'invalid_grant' });
  assert.deepEqual(poll({ ...pending, state: 'consumed' }, 30000), { outcome: 'invalid_grant' });
  assert.deepEqual(poll({ ...pending, state: 'denied' }, 30000), { outcome: 'expired_token' });
  assert.deepEqual(poll({ ...pending, state: 'denied' }, 999), { outcome: 'access_denied' });
});
test('unit: client defaults to five seconds, then retains, adds, or doubles', () => {
  assert.equal(initialInterval(), 5000);
  assert.equal(initialInterval(1), 1000);
  assert.equal(nextInterval(1000, 'slow_down'), 6000);
  assert.equal(nextInterval(6000, 'pending'), 6000);
  assert.equal(nextInterval(6000, 'timeout'), 12000);
});

import { openStore } from '../store.mts';
import { schedule, type Clock } from '../scheduler.mts';

test('unit: expired grants free live capacity while terminal history still uses total capacity', async () => {
  const {DatabaseSync} = await import('node:sqlite');
  using db = new DatabaseSync(':memory:');
  let now = 0;
  let sequence = 0;
  const codes = () => { sequence++; return {deviceCode: 'device' + sequence, userCode: 'user' + sequence}; };
  const store = openStore(db, 'key', () => now);
  for (let i = 0; i < 8; i++) assert.equal(store.issue(codes), 'issued');
  assert.equal(store.issue(codes), 'temporarily_unavailable');
  now = 30000;
  for (let i = 0; i < 8; i++) assert.equal(store.issue(codes), 'issued');
  assert.equal(store.redeem('device1', () => assert.fail('expired grant minted')).outcome, 'expired_token');
  now = 60000;
  assert.equal(store.issue(codes), 'temporarily_unavailable');
});

test('unit: reopened store retains approval and exact next poll, and rollback preserves the grant', async () => {
  const {DatabaseSync} = await import('node:sqlite');
  using db = new DatabaseSync(':memory:');
  let now = 0;
  const clock = () => now;
  const first = openStore(db, 'key', clock);
  assert.equal(first.issue(() => ({deviceCode: 'device', userCode: 'user'})), 'issued');
  now = 999;
  assert.equal(first.redeem('device', () => assert.fail()).outcome, 'slow_down');
  assert.equal(first.decision('user', 'approve'), 'recorded');
  assert.throws(() => openStore(db, 'other-key', clock));
  const reopened = openStore(db, 'key', clock);
  now = 6999;
  db.exec(`
    CREATE TABLE parent(id INTEGER PRIMARY KEY);
    CREATE TABLE deferred(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_commit AFTER UPDATE OF state ON grants WHEN NEW.state = 'consumed'
    BEGIN INSERT INTO deferred VALUES (1); END;
  `);
  assert.throws(() => reopened.redeem('device', () => ({token: 'token', iat: 6, exp: 36})));
  db.exec('DROP TRIGGER fail_commit');
  assert.deepEqual(reopened.redeem('device', () => ({token: 'token', iat: 6, exp: 36})), {outcome: 'mint', token: 'token'});
  assert.equal(reopened.redeem('device', () => assert.fail()).outcome, 'invalid_grant');
});

test('unit: scheduler waits across pending, slowdown and timeout, then stops on a terminal error', async () => {
  let now = 0;
  const polls: number[] = [];
  const clock: Clock = {now: () => now, wait: async ms => { now += ms; }};
  const signal = new AbortController().signal;
  await assert.rejects(schedule(1000, 90000, signal, async () => {
    polls.push(now);
    if (polls.length === 1) return {retry: 'pending'};
    if (polls.length === 2) return {retry: 'slow_down'};
    if (polls.length === 3) return {retry: 'timeout'};
    throw new Error('terminal');
  }, clock), /terminal/);
  assert.deepEqual(polls, [1000, 2000, 8000, 20000]);
});

test('unit: an aborted wait and a late successful poll cannot authorize', async () => {
  let now = 0;
  const cancel = new AbortController();
  const clock: Clock = {now: () => now, wait: async ms => { now += ms; cancel.abort(); }};
  await assert.rejects(schedule(5000, 12000, cancel.signal, async () => assert.fail(), clock), {name: 'AbortError'});
  now = 0;
  await assert.rejects(schedule(1000, 12000, new AbortController().signal, async () => {
    now = 12000;
    return {value: 'token'};
  }, clock), /deadline/);
});

import type { TestContext } from 'node:test';
import { canonical, exact, form, json, userCode } from '../contract.mts';
import { Wire, requestTarget } from '../transport.mts';
import { at, child, cleanup, cleanupStack, joinRequests, ownRejection, peer, raw, replyJson, request, until, workspace } from './fixture.mts';

test('unit: teardown joins every release in reverse order and reports the first failure', async () => {
  const cleanups = cleanupStack();
  const released: string[] = [];
  const first = new Error('peer callback failed');
  cleanups.add(() => { released.push('workspace'); });
  cleanups.add(() => { released.push('child'); throw new Error('child failed'); });
  cleanups.add(async () => {
    await Promise.resolve();
    released.push('peer');
    throw first;
  });

  await assert.rejects(cleanups.run(), error => error === first);
  assert.deepEqual(released, ['peer', 'child', 'workspace']);
});

const FORM = 'application/x-www-form-urlencoded';
const grantType = 'urn:ietf:params:oauth:grant-type:device_code';
const jwtHeader = {alg: 'ES256', typ: 'at+jwt', kid: 'issuer'};
const identity = {iss: 'urn:lesson:110:issuer', aud: 'urn:lesson:110:resource', sub: 'demo-user'};

function signedFixture(key: KeyObject, iat: number, scope = 'read:value', header = jwtHeader) {
  const claims = {...identity, scope, iat, exp: iat + 30, jti: 'AAAAAAAAAAAAAAAAAAAAAA'};
  // Whitespace in the signed header also checks verification over the original bytes.
  const input = [JSON.stringify(header, null, 1), JSON.stringify(claims)]
    .map(value => Buffer.from(value).toString('base64url')).join('.');
  return input + '.' + sign('sha256', Buffer.from(input), {key, dsaEncoding: 'ieee-p1363'}).toString('base64url');
}

test('unit: verifies independently signed ES256 claims and rejects wrong keys, headers and expiry', () => {
  const {privateKey, publicKey} = generateKeyPairSync('ec', {namedCurve: 'P-256'});
  const wrong = generateKeyPairSync('ec', {namedCurve: 'P-256'});
  const token = signedFixture(privateKey, 100);
  const parsed = parseAccess(token, 129);
  assert.ok(parsed);
  assert.deepEqual(verifyParsed(parsed, publicKey), {...identity, scope: 'read:value', iat: 100,
    exp: 130, jti: 'AAAAAAAAAAAAAAAAAAAAAA'});
  assert.equal(verifyParsed(parsed, wrong.publicKey), undefined);
  assert.equal(parseAccess(token, 130), undefined);
  assert.equal(parseAccess(token, 99), undefined);
  assert.equal(parseAccess(signedFixture(privateKey, 100, 'read:value', {...jwtHeader, typ: 'JWT'}), 100), undefined);
});

const grantForm = 'client_id=demo-device&scope=read%3Avalue';
const pollForm = (code: string) => 'client_id=demo-device&grant_type=' + encodeURIComponent(grantType) +
  '&device_code=' + encodeURIComponent(code);
const postForm = (t: TestContext, port: number, path: string, body: string) => request(t, port, path, {body, media: FORM});
const decision = (t: TestContext, port: number, code: string, choice: string) =>
  request(t, port, '/decision', {body: JSON.stringify({user_code: code, decision: choice})});

async function setup(t: TestContext) {
  const paths = workspace(t);
  const init = child(t, ['auth.mts', '--init', paths.keys]);
  assert.deepEqual(await init.result(), {code: 0, stdout: '', stderr: ''});
  const env = {KEY_DIR: paths.keys, DB_PATH: paths.db, DEMO_CONTROL: '1'};
  const auth = child(t, ['auth.mts'], env);
  return {auth, env, port: await auth.port('auth'), paths};
}

async function issue(t: TestContext, port: number) {
  const reply = await postForm(t, port, '/device_authorization', grantForm);
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('cache-control'), 'no-store');
  const value = reply.value;
  assert.ok(exact(value, ['device_code', 'user_code', 'verification_uri', 'expires_in', 'interval']));
  assert.ok(typeof value.device_code === 'string' && canonical(value.device_code, 32));
  assert.ok(userCode(value.user_code));
  assert.equal(value.verification_uri, at(port) + '/verify');
  assert.equal(value.expires_in, 30);
  assert.equal(value.interval, 1);
  return {device: value.device_code, user: value.user_code};
}

test('unit: form and JSON reject duplicate decoded keys and malformed escapes', () => {
  assert.throws(() => form('a=1&%61=2'));
  assert.throws(() => form('a=%C0%AF'));
  assert.throws(() => form('a=%'));
  assert.throws(() => json('{"key":1,"k\\u0065y":2}'));
  assert.deepEqual([...form('a=read%3Avalue&b=a+b')], [['a', 'read:value'], ['b', 'a b']]);
});

test('unit: raw observer counts wire headers and never treats following request bytes as first payload', () => {
  const requestHead = 'POST /token HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\n\r\n';
  const wire = new Wire('request');
  wire.push(Buffer.from(requestHead + '{}CONNECT example HTTP/1.1\r\n\r\n'));
  wire.begin(2);
  assert.ok(wire.headValid && wire.complete(2));
  const responseWire = new Wire();
  responseWire.push(Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}extra'));
  responseWire.begin(2);
  assert.equal(responseWire.complete(2), false);
  const oversize = new Wire('request');
  oversize.push(Buffer.from(requestHead.replace('\r\n\r\n', '\r\nX: ' + ' '.repeat(8192) + '\r\n\r\n')));
  assert.equal(oversize.headValid, false);
  assert.deepEqual(requestTarget('http://127.0.0.1:1234/a/../token', 1234),
    {path: '/a/../token', valid: true, query: undefined});
});

test('integration: every module imports silently under invalid configuration', async t => {
  const files = ['auth', 'resource', 'device', 'contract', 'grant', 'jose', 'keys', 'scheduler', 'store', 'transport'];
  const proc = child(t, ['--input-type=module', '-e',
    'await Promise.all(' + JSON.stringify(files.map(file => './' + file + '.mts')) + '.map(file => import(file)))'],
  {PORT: 'bad', KEY_DIR: '/nonexistent', DB_PATH: ':memory:', AUTH_ORIGIN: 'bad', RESOURCE_ORIGIN: 'bad'});
  assert.deepEqual(await proc.result(), {code: 0, stdout: '', stderr: ''});
});

test('integration: CLI waits for user approval and accesses the offline resource', async t => {
  const {env, port} = await setup(t);
  const resource = child(t, ['resource.mts'], env);
  const resourcePort = await resource.port('resource');
  const cli = child(t, ['device.mts'], {AUTH_ORIGIN: at(port), RESOURCE_ORIGIN: at(resourcePort)});
  await until(t, () => /^[A-HJ-NP-Z2-9]{8} http:\/\/[^\n]+\/verify\n/m.test(cli.stderr()));
  const code = cli.stderr().slice(0, 8);
  const approve = child(t, ['auth.mts', '--decision', at(port), code, 'approve']);
  assert.deepEqual(await approve.result(), {code: 0, stderr: '', stdout: '{"state":"recorded"}\n'});
  assert.deepEqual(await cli.result(), {code: 0, stdout: '{"value":"authorized"}\n', stderr: code + ' ' + at(port) + '/verify\n'});
});

test('integration: two auth processes share committed decisions and allow only one redeem', async t => {
  const {auth, port, env, paths} = await setup(t);
  const grant = await issue(t, port);
  const {DatabaseSync} = await import('node:sqlite');
  using db = new DatabaseSync(paths.db);
  const readGrant = db.prepare('SELECT state, expires, next_poll, poll_interval FROM grants WHERE user = ?');
  const original = readGrant.get(grant.user);
  assert.equal(original?.state, 'pending');
  assert.equal((await request(t, port, '/decision', {body: JSON.stringify({user_code: grant.user, decision: {toString: null}})})).status, 400);
  assert.deepEqual(readGrant.get(grant.user), original);
  assert.equal((await decision(t, port, grant.user, 'approve')).status, 200);
  assert.equal((await decision(t, port, grant.user, 'deny')).status, 409);
  db.prepare('UPDATE grants SET next_poll = ? WHERE user = ?').run(Date.now() + 20000, grant.user);
  const early = await postForm(t, port, '/token', pollForm(grant.device));
  assert.deepEqual(early.value, {error: 'slow_down'});
  assert.equal(early.headers.get('pragma'), 'no-cache');
  const persisted = readGrant.get(grant.user);
  assert.equal(persisted?.state, 'approved');
  assert.equal(persisted?.expires, original?.expires);
  assert.equal(persisted?.poll_interval, 6000);
  await auth.stop();

  const second = child(t, ['auth.mts'], env);
  const secondPort = await second.port('auth');
  const third = child(t, ['auth.mts'], env);
  const thirdPort = await third.port('auth');
  assert.deepEqual(readGrant.get(grant.user), persisted);
  db.prepare('UPDATE grants SET next_poll = ? WHERE user = ?').run(Date.now() + 20000, grant.user);
  assert.deepEqual((await postForm(t, secondPort, '/token', pollForm(grant.device))).value, {error: 'slow_down'});
  const row = db.prepare('SELECT state, poll_interval FROM grants').get();
  assert.equal(row?.state, 'approved');
  assert.equal(row?.poll_interval, 11000);
  db.prepare('UPDATE grants SET next_poll = ?').run(Date.now() - 1);
  db.exec(`
    CREATE TABLE parent(id INTEGER PRIMARY KEY);
    CREATE TABLE deferred(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_commit AFTER UPDATE OF state ON grants WHEN NEW.state = 'consumed'
    BEGIN INSERT INTO deferred VALUES (1); END;
  `);
  const failed = await postForm(t, secondPort, '/token', pollForm(grant.device));
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.value, {error: 'server_error'});
  assert.equal(failed.headers.get('cache-control'), 'no-store');
  db.exec('DROP TRIGGER fail_commit');
  const before = Math.floor(Date.now() / 1000);
  const replies = await joinRequests([secondPort, thirdPort].map(p => postForm(t, p, '/token', pollForm(grant.device))));
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 400]);
  assert.deepEqual(replies.find(r => r.status === 400)?.value, {error: 'invalid_grant'});
  const minted = replies.find(r => r.status === 200);
  assert.ok(minted);
  assert.equal(minted.headers.get('cache-control'), 'no-store');
  assert.equal(minted.headers.get('pragma'), 'no-cache');
  assert.equal(minted.headers.get('content-type'), 'application/json;charset=utf-8');
  const token = minted.value;
  assert.ok(exact(token, ['access_token', 'token_type', 'expires_in', 'scope']) && typeof token.access_token === 'string');
  assert.deepEqual(token, {access_token: token.access_token, token_type: 'Bearer', expires_in: 30, scope: 'read:value'});
  const [header, payload, signature, ...extra] = token.access_token.split('.');
  assert.ok(header && payload && signature && extra.length === 0 && Buffer.byteLength(token.access_token) <= 4096);
  for (const segment of [header, payload, signature]) {
    assert.equal(Buffer.from(segment, 'base64url').toString('base64url'), segment);
  }
  assert.deepEqual(json(Buffer.from(header, 'base64url').toString()), jwtHeader);
  const claims = json(Buffer.from(payload, 'base64url').toString());
  assert.ok(exact(claims, ['iss', 'aud', 'sub', 'scope', 'iat', 'exp', 'jti']));
  assert.ok(typeof claims.iat === 'number' && Number.isSafeInteger(claims.iat) &&
    claims.iat >= before && claims.iat <= Math.floor(Date.now() / 1000));
  assert.ok(typeof claims.jti === 'string' && /^[A-Za-z0-9_-]{22}$/.test(claims.jti));
  const jti = Buffer.from(claims.jti, 'base64url');
  assert.equal(jti.length, 16);
  assert.equal(jti.toString('base64url'), claims.jti);
  assert.deepEqual(claims, {...identity, scope: 'read:value', iat: claims.iat, exp: claims.iat + 30, jti: claims.jti});
  const publicKey = createPublicKey(readFileSync(join(paths.keys, 'issuer-public.pem')));
  const signatureBytes = Buffer.from(signature, 'base64url');
  assert.equal(signatureBytes.length, 64);
  assert.ok(verify('sha256', Buffer.from(header + '.' + payload), {key: publicKey, dsaEncoding: 'ieee-p1363'}, signatureBytes));
  const resource = child(t, ['resource.mts'], env);
  const resourcePort = await resource.port('resource');
  assert.deepEqual((await request(t, resourcePort, '/value', {token: token.access_token})).value, {value: 'authorized'});
});

test('integration: resource distinguishes signature and expiry failures from insufficient scope', async t => {
  const {env, paths} = await setup(t);
  const resource = child(t, ['resource.mts'], env);
  const port = await resource.port('resource');
  const key = createPrivateKey(readFileSync(join(paths.keys, 'issuer-private.pem')));
  const other = generateKeyPairSync('ec', {namedCurve: 'P-256'});
  const now = Math.floor(Date.now() / 1000);
  for (const [token, status, code] of [
    [signedFixture(other.privateKey, now), 401, 'invalid_token'],
    [signedFixture(key, now - 30), 401, 'invalid_token'],
    [signedFixture(key, now, 'read:value:extra'), 403, 'insufficient_scope'],
  ] as const) {
    const reply = await request(t, port, '/value', {token});
    assert.equal(reply.status, status);
    assert.deepEqual(reply.value, {error: {code, message: code}});
    assert.equal(reply.headers.get('www-authenticate'), 'Bearer error="' + code + '"');
  }
  const valid = await request(t, port, '/value', {token: signedFixture(key, now)});
  assert.equal(valid.status, 200);
  assert.deepEqual(valid.value, {value: 'authorized'});
});

test('integration: denial is idempotent, expiration wins over denial, and identity binds startup', async t => {
  const {port, env, paths} = await setup(t);
  const grant = await issue(t, port);
  assert.deepEqual((await decision(t, port, grant.user, 'deny')).value, {state: 'recorded'});
  assert.deepEqual((await decision(t, port, grant.user, 'deny')).value, {state: 'recorded'});
  assert.deepEqual((await postForm(t, port, '/token', pollForm(grant.device))).value, {error: 'access_denied'});
  const {DatabaseSync} = await import('node:sqlite');
  using db = new DatabaseSync(paths.db);
  db.prepare('UPDATE grants SET expires = ?').run(Date.now() - 1);
  assert.deepEqual((await postForm(t, port, '/token', pollForm(grant.device))).value, {error: 'expired_token'});
  assert.equal((await decision(t, port, grant.user, 'deny')).status, 409);
  assert.equal((await child(t, ['auth.mts', '--init', paths.otherKeys]).result()).code, 0);
  const mismatch = await child(t, ['auth.mts'], {...env, KEY_DIR: paths.otherKeys}).result();
  assert.equal(mismatch.code, 1);
  assert.equal(mismatch.stdout, '');
  const memory = await child(t, ['auth.mts'], {...env, DB_PATH: ':memory:'}).result();
  assert.equal(memory.code, 1);
  assert.equal(memory.stdout, '');
});

test('integration: invalid forms and raw requests preserve OAuth error contracts', async t => {
  const {port} = await setup(t);
  for (const body of [grantForm + '&%63lient_id=demo-device', 'client_id=%FF&scope=read:value',
      grantForm + '&unexpected=1', 'client_id=demo-device&scope=%GG']) {
    assert.deepEqual((await postForm(t, port, '/device_authorization', body)).value, {error: 'invalid_request'});
  }
  assert.deepEqual((await postForm(t, port, '/device_authorization', 'client_id=bad&scope=read:value')).value, {error: 'invalid_client'});
  const emptyQuery = await postForm(t, port, '/device_authorization?', grantForm);
  assert.equal(emptyQuery.status, 400);
  assert.deepEqual(emptyQuery.value, {error: 'invalid_request'});
  assert.equal((await request(t, port, '/device_authorization', {body: grantForm})).status, 415);
  const method = await request(t, port, '/token');
  assert.equal(method.status, 405);
  assert.equal(method.headers.get('allow'), 'POST');
  assert.deepEqual(method.value, {error: 'invalid_request'});
  const host = 'Host: 127.0.0.1:' + port + '\r\n';
  const initial = 'POST /device_authorization HTTP/1.1\r\n' + host + 'Content-Type: ' + FORM + '\r\n';
  const framed = (head: string, body = grantForm) => head + 'Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body;
  assert.match(await raw(t, port, framed(initial + 'Connection: close, \xa0\r\n')).done, /^HTTP\/1\.1 400/);
  assert.match(await raw(t, port, framed(initial + 'Content-Type: ' + FORM + '\r\n')).done, /^HTTP\/1\.1 400/);
  assert.match(await raw(t, port, framed(initial + 'X-Example: ' + ' '.repeat(8192) + 'x\r\n')).done, /^HTTP\/1\.1 (400|431)/);
  assert.match(await raw(t, port, framed(initial.replace('/device_authorization ', at(port) + '/device_authorization ') + 'X-Bytes: \xff\r\n')
    + 'CONNECT nowhere:80 HTTP/1.1\r\n\r\n', true).done, /^HTTP\/1\.1 200/);
  assert.match(await raw(t, port, initial + 'Content-Length: 100\r\n\r\n' + grantForm).done, /^HTTP\/1\.1 408/);
  for (const size of [8192, 8193]) {
    const head = initial + 'Content-Length: ' + Buffer.byteLength(grantForm) + '\r\nX-Padding: ';
    const padded = head.padEnd(size - 4, 'x') + '\r\n\r\n';
    assert.equal(Buffer.byteLength(padded), size);
    assert.match(await raw(t, port, padded + grantForm).done,
      size === 8192 ? /^HTTP\/1\.1 200 / : /^HTTP\/1\.1 (400|431) /);
  }
  const expect = await raw(t, port, framed(initial + 'Expect: 100-continue\r\n')).done;
  assert.match(expect, /^HTTP\/1\.1 400 /);
  assert.match(expect, /\{"error":"invalid_request"\}$/);
  const tails = [
    framed(initial.replace('/device_authorization ', '/token ') + 'Expect: 100-continue\r\n'),
    'GET /verify HTTP/1.1\r\n' + host + 'Connection: Upgrade\r\nUpgrade: lab\r\n\r\n',
  ];
  for (const tail of tails) {
    const reply = await raw(t, port, framed(initial) + tail, true).done;
    assert.match(reply, /^HTTP\/1\.1 200 /);
    assert.equal(reply.match(/HTTP\/1\.1 /g)?.length, 1);
  }
  const detached = await raw(t, port, 'HEAD /token HTTP/1.1\r\n' + host + 'Connection: upgrade\r\nUpgrade: lab\r\n\r\n').done;
  assert.match(detached, /^HTTP\/1\.1 405/);
  assert.equal(detached.split('\r\n\r\n')[1], '');
});

test('integration: ingress rejects unsupported wire forms without issuing a grant', async t => {
  const {port, paths} = await setup(t);
  const host = 'Host: 127.0.0.1:' + port + '\r\n';
  const head = 'POST /device_authorization HTTP/1.1\r\n' + host + 'Content-Type: ' + FORM + '\r\n';
  const length = 'Content-Length: ' + Buffer.byteLength(grantForm) + '\r\n';
  const chunk = Buffer.byteLength(grantForm).toString(16) + '\r\n' + grantForm + '\r\n';
  const chunked = 'Transfer-Encoding: chunked\r\n';
  const invalidUtf8 = Buffer.from(head + length + '\r\n' + grantForm, 'ascii');
  invalidUtf8[invalidUtf8.length - 1] = 0xff;

  const connect = await raw(t, port, 'CONNECT 127.0.0.1:' + port + ' HTTP/1.1\r\n' + host + '\r\n').done;
  assert.match(connect, /^HTTP\/1\.1 400 /);
  assert.match(connect, /\{"error":\{"code":"invalid_request","message":"invalid_request"\}\}$/);

  for (const bytes of [
    head.replace('HTTP/1.1', 'HTTP/1.0') + length + '\r\n' + grantForm,
    invalidUtf8,
    head + chunked + '\r\n' + chunk + '0\r\nX-Extra: yes\r\n\r\n',
  ]) {
    const reply = await raw(t, port, bytes).done;
    assert.match(reply, /^HTTP\/1\.[01] 400 /);
    assert.match(reply, /\{"error":"invalid_request"\}$/);
  }

  const conflict = await raw(t, port, head + length + chunked + '\r\n' + chunk + '0\r\n\r\n').done;
  assert.match(conflict, /^HTTP\/1\.1 400 /);
  assert.equal(conflict.split('\r\n\r\n')[1], '', 'Expected parser rejection before routing');

  const {DatabaseSync} = await import('node:sqlite');
  using db = new DatabaseSync(paths.db, {readOnly: true});
  assert.equal(db.prepare('SELECT count(*) AS total FROM grants').get()?.total, 0);
});

test('integration: ingress rejects malformed UTF-8 before running the body handler', async t => {
  const service = child(t, ['--input-type=module', '-e', `
    import {launch, response} from './transport.mts';
    let calls = 0;
    launch('ingress', {
      '/probe': {method: 'POST', mediaType: 'application/x-www-form-urlencoded',
        handle({res, body}) { calls++; response(res, 200, {body}); }},
      '/calls': {method: 'GET', handle({res}) { response(res, 200, {calls}); }},
    });
  `]);
  const port = await service.port('ingress');
  const head = 'POST /probe HTTP/1.1\r\nHost: 127.0.0.1:' + port +
    '\r\nContent-Type: ' + FORM + '\r\nContent-Length: 3\r\n\r\n';
  const valid = await raw(t, port, head + 'x=1').done;
  assert.match(valid, /^HTTP\/1\.1 200 /);
  assert.match(valid, /\{"body":"x=1"\}$/);

  const malformed = Buffer.concat([Buffer.from(head + 'x='), Buffer.from([0xff])]);
  const reply = await raw(t, port, malformed).done;
  assert.match(reply, /^HTTP\/1\.1 400 /);
  assert.match(reply, /\{"error":\{"code":"invalid_request","message":"invalid_request"\}\}$/);
  const calls = await request(t, port, '/calls');
  assert.equal(calls.status, 200);
  assert.deepEqual(calls.value, {calls: 1});
});

test('integration: auth shutdown closes a connection with an incomplete request body', async t => {
  const {auth, port, paths} = await setup(t);
  const head = 'POST /device_authorization HTTP/1.1\r\nHost: 127.0.0.1:' + port +
    '\r\nContent-Type: ' + FORM + '\r\nContent-Length: 100\r\n\r\n';
  const held = raw(t, port, head + grantForm);
  await until(t, () => !held.socket.connecting);
  // A second request confirms the server is serving while the first body is still open.
  assert.equal((await request(t, port, '/verify')).status, 200);
  assert.equal(held.socket.destroyed, false);
  await auth.stop();
  assert.equal(await held.done, '');

  const {DatabaseSync} = await import('node:sqlite');
  using db = new DatabaseSync(paths.db, {readOnly: true});
  assert.equal(db.prepare('SELECT count(*) AS total FROM grants').get()?.total, 0);
});

test('integration: a progressing body still hits the original receive deadline', async t => {
  const {port} = await setup(t);
  const input = 'POST /device_authorization HTTP/1.1\r\nHost: 127.0.0.1:' + port +
    '\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 100\r\n\r\n' + grantForm;
  const {socket, done} = raw(t, port, input);
  let sent = 0;
  let received = 0;
  socket.once('connect', () => { sent = performance.now(); });
  socket.once('data', () => { received = performance.now(); });
  let progress = 0;
  const timer = setInterval(() => {
    if (socket.connecting || socket.destroyed) return;
    socket.write('x');
    progress++;
  }, 80);
  cleanup(t, () => clearInterval(timer));
  try {
    assert.match(await done, /^HTTP\/1\.1 408 /);
    assert.ok(received - sent >= 450 && received - sent < 850,
      'Expected a 500 ms receive budget with scheduling slack');
    assert.ok(progress >= 2, 'Expected several body writes before the response');
  } finally {
    clearInterval(timer);
  }
});

test('unit: operation cleanup cancels and joins before releasing its fixtures', async t => {
  const events: string[] = [];
  await t.test('unit: leave a held operation for cleanup', t => {
    cleanup(t, () => { events.push('fixture released'); });
    ownRejection(t, async signal => {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => {
        events.push('aborted');
        resolve();
      }, {once: true}));
      await Promise.resolve();
      events.push('operation joined');
      signal.throwIfAborted();
    });
    assert.deepEqual(events, []);
  });
  assert.deepEqual(events, ['aborted', 'operation joined', 'fixture released']);
});

test('integration: device preserves the issuance error from a full authorization history', async t => {
  const {port, paths} = await setup(t);
  const resource = await peer(t, () => assert.fail('Resource contacted after failed issuance'));
  const {DatabaseSync} = await import('node:sqlite');
  using db = new DatabaseSync(paths.db);
  for (let batch = 0; batch < 2; batch++) {
    for (let count = 0; count < 8; count++) await issue(t, port);
    db.prepare('UPDATE grants SET expires = ?').run(Date.now() - 1);
  }
  const expectRejection = ownRejection(t, signal => runDevice(signal,
    {AUTH_ORIGIN: at(port), RESOURCE_ORIGIN: at(resource.port)}, undefined,
    {log: assert.fail, error: assert.fail}));
  await expectRejection({constructor: Error, message: 'temporarily_unavailable'});
  assert.equal(resource.requests(), 0);
});

for (const [status, extra] of [['408 Request Timeout', ''], ['405 Method Not Allowed', 'Allow: POST\r\n']] as const) {
  test('integration: device stops on a framed token ' + status + ' without a timeout retry', async t => {
    const resource = await peer(t, () => assert.fail('Resource contacted after a terminal poll error'));
    const auth = await peer(t, (socket, input) => {
      if (input.startsWith('POST /device_authorization ')) {
        return replyJson(socket, '200 OK', deviceGrant(at(socket.localPort ?? 0)), tokenCacheWire);
      }
      assert.match(input, /^POST \/token /);
      return replyJson(socket, status, {error: 'invalid_request'}, tokenCacheWire + extra);
    });
    const prompts: string[] = [];
    const expectRejection = ownRejection(t, signal => runDevice(signal,
      {AUTH_ORIGIN: at(auth.port), RESOURCE_ORIGIN: at(resource.port)}, undefined,
      {log: assert.fail, error: line => { prompts.push(line); }}));
    await expectRejection({constructor: Error, message: 'invalid_request'});
    assert.deepEqual(prompts, [cliCode + ' ' + at(auth.port) + '/verify']);
    assert.equal(auth.requests(), 2);
    assert.equal(resource.requests(), 0);
    await until(t, () => auth.open() === 0 && resource.open() === 0);
  });
}

test('integration: CLI waits before each poll and stops on a terminal OAuth error', async t => {
  const attempts: number[] = [];
  let issued = 0;
  const resource = await peer(t, () => assert.fail('resource contacted without a token'));
  const auth = await peer(t, (socket, input) => {
    if (input.startsWith('POST /device_authorization ')) {
      issued = performance.now();
      replyJson(socket, '200 OK', {device_code: Buffer.alloc(32).toString('base64url'), user_code: 'ABCDEFGH',
        verification_uri: at(socket.localPort ?? 0) + '/verify', expires_in: 30, interval: 1}, tokenCacheWire, true);
    } else {
      assert.match(input, /^POST \/token /);
      attempts.push(performance.now());
      replyJson(socket, '400 Bad Request', {error: attempts.length === 1 ? 'authorization_pending' : 'access_denied'},
        'Cache-Control: no-store\r\nPragma: no-cache\r\n');
    }
  });
  const cli = child(t, ['device.mts'], {AUTH_ORIGIN: at(auth.port), RESOURCE_ORIGIN: at(resource.port)});
  assert.deepEqual(await cli.result(), {code: 1, stdout: '',
    stderr: 'ABCDEFGH ' + at(auth.port) + '/verify\nauthorization_failed\n'});
  assert.equal(auth.requests(), 3);
  assert.equal(resource.requests(), 0);
  const [first, second] = attempts;
  assert.ok(first !== undefined && second !== undefined && first - issued >= 950 && second - first >= 950);
});

test('integration: SIGTERM cancels a CLI poll and closes its held connection', async t => {
  let pollHeldAt: number | undefined;
  let pollClosedAt: number | undefined;
  const resource = await peer(t, () => assert.fail('resource contacted on cancellation'));
  const auth = await peer(t, (socket, input, {allowReset}) => {
    if (input.startsWith('POST /device_authorization ')) {
      replyJson(socket, '200 OK', {device_code: Buffer.alloc(32).toString('base64url'), user_code: 'ABCDEFGH',
        verification_uri: at(socket.localPort ?? 0) + '/verify', expires_in: 30, interval: 1}, tokenCacheWire);
    } else {
      assert.match(input, /^POST \/token /);
      allowReset(socket);
      socket.once('close', () => { pollClosedAt = performance.now(); });
      socket.write('HTTP/1.1 400 Bad Request\r\nContent-Type: application/json;charset=utf-8\r\nContent-Length: 100\r\n\r\n{');
      pollHeldAt = performance.now();
    }
  });
  const cli = child(t, ['device.mts'], {AUTH_ORIGIN: at(auth.port), RESOURCE_ORIGIN: at(resource.port)});
  await until(t, () => pollHeldAt !== undefined, 3000);
  assert.ok(pollHeldAt !== undefined && pollClosedAt === undefined);
  assert.ok(cli.signal());
  await until(t, () => pollClosedAt !== undefined, 400);
  assert.ok(pollClosedAt !== undefined && pollClosedAt - pollHeldAt < 400,
    'The held poll must close before its ordinary 500 ms RPC deadline');
  assert.equal((await cli.result()).code, 1);
  assert.equal(auth.open(), 0);
  assert.equal(resource.requests(), 0);
});

test('integration: CLI contains a redirected grant request at a distinct reachable origin', async t => {
  const destination = await peer(t, socket => replyJson(socket, '200 OK', {}));
  const auth = await peer(t, socket => replyJson(socket, '307 Temporary Redirect', {}, 'Location: ' + at(destination.port) + '/capture\r\n'));
  const cli = child(t, ['device.mts'], {AUTH_ORIGIN: at(auth.port), RESOURCE_ORIGIN: at(destination.port)});
  assert.deepEqual(await cli.result(), {code: 1, stdout: '', stderr: 'authorization_failed\n'});
  assert.equal(auth.requests(), 1);
  assert.equal(destination.requests(), 0);
});

test('integration: chunk overhead is separate from the payload cap', async t => {
  const {port} = await setup(t);
  const grant = await issue(t, port);
  const body = JSON.stringify({user_code: grant.user, decision: 'approve'});
  const head = 'POST /decision HTTP/1.1\r\nHost: 127.0.0.1:' + port +
    '\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n';
  const encode = (payload: string) => Array.from(payload, char => '1\r\n' + char + '\r\n').join('') + '0\r\n\r\n';
  assert.match(await raw(t, port, head + encode(body.padEnd(8193))).done, /^HTTP\/1\.1 413/);
  assert.match(await raw(t, port, head + encode(body.padEnd(8192))).done, /^HTTP\/1\.1 200/);
  const extension = '1;x=y\r\n{\r\n0\r\n\r\n';
  assert.match(await raw(t, port, head + extension).done, /^HTTP\/1\.1 400/);
});

test('integration: CLI accepts a valid issuance and rejects isolated wire defects', async t => {
  const cases = ['valid', 'unexpected property', 'duplicate key', 'surplus', 'HTTP/1.0', 'newline user code'];
  for (const mode of cases) await t.test(mode, async t => {
    const key = generateKeyPairSync('ec', {namedCurve: 'P-256'}).privateKey;
    let token: ReturnType<typeof cliToken> | undefined;
    const resource = await peer(t, (socket, input) => {
      assert.equal(mode, 'valid', 'resource contacted after an invalid grant');
      assert.match(input, /^GET \/value /);
      assert.ok(token);
      assert.ok(input.includes('\r\nAuthorization: Bearer ' + token.access_token + '\r\n'));
      return replyJson(socket, '200 OK', {value: 'authorized'});
    });
    const auth = await peer(t, (socket, input) => {
      if (input.startsWith('POST /token ')) {
        assert.equal(mode, 'valid', 'token polled after an invalid grant');
        token = cliToken(key);
        return replyJson(socket, '200 OK', token, tokenCacheWire);
      }
      assert.match(input, /^POST \/device_authorization /);
      const port = socket.localPort;
      assert.ok(port);
      const grant = deviceGrant(at(port));
      let bytes = Buffer.from(JSON.stringify(grant));
      if (mode === 'newline user code') bytes = Buffer.from(JSON.stringify({...grant, user_code: 'ABCDEFG\n'}));
      if (mode === 'unexpected property') bytes = Buffer.from(JSON.stringify({...grant, detail: 'extra'}));
      if (mode === 'duplicate key') bytes = Buffer.from(bytes.toString().replace('{', '{"interv\\u0061l":1,'));
      const hd = Buffer.from((mode === 'HTTP/1.0' ? 'HTTP/1.0' : 'HTTP/1.1') +
        ' 200 OK\r\nContent-Type: application/json;charset=utf-8\r\nContent-Length: ' + bytes.length +
        '\r\n' + tokenCacheWire + 'Connection: close\r\n\r\n');
      const extra = mode === 'surplus' ? Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n') : Buffer.alloc(0);
      socket.end(Buffer.concat([hd, bytes, extra]));
    });
    const cli = child(t, ['device.mts'], {AUTH_ORIGIN: at(auth.port), RESOURCE_ORIGIN: at(resource.port)});
    if (mode === 'valid') {
      assert.deepEqual(await cli.result(), {code: 0, stdout: '{"value":"authorized"}\n',
        stderr: cliCode + ' ' + at(auth.port) + '/verify\n'});
      assert.equal(auth.requests(), 2);
      assert.equal(resource.requests(), 1);
    } else {
      assert.deepEqual(await cli.result(), {code: 1, stdout: '', stderr: 'authorization_failed\n'});
      assert.equal(auth.requests(), 1);
      assert.equal(resource.requests(), 0);
    }
    await until(t, () => auth.open() === 0 && resource.open() === 0);
  });
});

test('unit: grant expiry reached while signing prevents consumption', async () => {
  const {DatabaseSync} = await import('node:sqlite');
  using db = new DatabaseSync(':memory:');
  let now = 0;
  const store = openStore(db, 'key', () => now);
  store.issue(() => ({deviceCode: 'device', userCode: 'user'}));
  store.decision('user', 'approve');
  now = 1000;
  assert.deepEqual(store.redeem('device', () => { now = 30000; return {token: 'token', iat: 1, exp: 31}; }), {outcome: 'expired_token'});
  assert.deepEqual(store.redeem('device', () => assert.fail()), {outcome: 'expired_token'});
});

test('unit: default interval permits two calls under the overall deadline and poll limit stops a faster schedule', async () => {
  let now = 0;
  const clock: Clock = {now: () => now, wait: async ms => { now += ms; }};
  const calls: number[] = [];
  const attempt = async (): Promise<{retry: 'pending'}> => { calls.push(now); return {retry: 'pending'}; };
  await assert.rejects(schedule(initialInterval(), 12000, new AbortController().signal, attempt, clock), /deadline/);
  assert.deepEqual(calls, [5000, 10000]);
  now = 0;
  calls.length = 0;
  await assert.rejects(schedule(1000, 12000, new AbortController().signal, attempt, clock), /Poll limit/);
  assert.deepEqual(calls, [1000, 2000, 3000, 4000, 5000]);
});

test('integration: decision quota counts every valid attempt before lookup', async t => {
  const {port} = await setup(t);
  const grant = await issue(t, port);
  const malformed = await decision(t, port, 'ABCDEFG\n', 'approve');
  assert.equal(malformed.status, 400);
  assert.deepEqual(malformed.value, {error: {code: 'invalid_request', message: 'invalid_request'}});
  const unknown = grant.user === 'ABCDEFGH' ? 'HGFEDCBA' : 'ABCDEFGH';
  const replies = await joinRequests(Array.from({length: 9}, () => decision(t, port, unknown, 'approve')));
  assert.equal(replies.filter(reply => reply.status === 400).length, 8);
  assert.equal(replies.filter(reply => reply.status === 429).length, 1);
  for (const reply of replies) {
    const code = reply.status === 429 ? 'rate_limited' : 'invalid_user_code';
    assert.deepEqual(reply.value, {error: {code, message: code}});
  }
});

test('integration: the token RPC budget includes time before headers and triggers doubled backoff', async t => {
  const resource = await peer(t, () => assert.fail('resource contacted after timed-out poll'));
  const polls: number[] = [];
  let firstClosed: number | undefined;
  let firstHeadersSent = false;
  let firstBodySent = false;
  const auth = await peer(t, (socket, input, {allowReset, later}) => {
    if (input.startsWith('POST /device_authorization ')) {
      replyJson(socket, '200 OK', {device_code: Buffer.alloc(32).toString('base64url'), user_code: 'ABCDEFGH',
        verification_uri: at(socket.localPort ?? 0) + '/verify', expires_in: 30, interval: 1}, tokenCacheWire);
      return;
    }
    assert.match(input, /^POST \/token /);
    polls.push(performance.now());
    if (polls.length === 1) {
      allowReset(socket);
      socket.once('close', () => { firstClosed = performance.now(); });
      const body = '{"error":"access_denied"}';
      later(300, () => {
        firstHeadersSent = true;
        socket.write('HTTP/1.1 400 Bad Request\r\nContent-Type: application/json;charset=utf-8\r\n' +
          'Content-Length: ' + Buffer.byteLength(body) + '\r\nCache-Control: no-store\r\nPragma: no-cache\r\n\r\n');
      });
      later(650, () => {
        firstBodySent = true;
        socket.end(body);
      });
    } else {
      replyJson(socket, '400 Bad Request', {error: 'access_denied'}, 'Cache-Control: no-store\r\nPragma: no-cache\r\n');
    }
  });
  const cli = child(t, ['device.mts'], {AUTH_ORIGIN: at(auth.port), RESOURCE_ORIGIN: at(resource.port)});
  assert.equal((await cli.result()).code, 1);
  assert.equal(polls.length, 2);
  const [first, second] = polls;
  assert.ok(first !== undefined && second !== undefined && firstClosed !== undefined);
  assert.equal(firstHeadersSent, true);
  assert.equal(firstBodySent, false, 'Expected timeout before the late response body');
  assert.ok(firstClosed - first >= 450 && firstClosed - first < 650, 'Expected a 500 ms RPC budget');
  const expectedBackoff = 2000;
  assert.ok(second - first >= 2450 && second - firstClosed >= expectedBackoff - 50 &&
    second - firstClosed < expectedBackoff + 500, 'Expected a 2000 ms poll backoff');
  await until(t, () => auth.open() === 0);
  assert.equal(resource.requests(), 0);
});

test('integration: CLI applies separate 8192-byte limits to peer headers and decoded chunked bodies', async t => {
  const resource = await peer(t, () => assert.fail('resource contacted without an access token'));
  for (const [headSize, bodySize, accepted] of [[8192, 8192, true], [8193, 8192, false], [8192, 8193, false]] as const) {
    const auth = await peer(t, (socket, input, {allowReset}) => {
      if (input.startsWith('POST /token ')) {
        replyJson(socket, '400 Bad Request', {error: 'access_denied'}, 'Cache-Control: no-store\r\nPragma: no-cache\r\n');
        return;
      }
      assert.match(input, /^POST \/device_authorization /);
      const body = JSON.stringify({device_code: Buffer.alloc(32).toString('base64url'), user_code: 'ABCDEFGH',
        verification_uri: at(socket.localPort ?? 0) + '/verify', expires_in: 30, interval: 1}).padEnd(bodySize);
      const prefix = 'HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\n' +
        'Transfer-Encoding: chunked\r\nConnection: close\r\n' + tokenCacheWire + 'X-Padding: ';
      const head = prefix.padEnd(headSize - 4, 'x') + '\r\n\r\n';
      const chunks = Array.from(body, char => '1\r\n' + char + '\r\n').join('') + '0\r\n\r\n';
      assert.equal(Buffer.byteLength(head), headSize);
      assert.equal(Buffer.byteLength(body), bodySize);
      if (!accepted) allowReset(socket);
      socket.end(head + chunks);
    });
    const cli = child(t, ['device.mts'], {AUTH_ORIGIN: at(auth.port), RESOURCE_ORIGIN: at(resource.port)});
    assert.deepEqual(await cli.result(), {code: 1, stdout: '',
      stderr: (accepted ? 'ABCDEFGH ' + at(auth.port) + '/verify\n' : '') + 'authorization_failed\n'});
    assert.equal(auth.requests(), accepted ? 2 : 1);
    assert.equal(resource.requests(), 0);
  }
});

const conflictingFramingPrefix = 'HTTP/1.1 400 Bad Request\r\nContent-Type: application/json;charset=utf-8\r\n' +
  'Content-Length: 25\r\nTransfer-Encoding';

test('unit: a framing conflict becomes invalid at the second field colon', () => {
  const wire = new FramedWire();
  wire.push(Buffer.from(conflictingFramingPrefix));
  assert.equal(wire.headInvalid, false);
  wire.push(Buffer.from(':'));
  assert.equal(wire.headInvalid, true);
});

test('integration: outbound rejects an unfinished framing conflict before the RPC cutoff', async t => {
  const auth = await peer(t, (socket, _input, {allowReset}) => {
    allowReset(socket);
    socket.write(conflictingFramingPrefix + ':');
  });
  const {call} = observedOutbound(t, new URL(at(auth.port) + '/token'), {method: 'POST', statuses: [400]});
  await assert.rejects(call, (error: unknown) => error instanceof ObservedFault && error.status === 502);
  assert.equal(auth.requests(), 1);
  await until(t, () => auth.open() === 0);
});

test('integration: invalid framing ends polling without timeout backoff', async t => {
  const resource = await peer(t, () => assert.fail('resource contacted after invalid framing'));
  for (const invalid of [
    conflictingFramingPrefix + ':',
    'HTTP/1.1 400 Bad Request\r\nContent-Type: application/json;charset=utf-8\r\n' +
      'Transfer-Encoding: gzip\r\nCache-Control: no-store\r\nPragma: no-cache\r\n\r\n',
  ]) {
    const auth = await peer(t, (socket, input, {allowReset}) => {
      if (input.startsWith('POST /device_authorization ')) {
        replyJson(socket, '200 OK', {device_code: Buffer.alloc(32).toString('base64url'), user_code: 'ABCDEFGH',
          verification_uri: at(socket.localPort ?? 0) + '/verify', expires_in: 30, interval: 1}, tokenCacheWire);
        return;
      }
      assert.match(input, /^POST \/token /);
      assert.equal(auth.requests(), 2, 'Invalid framing triggered another poll');
      allowReset(socket);
      socket.write(invalid);
    });
    const cli = child(t, ['device.mts'], {AUTH_ORIGIN: at(auth.port), RESOURCE_ORIGIN: at(resource.port)});
    assert.deepEqual(await cli.result(), {code: 1, stdout: '',
      stderr: 'ABCDEFGH ' + at(auth.port) + '/verify\nauthorization_failed\n'});
    assert.equal(auth.requests(), 2);
    await until(t, () => auth.open() === 0);
  }
  assert.equal(resource.requests(), 0);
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
  const {call} = observedOutbound(t, new URL(at(upstream.port) + '/value'), {method: 'GET', statuses: [200]});
  const result = await call;
  assert.equal(result.status, 200);
  assert.equal(result.text, '{}');
  await until(t, () => upstream.open() === 0);
});

test('unit: every user-code character belongs to the uppercase alphabet', () => {
  assert.equal(userCode('ABCDEFGH'), true);
  for (const code of ['ABCDEFG\n', 'ABCDEFG\r', 'ABC\nDEFG', 'ABCDEFGI']) {
    assert.equal(userCode(code), false, JSON.stringify(code));
  }
});

test('unit: early recheck during signing persists the slowdown without consuming the grant', async () => {
  const {DatabaseSync} = await import('node:sqlite');
  using db = new DatabaseSync(':memory:');
  let now = 0;
  const store = openStore(db, 'key', () => now);
  assert.equal(store.issue(() => ({deviceCode: 'device', userCode: 'user'})), 'issued');
  assert.equal(store.decision('user', 'approve'), 'recorded');
  now = 1000;
  assert.deepEqual(store.redeem('device', () => { now = 999; return {token: 'discarded', iat: 1, exp: 31}; }), {outcome: 'slow_down'});
  assert.deepEqual({...db.prepare('SELECT state, poll_interval, next_poll FROM grants').get()},
    {state: 'approved', poll_interval: 6000, next_poll: 6999});
  now = 6999;
  assert.deepEqual(store.redeem('device', () => ({token: 'token', iat: 6, exp: 36})), {outcome: 'mint', token: 'token'});
});

test('integration: a scheduled peer failure is rethrown after sockets and timers are released', async t => {
  const original = new Error('scheduled peer callback failed');
  let ran = false;
  const upstream = await peer(t, (_socket, _input, {later}) => {
    later(1000, () => assert.fail('A pending callback survived peer failure'));
    later(10, () => {
      ran = true;
      throw original;
    });
  });
  const client = raw(t, upstream.port, 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await until(t, () => ran);
  await assert.rejects(upstream.close(), error => {
    assert.equal(upstream.open(), 0);
    assert.equal(upstream.pendingTimers(), 0);
    return error === original;
  });
  assert.equal(await client.done, '');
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
    launch('ingress', {'/probe': {method: 'POST', mediaType: 'application/x-www-form-urlencoded',
      handle({res, body}) {response(res, 200, {bytes: body.length});}}});
  `]);
  const port = await service.port('ingress');
  const client = raw(t, port, 'POST /probe HTTP/1.1\r\nHost: 127.0.0.1:' + port +
    '\r\nContent-Type: application/x-www-form-urlencoded\r\nTransfer-Encoding: chunked\t\r\n\r\n');
  await new Promise<void>(resolve => {
    const timer = setTimeout(resolve, 20);
    cleanup(t, () => clearTimeout(timer));
  });
  client.socket.write('3\r\nx=1\r\n0\r\n\r\n');
  const reply = await client.done;
  assert.match(reply, /^HTTP\/1\.1 200 /);
  assert.match(reply, /\{"bytes":3\}/);
});

test('unit: a clock rollback leaving the grant due cannot consume it with a future-issued token', async () => {
  const {DatabaseSync} = await import('node:sqlite');
  using db = new DatabaseSync(':memory:');
  let now = 0;
  const store = openStore(db, 'key', () => now);
  assert.equal(store.issue(() => ({deviceCode: 'device', userCode: 'user'})), 'issued');
  assert.equal(store.decision('user', 'approve'), 'recorded');
  now = 3000;
  const minted = {token: 'future-issued', iat: 3, exp: 33};
  assert.throws(() => store.redeem('device', () => {
    now = 2000;
    return minted;
  }), /Minted token is outside its validity window/);
  assert.deepEqual(store.redeem('device', () => ({token: 'fresh', iat: 2, exp: 32})),
    {outcome: 'mint', token: 'fresh'});
  assert.deepEqual(store.redeem('device', () => assert.fail('consumed grant minted again')),
    {outcome: 'invalid_grant'});
});

function observedOutbound(t: TestContext, url: URL, options: Pick<Parameters<typeof profileOutbound>[1], 'method' | 'statuses'>) {
  const cancel = new AbortController();
  const created = observeChannel('http.client.request.created');
  let requestClosed = false;
  let socketClosed = false;
  let localRequest: ObservedClientRequest | undefined;
  let requestClose: Promise<void> | undefined;
  let socketClose: Promise<void> | undefined;
  let call: ReturnType<typeof profileOutbound> | undefined;
  const observe = (event: unknown) => {
    if (typeof event !== 'object' || event === null || !('request' in event) ||
        !(event.request instanceof ObservedClientRequest)) return;
    const observed = event.request;
    localRequest = observed;
    requestClose = new Promise<void>(resolve => observed.once('close', () => { requestClosed = true; resolve(); }));
    observed.once('socket', socket => {
      socketClose = new Promise<void>(resolve => socket.once('close', () => { socketClosed = true; resolve(); }));
    });
  };
  cleanup(t, async () => {
    cancel.abort();
    localRequest?.destroy();
    await Promise.allSettled([call, requestClose]);
    await socketClose;
  });
  created.subscribe(observe);
  try {
    call = profileOutbound(url, {...options, end: profileDeadline(), signal: AbortSignal.any([t.signal, cancel.signal])});
    return {call, closed: () => ({requestClosed, socketClosed})};
  } finally {
    created.unsubscribe(observe);
  }
}

test('integration: each outbound result joins its local socket and request', async t => {
  for (const valid of [true, false]) {
    const server = await peer(t, (socket, _input, controls) => {
      if (!valid) controls.allowReset(socket);
      const body = valid ? Buffer.from('{}') : Buffer.from([255]);
      socket.end(Buffer.concat([Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\nContent-Length: ' + body.length + '\r\n\r\n'), body]));
    });
    const {call, closed} = observedOutbound(t, new URL(at(server.port) + '/value'), {method: 'GET', statuses: [200]});
    if (valid) assert.equal((await call).text, '{}');
    else await assert.rejects(call, error => error instanceof ObservedFault && error.status === 502);
    assert.deepEqual(closed(), {requestClosed: true, socketClosed: true});
  }
});

test('unit: peer origin never maps configured port zero to a protocol default', () => {
  for (const value of ['http://127.0.0.1:0', 'https://127.0.0.1:0']) assert.throws(() => checkedPeerOrigin(value));
  assert.equal(checkedPeerOrigin('http://127.0.0.1:80'), 'http://127.0.0.1');
});

import { readToken, runDevice } from '../device.mts';
import { runDecision } from '../auth.mts';
import { monotonic } from '../scheduler.mts';
import type { PeerResponse } from '../transport.mts';

const cliCode = 'ABCDEFGH';
const tokenCache = new Map([['cache-control', 'no-store'], ['pragma', 'no-cache']]);
const tokenCacheWire = 'Cache-Control: no-store\r\nPragma: no-cache\r\n';
const deviceGrant = (issuer: string) => ({
  device_code: Buffer.alloc(32).toString('base64url'), user_code: cliCode,
  verification_uri: issuer + '/verify', expires_in: 30, interval: 1,
});

function cliToken(key: KeyObject, iat = Math.floor(Date.now() / 1000)) {
  return {access_token: signedFixture(key, iat), token_type: 'Bearer', expires_in: 30, scope: 'read:value'};
}

function cliResponse(value: unknown, headers = new Map<string, string>()): PeerResponse {
  return {status: 200, text: JSON.stringify(value), headers};
}

test('unit: duplicate issuance JSON keys produce an upstream fault before prompting', async () => {
  const auth = at(10001);
  const issued = cliResponse(deviceGrant(auth), tokenCache);
  issued.text = issued.text.replace('"interval":1', '"interval":1,"interv\\u0061l":1');
  await assert.rejects(runDevice(new AbortController().signal,
    {AUTH_ORIGIN: auth, RESOURCE_ORIGIN: at(10002)}, async url => {
      assert.equal(url.pathname, '/device_authorization');
      return issued;
    }, {log: assert.fail, error: assert.fail}), {constructor: ObservedFault, status: 502});
});

for (const [endpoint, status, text, want, headers] of [
  ['/device_authorization', 503, '{"error":"temporarily_unavailable"}', 'temporarily_unavailable', tokenCache],
  ['/device_authorization', 400, '{"error":"invalid_client"}', 'invalid_client', tokenCache],
  ['/device_authorization', 500, '{"error":"server_error"}', 'server_error', tokenCache],
  ['/device_authorization', 503, '{"error":"internal_error"}', null, tokenCache],
  ['/device_authorization', 503, '{"error":"temporarily_unavailable","error":"temporarily_unavailable"}', null, tokenCache],
  ['/device_authorization', 503, '{"error":"temporarily_unavailable"}', null, new Map()],
  ['/device_authorization', 400, '{"error":"authorization_pending"}', null, tokenCache],
  ['/token', 408, '{"error":"invalid_request"}', 'invalid_request', tokenCache],
  ['/token', 413, '{"error":"invalid_request"}', 'invalid_request', tokenCache],
  ['/token', 415, '{"error":"invalid_request"}', 'invalid_request', tokenCache],
  ['/token', 405, '{"error":"invalid_request"}', 'invalid_request', new Map([...tokenCache, ['allow', 'POST']])],
  ['/token', 405, '{"error":"invalid_request"}', null, tokenCache],
  ['/token', 405, '{"error":"invalid_request"}', null, new Map([...tokenCache, ['allow', 'GET']])],
  ['/token', 408, '{"error":"slow_down"}', null, tokenCache],
  ['/token', 408, '["invalid_request"]', null, tokenCache],
  ['/token', 408, '{"error":"invalid_request"}', null, new Map([['cache-control', 'no-store'], ['pragma', 'cache']])],
] as const) {
  test('unit: device classifies ' + endpoint + ' ' + status + ' ' + text +
    ' with ' + JSON.stringify([...headers]) + ' as ' + (want ?? 'upstream failure'), async t => {
    const auth = at(10001);
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    t.mock.method(monotonic, 'wait', async (ms: number) => { now += ms; });
    const paths: string[] = [];
    const prompts: string[] = [];
    await assert.rejects(runDevice(new AbortController().signal,
      {AUTH_ORIGIN: auth, RESOURCE_ORIGIN: at(10002)}, async (url, options) => {
        paths.push(url.pathname);
        if (endpoint === '/token' && url.pathname === '/device_authorization') {
          return cliResponse(deviceGrant(auth), tokenCache);
        }
        assert.equal(url.pathname, endpoint);
        if (!options.statuses.includes(status)) throw new ObservedFault(502);
        return {status, text, headers};
      }, {log: assert.fail, error: line => { prompts.push(line); }}),
      want === null ? {constructor: ObservedFault, status: 502} : {constructor: Error, message: want});
    assert.deepEqual(paths, endpoint === '/token' ? ['/device_authorization', '/token'] : [endpoint]);
    assert.deepEqual(prompts, endpoint === '/token' ? [cliCode + ' ' + auth + '/verify'] : []);
  });
}

test('unit: issuance success requires the no-store cache policy before prompting', async () => {
  const auth = at(10001);
  await assert.rejects(runDevice(new AbortController().signal,
    {AUTH_ORIGIN: auth, RESOURCE_ORIGIN: at(10002)}, async url => {
      assert.equal(url.pathname, '/device_authorization');
      return cliResponse(deviceGrant(auth));
    }, {log: assert.fail, error: assert.fail}), {constructor: ObservedFault, status: 502});
});

test('unit: a token response with a missing cache policy produces an upstream fault', () => {
  const token = cliToken(generateKeyPairSync('ec', {namedCurve: 'P-256'}).privateKey);
  assert.throws(() => readToken(cliResponse(token, new Map([['cache-control', 'no-store']]))),
    {constructor: ObservedFault, status: 502});
});

for (const [label, text] of [
  ['invalid JSON', '{'],
  ['wrong schema', '{"access_token":null,"token_type":"Bearer","expires_in":30,"scope":"read:value"}'],
  ['invalid JWT', '{"access_token":"invalid","token_type":"Bearer","expires_in":30,"scope":"read:value"}'],
] as const) {
  test('unit: a token response with ' + label + ' produces an upstream fault', () => {
    assert.throws(() => readToken({status: 200, text, headers: tokenCache}),
      {constructor: ObservedFault, status: 502});
  });
}

for (const [label, value, expected] of [
  ['unknown OAuth code', {error: 'internal_error'}, {constructor: ObservedFault, status: 502}],
  ['malformed OAuth envelope', {error: ['access_denied']}, {constructor: ObservedFault, status: 502}],
  ['terminal OAuth denial', {error: 'access_denied'}, {constructor: Error, message: 'access_denied'}],
] as const) {
  test('unit: device classifies ' + label + ' before calling the resource', async t => {
    const auth = at(10001);
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    t.mock.method(monotonic, 'wait', async (ms: number) => { now += ms; });
    await assert.rejects(runDevice(new AbortController().signal,
      {AUTH_ORIGIN: auth, RESOURCE_ORIGIN: at(10002)}, async url => {
        if (url.pathname === '/device_authorization') return cliResponse(deviceGrant(auth), tokenCache);
        assert.equal(url.pathname, '/token');
        return {...cliResponse(value, tokenCache), status: 400};
      }, {log: assert.fail, error: () => {}}), expected);
  });
}

for (const [label, text] of [
  ['invalid JSON', '{'],
  ['wrong schema', '{"value":"unauthorized"}'],
] as const) {
  test('unit: resource response with ' + label + ' produces an upstream fault', async t => {
    const auth = at(10001);
    const resource = at(10002);
    const token = cliToken(generateKeyPairSync('ec', {namedCurve: 'P-256'}).privateKey);
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    t.mock.method(monotonic, 'wait', async (ms: number) => { now += ms; });
    await assert.rejects(runDevice(new AbortController().signal,
      {AUTH_ORIGIN: auth, RESOURCE_ORIGIN: resource}, async url => {
        if (url.pathname === '/device_authorization') return cliResponse(deviceGrant(auth), tokenCache);
        if (url.pathname === '/token') return cliResponse(token, tokenCache);
        assert.equal(url.href, resource + '/value');
        return {status: 200, text, headers: new Map()};
      }, {log: assert.fail, error: () => {}}), {constructor: ObservedFault, status: 502});
  });
}

for (const [label, text] of [
  ['invalid JSON', '{'],
  ['wrong schema', '{"state":"recorded","extra":true}'],
] as const) {
  test('unit: decision acknowledgment with ' + label + ' produces an upstream fault', async () => {
    await assert.rejects(runDecision(at(10001), cliCode, 'approve', new AbortController().signal, async url => {
      assert.equal(url.pathname, '/decision');
      return {status: 200, text, headers: new Map()};
    }, assert.fail), {constructor: ObservedFault, status: 502});
  });
}

for (const [endpoint, status, code, header, value, valid, message = code] of [
  ['/decision', 400, 'invalid_request', '', '', true],
  ['/decision', 400, 'invalid_user_code', '', '', true],
  ['/decision', 404, 'not_found', '', '', true],
  ['/decision', 405, 'method_not_allowed', 'allow', 'POST', true],
  ['/decision', 405, 'method_not_allowed', 'allow', 'GET', false],
  ['/decision', 408, 'timeout', '', '', true],
  ['/decision', 409, 'invalid_decision', '', '', true],
  ['/decision', 409, 'invalid_user_code', '', '', false],
  ['/decision', 409, 'invalid_decision', '', '', false, 'different'],
  ['/decision', 413, 'payload_too_large', '', '', true],
  ['/decision', 415, 'unsupported_media_type', '', '', true],
  ['/decision', 429, 'rate_limited', '', '', true],
  ['/decision', 500, 'internal_error', '', '', true],
  ['/value', 400, 'invalid_request', '', '', true],
  ['/value', 401, 'invalid_token', 'www-authenticate', 'Bearer error="invalid_token"', true],
  ['/value', 401, 'invalid_token', '', '', false],
  ['/value', 401, 'invalid_token', 'www-authenticate', 'Bearer error="insufficient_scope"', false],
  ['/value', 401, 'internal_error', 'www-authenticate', 'Bearer error="internal_error"', false],
  ['/value', 403, 'insufficient_scope', 'www-authenticate', 'Bearer error="insufficient_scope"', true],
  ['/value', 404, 'not_found', '', '', true],
  ['/value', 405, 'method_not_allowed', 'allow', 'GET', true],
  ['/value', 408, 'timeout', '', '', true],
  ['/value', 413, 'payload_too_large', '', '', true],
  ['/value', 500, 'internal_error', '', '', true],
] as const) {
  test(`unit: ${endpoint} classifies ${status} ${code} ${message} ${header} ${value} as ${valid ? 'terminal' : 'upstream failure'}`, async t => {
    const auth = at(10001);
    const resource = at(10002);
    const paths: string[] = [];
    const headers = new Map(header ? [[header, value]] : []);
    const send: typeof profileOutbound = async (url, options) => {
      paths.push(url.pathname);
      if (endpoint === '/value' && url.pathname === '/device_authorization') {
        assert.equal(url.href, auth + '/device_authorization');
        return cliResponse(deviceGrant(auth), tokenCache);
      }
      if (endpoint === '/value' && url.pathname === '/token') {
        assert.equal(url.href, auth + '/token');
        return cliResponse(cliToken(generateKeyPairSync('ec', {namedCurve: 'P-256'}).privateKey), tokenCache);
      }
      assert.equal(url.href, (endpoint === '/value' ? resource : auth) + endpoint);
      if (!options.statuses.includes(status)) throw new ObservedFault(502);
      return {...cliResponse({error: {code, message}}, headers), status};
    };
    const signal = new AbortController().signal;
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    t.mock.method(monotonic, 'wait', async (ms: number) => { now += ms; });
    const result = endpoint === '/decision'
      ? runDecision(auth, cliCode, 'approve', signal, send, assert.fail)
      : runDevice(signal, {AUTH_ORIGIN: auth, RESOURCE_ORIGIN: resource}, send, {log: assert.fail, error: () => {}});
    await assert.rejects(result, valid ? {constructor: Error, message: code} : {constructor: ObservedFault, status: 502});
    assert.deepEqual(paths, endpoint === '/value' ? ['/device_authorization', '/token', '/value'] : ['/decision']);
  });
}

for (const stop of ['cancellation', 'deadline'] as const) {
  test('unit: device suppresses the verification prompt after issuance join observes ' + stop, async t => {
    let now = 0;
    const signal = new AbortController();
    const auth = at(10001);
    const printed: string[] = [];
    const paths: string[] = [];
    t.mock.method(performance, 'now', () => now);
    const completed = runDevice(signal.signal, {AUTH_ORIGIN: auth, RESOURCE_ORIGIN: at(10002)},
      async (url, options) => {
        paths.push(url.pathname);
        assert.equal(url.pathname, '/device_authorization');
        assert.equal(options.end, 12000);
        // A timely issuance reached EOF, then the RPC joined its handles.
        if (stop === 'cancellation') signal.abort();
        else now = 12000;
        return cliResponse(deviceGrant(auth), tokenCache);
      }, {log: line => { printed.push(line); }, error: line => { printed.push(line); }});
    await assert.rejects(completed, stop === 'cancellation' ? {name: 'AbortError'} : /Device deadline/);
    assert.deepEqual(printed, []);
    assert.deepEqual(paths, ['/device_authorization']);
  });
}

for (const valid of [true, false]) {
  test('unit: resource 401 after local expiry is ' + (valid ? 'invalid_token' : 'an upstream fault'), async t => {
    const auth = at(10001);
    const resource = at(10002);
    const iat = 100;
    const token = cliToken(generateKeyPairSync('ec', {namedCurve: 'P-256'}).privateKey, iat);
    let elapsed = 0;
    let wall = iat * 1000;
    t.mock.method(Date, 'now', () => wall);
    t.mock.method(performance, 'now', () => elapsed);
    t.mock.method(monotonic, 'wait', async (ms: number) => { elapsed += ms; });
    await assert.rejects(runDevice(new AbortController().signal,
      {AUTH_ORIGIN: auth, RESOURCE_ORIGIN: resource}, async url => {
        if (url.pathname === '/device_authorization') return cliResponse(deviceGrant(auth), tokenCache);
        if (url.pathname === '/token') return cliResponse(token, tokenCache);
        assert.equal(url.href, resource + '/value');
        wall = (iat + 31) * 1000;
        const headers = new Map([['www-authenticate', 'Bearer error="invalid_token"']]);
        return {...cliResponse({error: {code: 'invalid_token', message: valid ? 'invalid_token' : 'wrong'}}, headers),
          status: 401};
      }, {log: assert.fail, error: () => {}}),
      valid ? {constructor: Error, message: 'invalid_token'} : {constructor: ObservedFault, status: 502});
  });
}

for (const outcome of ['timely EOF', 'expired token', 'cancellation']) {
  test('unit: device final output after cleanup handles ' + outcome, async t => {
    let now = 0;
    const iat = 100;
    const signal = new AbortController();
    const auth = at(10001);
    const resource = at(10002);
    const token = cliToken(generateKeyPairSync('ec', {namedCurve: 'P-256'}).privateKey, iat);
    const printed: string[] = [];
    let wall = iat * 1000;
    t.mock.method(Date, 'now', () => wall);
    t.mock.method(performance, 'now', () => now);
    t.mock.method(monotonic, 'wait', async (ms: number) => { now += ms; });
    const paths: string[] = [];
    const completed = runDevice(signal.signal, {AUTH_ORIGIN: auth, RESOURCE_ORIGIN: resource},
      async (url, options) => {
        paths.push(url.pathname);
        assert.equal(options.end, 12000);
        if (url.pathname === '/device_authorization') return cliResponse(deviceGrant(auth), tokenCache);
        if (url.pathname === '/token') return cliResponse(token, tokenCache);
        assert.equal(url.href, resource + '/value');
        assert.deepEqual(options.headers, {Authorization: 'Bearer ' + token.access_token});
        assert.ok(now < options.end);
        // A valid peer response reached EOF on time, then transport joined its handles.
        if (outcome === 'timely EOF') now = 12001;
        if (outcome === 'expired token') wall = (iat + 30) * 1000;
        if (outcome === 'cancellation') signal.abort();
        return cliResponse({value: 'authorized'});
      }, {log: (line: string) => { printed.push(line); }, error: () => {}});
    if (outcome === 'timely EOF') {
      await completed;
      assert.deepEqual(printed, ['{"value":"authorized"}']);
    } else {
      await assert.rejects(completed, /Access denied/);
      assert.deepEqual(printed, []);
    }
    assert.deepEqual(paths, ['/device_authorization', '/token', '/value']);
  });
}

test('unit: decision cancellation after a valid response suppresses success output', async () => {
  const abort = new AbortController();
  const printed: string[] = [];
  await assert.rejects(runDecision(at(10001), cliCode, 'approve', abort.signal, async (url, options) => {
    assert.equal(url.href, at(10001) + '/decision');
    assert.equal(options.body, '{"user_code":"ABCDEFGH","decision":"approve"}');
    abort.abort();
    return cliResponse({state: 'recorded'});
  }, (line: string) => { printed.push(line); }), {name: 'AbortError'});
  assert.deepEqual(printed, []);
});

const holdCliClose = ['--import', './test/hold-cli-close.mts'];
const closeHeld = 'fixture: final socket close held\n';
const firstSignalHandled = 'fixture: first signal handled\n';
const socketClosed = 'fixture: socket closed\n';

test('integration: repeated SIGTERM during issuance socket join suppresses the device verification prompt', async t => {
  const auth = await peer(t, (socket, input) => {
    assert.match(input, /^POST \/device_authorization /);
    return replyJson(socket, '200 OK', deviceGrant(at(socket.localPort ?? 0)), tokenCacheWire, true);
  });
  const resource = await peer(t, () => assert.fail('Cancelled CLI called the resource'));
  const cli = child(t, [...holdCliClose, 'device.mts'], {
    AUTH_ORIGIN: at(auth.port), RESOURCE_ORIGIN: at(resource.port), HOLD_CLI_CLOSE: 'issuance',
  });
  const issuanceHeld = 'fixture: issuance socket close held\n';
  await until(t, () => cli.stderr() === issuanceHeld);
  assert.ok(cli.signal(), 'Expected the device CLI to be joining its held issuance socket');
  await until(t, () => cli.stderr() === issuanceHeld + firstSignalHandled);
  assert.ok(cli.signal(), 'Expected to deliver a second SIGTERM while the socket close is held');
  assert.deepEqual(await cli.result(3000), {code: 1, stdout: '',
    stderr: issuanceHeld + firstSignalHandled + socketClosed + 'authorization_failed\n'});
  assert.equal(auth.requests(), 1);
  assert.equal(resource.requests(), 0);
  await until(t, () => auth.open() === 0 && resource.open() === 0);
});

test('integration: device prints success when framed EOF precedes the overall cutoff and socket close follows it', async t => {
  const key = generateKeyPairSync('ec', {namedCurve: 'P-256'}).privateKey;
  let token: ReturnType<typeof cliToken> | undefined;
  const auth = await peer(t, (socket, input) => {
    if (input.startsWith('POST /device_authorization ')) {
      return replyJson(socket, '200 OK', deviceGrant(at(socket.localPort ?? 0)), tokenCacheWire);
    }
    assert.match(input, /^POST \/token /);
    token = cliToken(key);
    return replyJson(socket, '200 OK', token, tokenCacheWire);
  });
  const resource = await peer(t, (socket, input) => {
    assert.match(input, /^GET \/value /);
    assert.ok(token);
    assert.ok(input.includes('\r\nAuthorization: Bearer ' + token.access_token + '\r\n'));
    return replyJson(socket, '200 OK', {value: 'authorized'}, '', true);
  });
  const cli = child(t, [...holdCliClose, 'device.mts'], {
    AUTH_ORIGIN: at(auth.port), RESOURCE_ORIGIN: at(resource.port), HOLD_CLI_CLOSE: 'device',
  });
  assert.deepEqual(await cli.result(5000), {code: 0, stdout: '{"value":"authorized"}\n',
    stderr: cliCode + ' ' + at(auth.port) + '/verify\n' + closeHeld});
  assert.equal(auth.requests(), 2);
  assert.equal(resource.requests(), 1);
  await until(t, () => auth.open() === 0 && resource.open() === 0);
});

test('integration: repeated decision SIGTERM during socket join suppresses acknowledgement of a committed approval', async t => {
  const {port} = await setup(t);
  const grant = await issue(t, port);
  const cli = child(t, [...holdCliClose, 'auth.mts', '--decision', at(port), grant.user, 'approve'], {
    HOLD_CLI_CLOSE: 'decision',
  });
  await until(t, () => cli.stderr() === closeHeld);
  assert.ok(cli.signal(), 'Expected the decision CLI to be joining its held socket');
  await until(t, () => cli.stderr() === closeHeld + firstSignalHandled);
  assert.ok(cli.signal(), 'Expected to deliver a second SIGTERM while the socket close is held');
  assert.deepEqual(await cli.result(3000), {code: 1, stdout: '',
    stderr: closeHeld + firstSignalHandled + socketClosed + 'auth_failed\n'});
  const opposite = await request(t, port, '/decision', {body: JSON.stringify({user_code: grant.user, decision: 'deny'})});
  assert.equal(opposite.status, 409);
  assert.deepEqual(opposite.value, {error: {code: 'invalid_decision', message: 'invalid_decision'}});
});
