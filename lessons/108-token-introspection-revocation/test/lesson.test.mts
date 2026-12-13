import {classifyIntrospection, upstreamError} from '../resource.mts';
import {Fault as ClassifiedFault} from '../transport.mts';
import {channel as observeChannel} from 'node:diagnostics_channel';
import {ClientRequest as ObservedClientRequest} from 'node:http';
import {Fault as ObservedFault, outbound as joinedOutbound, deadline as joinedDeadline} from '../transport.mts';
import {origin as checkedPeerOrigin} from '../contract.mts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { json, readForm, readIntrospection } from '../contract.mts';
import { basicMatches, loadCredential } from '../keys.mts';
import { installFirstRequestGate, Wire, framing } from '../transport.mts';
import { at, child, cleanup, cleanupStack, firstFailure, ownedWait, peer, raw, request, requireReaper, until } from './fixture.mts';
import { createCache, usable } from '../cache.mts';
import { openStore } from '../store.mts';
import { authorizedOutput, readIssuedToken } from '../run.mts';

const config = {clientId: 'demo-client', sub: 'demo-user', scope: 'read:value'};
const hash = (token: string) => createHash('sha256').update(token, 'ascii').digest('hex');

test('unit: cleanup awaits every release in reverse order and preserves the original failure', async () => {
  const stack = cleanupStack();
  const order: string[] = [];
  const original = new Error('async callback failed');
  const later = new Error('directory removal failed');
  stack.add(() => { order.push('directory'); throw later; });
  stack.add(async () => { await Promise.resolve(); order.push('peer'); throw original; });
  stack.add(() => { order.push('child'); });

  await assert.rejects(stack.close(), (error: unknown) =>
    error instanceof AggregateError && error.cause === original &&
    error.errors.length === 2 && error.errors[0] === original && error.errors[1] === later);
  assert.deepEqual(order, ['child', 'peer', 'directory']);
});

test('unit: cleanup seals the stack before draining and rejects late registrations', async () => {
  const stack = cleanupStack();
  let released = 0;
  stack.add(async () => {
    await Promise.resolve();
    assert.throws(() => stack.add(() => {}), /Fixture scope is closed/);
    released++;
  });
  await stack.close();
  assert.equal(released, 1);
  assert.throws(() => stack.add(() => {}), /Fixture scope is closed/);
});

test('unit: node:test timeout joins fixture waits before cleanup finishes', async t => {
  const fixture = new URL('./fixture.mts', import.meta.url).href;
  const result = await child(t, ['--test-reporter=tap', '--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import {test} from 'node:test';
    import {cleanup, ownedWait} from ${JSON.stringify(fixture)};

    let acquisitions = 0;
    let waitAborted = false;
    test('fixture cancellation probe', {timeout: 50}, async t => {
      cleanup(t, () => {
        assert.equal(waitAborted, true);
        assert.equal(acquisitions, 0);
        console.log('fixture cleanup drained');
      });
      try {
        await ownedWait(t, 10000);
        acquisitions++;
      } catch (error) {
        assert.equal(error.name, 'AbortError');
        waitAborted = true;
        throw error;
      }
    });
    process.once('beforeExit', () => console.log('fixture process drained', acquisitions));
  `], {NODE_TEST_CONTEXT: undefined}).result();
  assert.equal(result.code, 1);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /not ok 1 - fixture cancellation probe/);
  assert.match(result.stdout, /failureType: 'testTimeoutFailure'/);
  assert.match(result.stdout, /error: 'test timed out after 50ms'/);
  assert.match(result.stdout, /^fixture cleanup drained$/m);
  assert.match(result.stdout, /^fixture process drained 0$/m);
});

test('unit: the receive deadline is exactly 500 ms from header dispatch', () => {
  assert.equal(joinedDeadline(Infinity, 1234.5), 1734.5);
});

test('unit: dispatch cutoff and live expiry bound a delayed positive reply', () => {
  const entry = {deadline: 200, exp: 30};
  assert.equal(usable(entry, 199, 29), true);
  assert.equal(usable(entry, 200, 29), false);
  assert.equal(usable(entry, 201, 29), false);
  assert.equal(usable(entry, 199, 30), false);
});

test('unit: admission preserves all eight live tokens and prunes expired rows', async t => {
  const directory = await temporaryDirectory(t, 'lesson108-prune-');
  const path = join(directory, 'tokens.db');
  const store = openStore(DatabaseSync, path, config);
  try {
    const issued = Array.from({length: 8}, () => store.issue(100));
    assert.equal(issued.filter(Boolean).length, 8);
    assert.equal(store.issue(101), undefined);
    for (const result of issued) {
      assert.ok(result);
      assert.equal(store.introspect(result.token, 101), undefined);
      assert.deepEqual(store.introspect(hash(result.token), 101), {...config, exp: 130});
    }
    const replacement = store.issue(130);
    assert.ok(replacement);
    assertTokenRow(path, replacement.token, 160);
    for (const result of issued) {
      assert.ok(result);
      assert.equal(store.introspect(hash(result.token), 130), undefined);
    }
  } finally { store.close(); }
});

test('unit: only the owner can delete a token and the deletion takes effect immediately', () => {
  const store = openStore(DatabaseSync, ':memory:', config);
  try {
    const result = store.issue(100);
    assert.ok(result);
    const digest = hash(result.token);
    store.revoke(digest, 'resource-demo');
    assert.ok(store.introspect(digest, 101));
    store.revoke(digest, 'demo-client');
    assert.equal(store.introspect(digest, 101), undefined);
  } finally { store.close(); }
});

function assertTokenRow(path: string, token: string, exp: number) {
  const audit = new DatabaseSync(path, {readOnly: true});
  try {
    assert.deepEqual(audit.prepare('PRAGMA table_info(tokens)').all().map(row => row.name),
      ['digest', 'client_id', 'sub', 'scope', 'exp']);
    assert.deepEqual(audit.prepare('SELECT * FROM tokens').all().map(row => ({...row})), [
      {digest: hash(token), client_id: 'demo-client', sub: 'demo-user', scope: 'read:value', exp},
    ]);
  } finally { audit.close(); }
}

test('unit: SQLite persists exactly the token digest and authorization metadata', async t => {
  const directory = await temporaryDirectory(t, 'lesson108-token-audit-');
  const path = join(directory, 'tokens.db');
  const store = openStore(DatabaseSync, path, config);
  try {
    const issued = store.issue(100);
    assert.ok(issued);
    assertTokenRow(path, issued.token, 130);
  } finally { store.close(); }
});

function assertTokenDeleted(path: string, digest: string) {
  const audit = new DatabaseSync(path, {readOnly: true});
  try {
    assert.equal(audit.prepare('SELECT digest FROM tokens WHERE digest = ?').get(digest), undefined);
  } finally { audit.close(); }
}

test('unit: committed revoke remains visible to a second store handle and after reopen', async t => {
  const directory = await temporaryDirectory(t, 'lesson108-store-');
  const path = join(directory, 'tokens.db');
  let revokedDigest: string;
  {
    const first = openStore(DatabaseSync, path, config);
    try {
      const second = openStore(DatabaseSync, path, config);
      try {
        const issued = first.issue(100);
        assert.ok(issued);
        const digest = hash(issued.token);
        assert.deepEqual(second.introspect(digest, 101), {...config, exp: 130});
        second.revoke(digest, 'demo-client');
        assertTokenDeleted(path, digest);
        assert.equal(first.introspect(digest, 101), undefined);
        assert.ok(first.issue(102));
        assert.equal(second.introspect(digest, 102), undefined);
        revokedDigest = digest;
      } finally { second.close(); }
    } finally { first.close(); }
  }
  const reopened = openStore(DatabaseSync, path, config);
  try {
    assert.equal(reopened.introspect(revokedDigest, 102), undefined);
    assertTokenDeleted(path, revokedDigest);
  } finally { reopened.close(); }
});

test('unit: late or expired replies cannot publish and LRU evicts the least recently used digest', () => {
  let mono = 180;
  let wall = 29;
  const clock = {mono: () => mono, wall: () => wall};
  const cache = createCache(200, clock);
  const keys = Array.from({length: 9}, (_, index) => hash(String(index)));
  for (const key of keys.slice(0, 8)) assert.equal(cache.publish(key, 30, 0), true);
  const [first, second] = keys;
  const ninth = keys[8];
  assert.ok(first && second && ninth);
  assert.ok(cache.get(first, 190, 29));
  mono = 198;
  assert.equal(cache.publish(ninth, 30, 0), true);
  assert.equal(cache.get(second, 199, 29), undefined);
  assert.ok(cache.get(first, 199, 29));
  mono = 200;
  assert.equal(cache.publish(first, 31, 0), false);
  assert.equal(cache.get(first, 200, 29), undefined);
  mono = 201;
  wall = 30;
  assert.equal(cache.publish(first, 30, 10), false);
  assert.equal(cache.get(first, 202, 30), undefined);
  const disabled = createCache(0, clock);
  mono = 199;
  wall = 29;
  assert.equal(disabled.publish(first, 30, 0), true);
  assert.equal(disabled.get(first, 199, 29), undefined);
});

test('unit: publication rejects a reply when reading expiry reaches the RPC cutoff', () => {
  let mono = 199;
  const clock = {
    mono: () => mono,
    wall: () => { mono = 200; return 29; },
  };
  const cache = createCache(200, clock);
  const digest = hash('cutoff');
  assert.equal(cache.publish(digest, 30, 0), false);
  assert.equal(cache.get(digest, 199, 29), undefined);
});

test('unit: Basic compares only canonical bytes for the role', () => {
  const credential = Buffer.from('demo-client:local-fixture');
  const basic = credential.toString('base64');
  assert.equal(basicMatches('basic ' + basic, credential), true);
  for (const wrong of [undefined, 'Basic ' + basic + '=', 'Bearer ' + basic,
    'Basic ' + Buffer.from('demo-client:bad-fixture!!').toString('base64'),
    'Basic ' + Buffer.from('resource-demo:local-fixture').toString('base64')]) {
    assert.equal(basicMatches(wrong, credential), false);
  }
});

test('unit: form rejects malformed escapes and duplicate decoded keys', () => {
  assert.equal(readForm('token=%2B%26&token_type_hint=anything+here'), '+&');
  for (const invalid of ['token=x&%74oken=x', 'token=x&extra=x', 'token=%', 'token=%FF',
    'token_type_hint=x', 'token=', 'token=x&token_type_hint=%ED%A0%80', 'token=' + 'a'.repeat(257)]) {
    assert.throws(() => readForm(invalid));
  }
});

const active = {active: true, client_id: 'demo-client', sub: 'demo-user',
  scope: 'read:value', aud: 'urn:lesson:108:resource', exp: 2000000000};

test('unit: introspection admits only exact active and inactive envelopes', () => {
  assert.deepEqual(readIntrospection(JSON.stringify(active)), {exp: 2000000000});
  assert.equal(readIntrospection('{"active":false}'), undefined);
  for (const wrong of [null, [], true, {active: false, exp: 30}, {...active, aud: 'other'},
    {...active, sub: 'other'}, {...active, client_id: 'other'}, {...active, scope: 'read:value write:value'},
    {...active, exp: '2000000000'}, {...active, exp: -1}, {...active, exp: 1.5}]) {
    assert.throws(() => readIntrospection(JSON.stringify(wrong)));
  }
  assert.throws(() => readIntrospection(String.raw`{"active":false,"\u0061ctive":false}`));
});

const introspectionHeaders = new Map([['cache-control', 'no-store'], ['pragma', 'no-cache']]);

test('unit: timely inactive introspection survives cleanup past the RPC cutoff', () => {
  const peer = {status: 200, headers: introspectionHeaders, text: '{"active":false}'};
  assert.equal(classifyIntrospection(peer, 200, () => 550), undefined);
});

test('unit: timely invalid introspection remains a peer failure after the RPC cutoff', () => {
  for (const [text, headers] of [
    ['{"active":', introspectionHeaders],
    ['{"active":false,"sub":"demo-user"}', introspectionHeaders],
    ['{"active":false}', new Map<string, string>()],
  ] as const) {
    const peer = {status: 200, headers, text};
    assert.throws(() => classifyIntrospection(peer, -1, () => 550), (error: unknown) => {
      assert.deepEqual(upstreamError(error, -1), {status: 502, code: 'upstream_failure'});
      return true;
    });
  }
});

test('unit: timely active introspection still requires a fresh authorization cutoff', () => {
  const peer = {status: 200, headers: introspectionHeaders, text: JSON.stringify(active)};
  assert.deepEqual(classifyIntrospection(peer, 200, () => 199), {exp: 2000000000});
  for (const now of [200, 550]) {
    assert.throws(() => classifyIntrospection(peer, 200, () => now), {status: 504});
  }
});

test('unit: introspection rejects fractional wire expiry even when JSON rounds it to an integer', () => {
  const reply = '{"active":true,"client_id":"demo-client","sub":"demo-user","scope":"read:value","aud":"urn:lesson:108:resource","exp":';
  assert.throws(() => readIntrospection(reply + '2000000000.00000001}'));
  assert.throws(() => readIntrospection(reply + '2000000000.5}'));
});

function fixtureDatabase(t: TestContext, path: string, readOnly = false) {
  let db: DatabaseSync | undefined;
  function close() {
    db?.close();
    db = undefined;
  }
  cleanup(t, close);
  db = new DatabaseSync(path, {readOnly});
  return {db, close};
}

async function temporaryDirectory(t: TestContext, prefix: string) {
  let directory: Promise<string> | undefined;
  cleanup(t, async () => {
    const path = await directory?.catch(() => undefined);
    if (path !== undefined) await rm(path, {recursive: true, force: true});
  });
  directory = mkdtemp(join(tmpdir(), prefix));
  const path = await directory;
  t.signal.throwIfAborted();
  return path;
}

async function initialized(t: TestContext) {
  const directory = await temporaryDirectory(t, 'lesson108-');
  const KEY_DIR = join(directory, 'keys');
  const DB_PATH = join(KEY_DIR, 'tokens.db');
  assert.deepEqual(await child(t, ['auth.mts', '--init', KEY_DIR]).result(),
    {code: 0, stdout: '', stderr: ''});
  return {KEY_DIR, DB_PATH, DEMO_CONTROL: '1'};
}

function formRequest(t: TestContext, port: number, path: string, authorization: string | undefined, body: string) {
  return request(t, port, path, {body, type: 'application/x-www-form-urlencoded;charset=utf-8', authorization});
}

function basic(directory: string, role: 'demo-client' | 'resource-demo') {
  return 'Basic ' + loadCredential(directory, role).toString('base64');
}

function noCache(result: Awaited<ReturnType<typeof request>>) {
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(result.headers.get('pragma'), 'no-cache');
}

async function issue(t: TestContext, auth: number): Promise<string> {
  const result = await request(t, auth, '/issue', {body: '{}'});
  assert.equal(result.status, 200);
  noCache(result);
  const value = result.value;
  assert.ok(typeof value === 'object' && value !== null && 'access_token' in value && typeof value.access_token === 'string');
  assert.match(value.access_token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(value, {access_token: value.access_token, token_type: 'Bearer', expires_in: 30, scope: 'read:value'});
  return value.access_token;
}

function wire(body: string | Buffer, status = '200 OK', extra = '', version = '1.1'): Buffer {
  return Buffer.concat([
    Buffer.from(`HTTP/${version} ${status}\r\nContent-Type: application/json;charset=utf-8\r\nCache-Control: no-store\r\nPragma: no-cache\r\nContent-Length: ${Buffer.byteLength(body)}\r\n${extra}\r\n`),
    Buffer.from(body),
  ]);
}

test('integration: all modules import silently under invalid configuration', async t => {
  const modules = ['auth', 'resource', 'run', 'keys', 'transport', 'contract', 'cache', 'store'];
  const proc = child(t, ['--input-type=module', '-e',
    modules.map(name => `await import("./${name}.mts");`).join('')],
  {PORT: 'invalid', KEY_DIR: '/missing', DB_PATH: ':memory:', AUTH_ORIGIN: 'invalid', RESOURCE_ORIGIN: 'invalid', CACHE_MS: 'invalid'});
  assert.deepEqual(await proc.result(), {code: 0, stdout: '', stderr: ''});
});

test('integration: a hanging child result times out and joins the child', async t => {
  const proc = child(t, ['-e', 'setInterval(() => {}, 1000)']);
  await assert.rejects(proc.result(200), /Child result exceeded test deadline/);
  assert.equal((await proc.result()).code, null);
});

test('integration: child deadline reclaims pipes inherited by a descendant', async t => {
  requireReaper();
  const proc = child(t, ['--input-type=module', '-e', `
    import {spawn} from 'node:child_process';
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], {stdio: 'inherit'}).unref();
    console.log('READY fixture 1');
    setInterval(() => {}, 1000);
  `]);
  await proc.port('fixture');
  const start = performance.now();
  await assert.rejects(proc.result(30), /Child result exceeded test deadline/);
  assert.ok(performance.now() - start < 2000, 'Inherited pipes delayed deadline cleanup');
  assert.equal((await proc.result()).code, null);
});

test('integration: private initializer survives restrictive umask and runtime rejects SQLite special paths', async t => {
  const root = await temporaryDirectory(t, 'lesson108-umask-');
  const KEY_DIR = join(root, 'keys');
  assert.deepEqual(await child(t, ['--import', 'data:text/javascript,process.umask(0o777)',
    'auth.mts', '--init', KEY_DIR]).result(), {code: 0, stdout: '', stderr: ''});
  assert.equal(loadCredential(KEY_DIR, 'demo-client').length, 55);
  assert.equal(loadCredential(KEY_DIR, 'resource-demo').length, 57);
  for (const DB_PATH of [':memory:', 'file::memory:']) {
    assert.deepEqual(await child(t, ['auth.mts'], {KEY_DIR, DB_PATH}).result(),
      {code: 1, stdout: '', stderr: 'auth_startup_failed\n'});
  }
});

test('integration: role binding, indistinguishable unknown revoke, durable restart and two writers', async t => {
  const env = await initialized(t);
  const first = child(t, ['auth.mts'], env);
  const auth = await first.port('auth');
  const second = child(t, ['auth.mts'], env);
  const other = await second.port('auth');
  const token = await issue(t, auth);
  const subject = 'token=' + token;
  const inspect = basic(env.KEY_DIR, 'resource-demo');
  const revoke = basic(env.KEY_DIR, 'demo-client');
  for (const wrong of [inspect, undefined, 'Basic YQ==']) {
    const rejected = await formRequest(t, auth, '/revoke', wrong, subject);
    assert.equal(rejected.status, 401);
    assert.deepEqual(rejected.value, {error: 'invalid_client'});
    assert.equal(rejected.headers.get('www-authenticate'), 'Basic realm="lesson-108"');
    noCache(rejected);
  }
  const wrongRole = await formRequest(t, other, '/introspect', revoke, subject);
  assert.equal(wrongRole.status, 401);
  assert.deepEqual(wrongRole.value, {error: 'invalid_client'});
  assert.equal(wrongRole.headers.get('www-authenticate'), 'Basic realm="lesson-108"');
  noCache(wrongRole);

  const good = await formRequest(t, other, '/introspect', inspect, subject + '&token_type_hint=refresh_token');
  assert.equal(good.status, 200);
  const record = readIntrospection(JSON.stringify(good.value));
  assert.ok(record);
  noCache(good);
  assertTokenRow(env.DB_PATH, token, record.exp);
  for (const body of [subject + '&token_type_hint=unknown', 'token=never-issued', subject]) {
    const result = await formRequest(t, auth, '/revoke', revoke, body);
    assert.equal(result.status, 200);
    assert.equal(result.value, undefined);
    assert.equal(result.headers.get('content-length'), '0');
    noCache(result);
  }
  const stillLive = await issue(t, other);
  assert.deepEqual((await formRequest(t, other, '/introspect', inspect, subject)).value, {active: false});
  await first.stop();
  await second.stop();
  const restarted = await child(t, ['auth.mts'], env).port('auth');
  assert.deepEqual((await formRequest(t, restarted, '/introspect', inspect, subject)).value, {active: false});
  const liveReply = await formRequest(t, restarted, '/introspect', inspect, 'token=' + stillLive);
  assert.ok(readIntrospection(JSON.stringify(liveReply.value)));
});

test('integration: independent auth, resource and CLI complete the protected flow', async t => {
  const env = await initialized(t);
  const auth = await child(t, ['auth.mts'], env).port('auth');
  const AUTH_ORIGIN = at(auth);
  const resource = await child(t, ['resource.mts'], {...env, AUTH_ORIGIN, CACHE_MS: '0'}).port('resource');
  const result = await child(t, ['run.mts'], {AUTH_ORIGIN, RESOURCE_ORIGIN: at(resource)}).result();
  assert.deepEqual(result, {code: 0, stdout: '{"value":"authorized"}\n', stderr: ''});
  const token = await issue(t, auth);
  assert.equal((await request(t, resource, '/value', {token})).status, 200);
  assert.equal((await formRequest(t, auth, '/revoke', basic(env.KEY_DIR, 'demo-client'), 'token=' + token)).status, 200);
  for (const input of [token, 'unknown', undefined]) {
    const result = await request(t, resource, '/value', {token: input});
    assert.equal(result.status, 401);
    assert.deepEqual(result.value, {error: {code: 'invalid_token', message: 'invalid_token'}});
    assert.equal(result.headers.get('www-authenticate'), 'Bearer error="invalid_token"');
  }
});

test('integration: issuance capacity and storage failures have distinct contracts', async t => {
  const env = await initialized(t);
  const auth = await child(t, ['auth.mts'], env).port('auth');
  const existing = [];
  for (let i = 0; i < 8; i++) existing.push(await issue(t, auth));
  const ninth = await request(t, auth, '/issue', {body: '{}'});
  assert.equal(ninth.status, 503);
  assert.deepEqual(ninth.value, {error: {code: 'busy', message: 'busy'}});
  noCache(ninth);
  const credential = basic(env.KEY_DIR, 'resource-demo');
  for (const token of existing) {
    assert.ok(readIntrospection(JSON.stringify((await formRequest(t, auth, '/introspect', credential, 'token=' + token)).value)));
  }
  const {db: lock, close: closeLock} = fixtureDatabase(t, env.DB_PATH);
  try {
    lock.exec('BEGIN IMMEDIATE');
    const failed = await formRequest(t, auth, '/revoke', basic(env.KEY_DIR, 'demo-client'), 'token=' + existing[0]);
    assert.equal(failed.status, 500);
    assert.deepEqual(failed.value, {error: 'server_error'});
    noCache(failed);
    const failedIssue = await request(t, auth, '/issue', {body: '{}'});
    assert.equal(failedIssue.status, 500);
    assert.deepEqual(failedIssue.value, {error: {code: 'internal_error', message: 'internal_error'}});
    noCache(failedIssue);
  } finally { closeLock(); }
  assert.ok(readIntrospection(JSON.stringify((await formRequest(t, auth, '/introspect', credential, 'token=' + existing[0])).value)));
});

test('integration: revoke rolls back when a reader blocks COMMIT and can be retried', async t => {
  const env = await initialized(t);
  const service = child(t, ['auth.mts'], env);
  const auth = await service.port('auth');
  const token = await issue(t, auth);
  const digest = hash(token);
  const form = 'token=' + token;
  const revoke = basic(env.KEY_DIR, 'demo-client');
  const inspect = basic(env.KEY_DIR, 'resource-demo');
  const {db: reader, close: closeReader} = fixtureDatabase(t, env.DB_PATH, true);
  try {
    assert.equal(reader.prepare('PRAGMA journal_mode').get()?.journal_mode, 'delete');
    reader.exec('BEGIN DEFERRED');
    assert.equal(reader.prepare('SELECT digest FROM tokens').get()?.digest, digest);

    // This reader permits BEGIN IMMEDIATE and DELETE, but prevents the writer's commit.
    const failed = await formRequest(t, auth, '/revoke', revoke, form);
    assert.equal(failed.status, 500);
    assert.deepEqual(failed.value, {error: 'server_error'});
    noCache(failed);

    const reopened = new DatabaseSync(env.DB_PATH, {readOnly: true});
    try {
      assert.equal(reopened.prepare('SELECT digest FROM tokens').get()?.digest, digest);
    } finally { reopened.close(); }
    const restored = await formRequest(t, auth, '/introspect', inspect, form);
    assert.equal(restored.status, 200);
    assert.ok(readIntrospection(JSON.stringify(restored.value)));
    reader.exec('ROLLBACK');
  } finally { closeReader(); }

  const retried = await formRequest(t, auth, '/revoke', revoke, form);
  assert.equal(retried.status, 200);
  assert.equal(retried.value, undefined);
  noCache(retried);
  assert.deepEqual((await formRequest(t, auth, '/introspect', inspect, form)).value, {active: false});
});

test('integration: peer cleanup reports the scheduled callback error after releasing sockets and timers', async t => {
  const original = new Error('delayed fixture callback failed');
  let lateCallbackRan = false;
  const upstream = await peer(t, (_socket, _input, later) => {
    later(100, () => { lateCallbackRan = true; });
    later(0, () => { throw original; });
  });

  await raw(t, upstream.port, 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n').done;
  await assert.rejects(upstream.close(), (error: unknown) => {
    assert.equal(upstream.open(), 0);
    return error === original;
  });
  await ownedWait(t, 120);
  assert.equal(lateCallbackRan, false);
});

test('integration: cache hit avoids the peer, delayed replies cannot extend dispatch validity', async t => {
  const env = await initialized(t);
  const credential = basic(env.KEY_DIR, 'resource-demo');
  const upstream = await peer(t, (socket, request, later) => {
    assert.match(request, /^POST \/introspect HTTP\/1\.1\r\n/);
    assert.ok(request.includes('Authorization: ' + credential + '\r\n'));
    assert.ok(request.endsWith('token=opaque'));
    later(110, () => { socket.end(wire(JSON.stringify(active))); });
  });
  const port = await child(t, ['resource.mts'], {...env, AUTH_ORIGIN: at(upstream.port)}).port('resource');
  assert.equal((await request(t, port, '/value', {token: 'opaque'})).status, 200);
  assert.equal((await request(t, port, '/value', {token: 'opaque'})).status, 200);
  assert.equal(upstream.requests(), 1);
  await ownedWait(t, 120);
  assert.equal((await request(t, port, '/value', {token: 'opaque'})).status, 200);
  assert.equal(upstream.requests(), 2);
});

test('integration: inactive introspection does not suppress the next lookup with caching enabled', async t => {
  const env = await initialized(t);
  let reply = wire('{"active":false}');
  const upstream = await peer(t, socket => { socket.end(reply); });
  const port = await child(t, ['resource.mts'], {...env, AUTH_ORIGIN: at(upstream.port), CACHE_MS: '200'}).port('resource');
  const options = {token: 'opaque'};
  const before = upstream.requests();

  const denied = await request(t, port, '/value', options);
  reply = wire(JSON.stringify(active));
  const allowed = await request(t, port, '/value', options);

  assert.equal(denied.status, 401);
  assert.deepEqual(denied.value, {error: {code: 'invalid_token', message: 'invalid_token'}});
  assert.equal(allowed.status, 200);
  assert.deepEqual(allowed.value, {value: 'authorized'});
  assert.equal(upstream.requests(), before + 2);
});

test('integration: failed refresh cannot extend an expired positive cache entry', async t => {
  const env = await initialized(t);
  let reply = wire(JSON.stringify(active));
  const upstream = await peer(t, socket => { socket.end(reply); });
  const port = await child(t, ['resource.mts'], {...env, AUTH_ORIGIN: at(upstream.port)}).port('resource');
  const options = {token: 'opaque'};
  assert.equal((await request(t, port, '/value', options)).status, 200);
  assert.equal(upstream.requests(), 1);

  await ownedWait(t, 220);
  reply = wire('{"error":"server_error"}', '500 Internal Server Error');
  const failed = await request(t, port, '/value', options);
  assert.equal(failed.status, 502);
  assert.deepEqual(failed.value, {error: {code: 'upstream_failure', message: 'upstream_failure'}});
  assert.equal(upstream.requests(), 2);

  reply = wire('{"active":false}');
  const denied = await request(t, port, '/value', options);
  assert.equal(denied.status, 401);
  assert.deepEqual(denied.value, {error: {code: 'invalid_token', message: 'invalid_token'}});
  assert.equal(upstream.requests(), 3);
});

test('integration: dead auth after cache cutoff fails closed', async t => {
  const env = await initialized(t);
  const auth = child(t, ['auth.mts'], env);
  const authPort = await auth.port('auth');
  const token = await issue(t, authPort);
  const port = await child(t, ['resource.mts'], {...env, AUTH_ORIGIN: at(authPort)}).port('resource');
  assert.equal((await request(t, port, '/value', {token})).status, 200);
  await auth.stop();
  await ownedWait(t, 220);
  const denied = await request(t, port, '/value', {token});
  assert.equal(denied.status, 502);
  assert.deepEqual(denied.value, {error: {code: 'upstream_failure', message: 'upstream_failure'}});
});

test('integration: invalid active or inactive claims and framing never authorize or follow redirects', async t => {
  const env = await initialized(t);
  const destination = await peer(t, socket => { socket.end(wire(JSON.stringify(active))); });
  let reply = wire('{}');
  const upstream = await peer(t, socket => { socket.write(reply); }, {expectCancellationReset: true});
  const port = await child(t, ['resource.mts'], {...env, AUTH_ORIGIN: at(upstream.port), CACHE_MS: '0'}).port('resource');
  const body = JSON.stringify(active);
  for (const invalid of [
    wire(JSON.stringify({...active, extra: 'unexpected'})),
    wire('{"active":false,"sub":"demo-user"}'), wire(JSON.stringify({...active, aud: 'urn:other'})),
    wire(JSON.stringify({...active, scope: 'read:value-more'})), wire('[]'),
    wire(Buffer.concat([Buffer.from('{"active":false,"'), Buffer.from([0xff]), Buffer.from('":0}')])),
    Buffer.concat([wire(body), wire(body)]),
    wire(body, '421 Misdirected Request'), wire(body, '200 OK', '', '1.0'),
    wire(body, '302 Found', 'Location: ' + at(destination.port) + '/capture\r\n'),
    wire(body, '200 OK', 'cOnTeNt-TyPe: application/json;charset=utf-8\r\n'),
    wire(body, '200 OK', 'Content-Encoding: identity\r\n'),
    wire(body, '200 OK', 'Transfer-Encoding: chunked\r\n'),
    wire(body, '200 OK', 'Connection: close;bad\r\n'),
    Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\n'),
  ]) {
    reply = invalid;
    assert.equal((await request(t, port, '/value', {token: 'opaque'})).status, 502);
    assert.equal(destination.requests(), 0);
  }
  for (const inactive of ['{"active":false}', JSON.stringify({...active, exp: Math.floor(Date.now() / 1000)})]) {
    reply = wire(inactive);
    assert.equal((await request(t, port, '/value', {token: 'opaque'})).status, 401);
  }
  for (const [size, status] of [[8192, 200], [8193, 502]] as const) {
    const padded = body.padEnd(size);
    assert.deepEqual(json(padded), active);
    reply = wire(padded);
    assert.equal((await request(t, port, '/value', {token: 'opaque'})).status, status);
  }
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

test('unit: peer framing yields decoded payload at zero chunk without TCP EOF', () => {
  const wire = new Wire();
  wire.push(Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\t\r\n\r\n1\r\n{'));
  wire.begin('chunked');
  assert.equal(wire.responsePayload, undefined);
  wire.push(Buffer.from('\r\n1\r\n}\r\n0\r\n\r\n'));
  assert.deepEqual(wire.responsePayload, Buffer.from('{}'));
  wire.push(Buffer.from('extra'));
  assert.equal(wire.responsePayload, undefined);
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

test('unit: request observation adapts transfer-coding OWS across every header split', () => {
  const start = 'POST /issue HTTP/1.1\r\nX-Opaque: \xff\t\r\n';
  const end = '\r\n\r\n3\r\n{\t}\r\n0\r\n\r\nGET / HTTP/1.1\r\nTransfer-Encoding: chunked\t\r\n\r\n';
  const original = Buffer.from(start + 'tRaNsFeR-EnCoDiNg:\tchunked\t' + end, 'latin1');
  const expected = Buffer.from(start + 'tRaNsFeR-EnCoDiNg: chunked ' + end, 'latin1');

  for (let split = 0; split <= original.length; split++) {
    const wire = new Wire('request');
    const bytes = Buffer.from(original);
    wire.push(bytes.subarray(0, split));
    wire.push(bytes.subarray(split));
    assert.ok(wire.headValid);
    assert.deepEqual(bytes, expected, 'split at byte ' + split);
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

test('integration: a later parser failure preserves the pending first response', async t => {
  const env = await initialized(t);
  const token = 'opaque';
  const upstream = await peer(t, (socket, _input, later) => {
    later(100, () => { socket.end(wire(JSON.stringify(active))); });
  });
  const port = await child(t, ['resource.mts'], {...env, AUTH_ORIGIN: at(upstream.port), CACHE_MS: '0'}).port('resource');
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

test('integration: peer header limit and chunked EOF apply while TCP stays open', async t => {
  const env = await initialized(t);
  const token = 'opaque';
  const body = JSON.stringify(active);
  const head = 'HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\nTransfer-Encoding: chunked\r\nCache-Control: no-store\r\nPragma: no-cache\r\nX-Padding: ';
  const suffix = 'z\r\n\r\n';
  const chunked = Array.from(body, char => '1\r\n' + char + '\r\n').join('') + '0\r\n\r\n';
  let reply = '';
  const upstream = await peer(t, socket => { socket.write(reply); });
  const port = await child(t, ['resource.mts'], {...env, AUTH_ORIGIN: at(upstream.port), CACHE_MS: '0'}).port('resource');
  for (const [bytes, status] of [[8192, 200], [8193, 502]] as const) {
    reply = head + ' '.repeat(bytes - head.length - suffix.length) + suffix + chunked;
    assert.equal((await request(t, port, '/value', {token})).status, status);
  }
  const tabHead = head.replace('chunked\r\n', 'chunked\t\r\n');
  reply = tabHead + suffix + chunked;
  const valid = await request(t, port, '/value', {token});
  assert.equal(valid.status, 200);
  assert.deepEqual(valid.value, {value: 'authorized'});
  reply = tabHead + suffix + chunked + 'extra';
  assert.equal((await request(t, port, '/value', {token})).status, 502);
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
  const env = await initialized(t);
  const token = 'opaque';
  const body = JSON.stringify(active);
  const upstream = await peer(t, socket => { socket.end(wire(body)); });
  const port = await child(t, ['resource.mts'], {...env, AUTH_ORIGIN: at(upstream.port), CACHE_MS: '0'}).port('resource');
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
  const env = await initialized(t);
  const token = 'opaque';
  const body = JSON.stringify(active);
  const firstByte = wire(body).subarray(0, -1);
  const upstream = await peer(t, socket => { socket.write(firstByte); }, {expectCancellationReset: true});
  const service = child(t, ['resource.mts'], {...env, AUTH_ORIGIN: at(upstream.port), CACHE_MS: '0'});
  const port = await service.port('resource');
  assert.equal((await request(t, port, '/value', {token})).status, 504);
  await until(t, () => upstream.open() === 0);
  const inbound = 'GET /value HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nAuthorization: Bearer ' + token + '\r\n\r\n';
  const heldDeadline = performance.now() + 200;
  const beforeHeldDeadline = async (predicate: () => boolean) => {
    await until(t, predicate, heldDeadline - performance.now());
    assert.ok(performance.now() < heldDeadline, 'Held request deadline elapsed');
  };
  const held = Array.from({length: 8}, () => raw(t, port, inbound));
  await beforeHeldDeadline(() => upstream.requests() === 9 && upstream.open() === 8);
  assert.equal((await request(t, port, '/value', {token})).status, 503);
  assert.equal(upstream.requests(), 9);
  const first = held[0];
  assert.ok(first);
  first.socket.resetAndDestroy();
  await first.done;
  await beforeHeldDeadline(() => upstream.open() === 7);
  const replacement = raw(t, port, inbound);
  await beforeHeldDeadline(() => upstream.requests() === 10 && upstream.open() === 8);
  await service.stop();
  await Promise.all([...held, replacement].map(client => client.done));
  await until(t, () => upstream.open() === 0);
});

test('integration: chunked request with trailing HTAB reaches body EOF', async t => {
  const env = await initialized(t);
  const port = await child(t, ['auth.mts'], env).port('auth');
  const head = 'POST /issue HTTP/1.1\r\nHost: 127.0.0.1:' + port +
    '\r\nTransfer-Encoding: chunked\t\r\nContent-Type: application/json\r\n\r\n';
  assert.match(await raw(t, port, head + '2\r\n{}\r\n0\r\n\r\n').done, /^HTTP\/1\.1 200 /);
  for (const invalid of ['1\r\n{\r\n0\r\n\r\n', '2;extension=x\r\n{}\r\n0\r\n\r\n']) {
    assert.match(await raw(t, port, head + invalid).done, /^HTTP\/1\.1 400 /);
  }
});

test('integration: request body caps count decoded chunks and leave pipelined bytes outside the body', async t => {
  const env = await initialized(t);
  const port = await child(t, ['auth.mts'], env).port('auth');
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
  const connect = 'CONNECT 127.0.0.1:80 HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\n\r\n';
  const [connectHead, connectBody] = (await raw(t, port, connect).done).split('\r\n\r\n');
  assert.match(connectHead ?? '', /^HTTP\/1\.1 400 /);
  assert.deepEqual(json(connectBody ?? ''), {error: {code: 'invalid_request', message: 'invalid_request'}});
  assert.match(await raw(t, port, head + '2\r\n{}\r\n0\r\n\r\n' + connect, true).done, /^HTTP\/1\.1 200 /);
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
  const start = performance.now();
  const paced = raw(t, port, head + '1\r\n{\r\n');
  let writes = 0;
  let timer: NodeJS.Timeout | undefined;
  cleanup(t, () => clearInterval(timer));
  timer = setInterval(() => {
    writes++;
    paced.socket.write(writes === 8 ? '1\r\n}\r\n0\r\n\r\n' : '1\r\n \r\n');
    if (writes === 8) clearInterval(timer);
  }, 90);
  try {
    assert.match(await paced.done, /^HTTP\/1\.1 408 /);
    const elapsed = performance.now() - start;
    assert.ok(elapsed >= 425 && elapsed < 850, 'Expected the original 500 ms receive cutoff, got ' + elapsed);
    assert.ok(writes >= 4, 'Body made progress before its original deadline');
  } finally {
    clearInterval(timer);
  }
});

test('integration: malformed raw UTF-8 is rejected before the form handler', async t => {
  const transport = new URL('../transport.mts', import.meta.url).href;
  const probe = child(t, ['--input-type=module', '--eval', `
    import {launch, response} from ${JSON.stringify(transport)};
    launch('form-probe', {'/echo': {
      method: 'POST', bodyType: 'form',
      handle({body, res}) { response(res, 200, {body}); },
    }});
  `]);
  const port = await probe.port('form-probe');
  const form = Buffer.from('x=\uFFFD', 'utf8');
  const malformed = Buffer.from([0x78, 0x3d, 0xff]);
  const send = (body: Buffer) => {
    const head = Buffer.from('POST /echo HTTP/1.1\r\nHost: 127.0.0.1:' + port +
      '\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ' +
      body.length + '\r\n\r\n');
    return raw(t, port, Buffer.concat([head, body])).done;
  };
  const valid = await send(form);
  assert.match(valid, /^HTTP\/1\.1 200 /);
  assert.deepEqual(json(Buffer.from(valid.split('\r\n\r\n')[1] ?? '', 'latin1').toString('utf8')), {body: 'x=\uFFFD'});
  const invalid = await send(malformed);
  assert.match(invalid, /^HTTP\/1\.1 400 /);
  assert.deepEqual(json(invalid.split('\r\n\r\n')[1] ?? ''),
    {error: {code: 'invalid_request', message: 'invalid_request'}});
});

test('integration: OAuth transport and schema failures precede authentication', async t => {
  const env = await initialized(t);
  const port = await child(t, ['auth.mts'], env).port('auth');
  const host = 'Host: 127.0.0.1:' + port + '\r\n';
  const form = 'Content-Type: application/x-www-form-urlencoded\r\n';
  const head = 'POST /revoke HTTP/1.1\r\n' + host + form;
  for (const [wireText, status] of [
    ['HEAD /revoke HTTP/1.1\r\n' + host + 'Connection: Upgrade\r\nUpgrade: test\r\n\r\n', 405],
    [head.replace('HTTP/1.1', 'HTTP/1.0') + 'Content-Length: 7\r\n\r\ntoken=x', 400],
    [head.replace('/revoke', '/revoke?q=') + 'Content-Length: 7\r\n\r\ntoken=x', 400],
    [head.replace(form, 'Content-Type: application/json\r\n') + 'Content-Length: 7\r\n\r\ntoken=x', 415],
    [head + 'Content-Length: 8193\r\n\r\n', 413],
    [head + 'Content-Length: 7\r\n\r\ntok', 408],
    [head + 'Content-Length: 9\r\n\r\ntoken=%FF', 400],
    [head + 'Authorization: Basic YQ==\r\naUTHORIZATION: Basic Yg==\r\nContent-Length: 7\r\n\r\ntoken=x', 400],
    [head.replace('/revoke', 'http://127.0.0.1:1/revoke') + 'Content-Length: 7\r\n\r\ntoken=x', 400],
  ] as const) {
    const text = await raw(t, port, wireText).done;
    const [headers, body] = text.split('\r\n\r\n');
    assert.match(headers ?? '', new RegExp('^HTTP/1\\.1 ' + status + ' '));
    assert.match(headers ?? '', /\r\nCache-Control: no-store/i);
    assert.match(headers ?? '', /\r\nPragma: no-cache/i);
    if (status === 405) {
      assert.match(headers ?? '', /\r\nAllow: POST/i);
      assert.equal(body, '');
    } else {
      assert.deepEqual(json(body ?? ''), {error: 'invalid_request'});
    }
  }
  const literal = head.replace('/revoke', '/path/../revoke') + 'Content-Length: 7\r\n\r\ntoken=x';
  assert.match(await raw(t, port, literal).done, /^HTTP\/1\.1 404 /);
});

test('integration: cache expires after a real revoke and never returns stale authority', async t => {
  const env = await initialized(t);
  const auth = await child(t, ['auth.mts'], env).port('auth');
  const port = await child(t, ['resource.mts'], {...env, AUTH_ORIGIN: at(auth)}).port('resource');
  const token = await issue(t, auth);
  assert.equal((await request(t, port, '/value', {token})).status, 200);
  assert.equal((await formRequest(t, auth, '/revoke', basic(env.KEY_DIR, 'demo-client'), 'token=' + token)).status, 200);
  await ownedWait(t, 220);
  assert.equal((await request(t, port, '/value', {token})).status, 401);
});

test('integration: CLI rejects malformed issuance before its second hop and shares its original budget', async t => {
  const token = Buffer.alloc(32, 1).toString('base64url');
  const good = JSON.stringify({access_token: token, token_type: 'Bearer', expires_in: 30, scope: 'read:value'});
  let issueReply = wire(good.replace('30', '31'));
  let wait = 0;
  const issuer = await peer(t, (socket, _input, later) => {
    later(wait, () => { socket.end(issueReply); });
  });
  const resource = await peer(t, (socket, input, later) => {
    assert.ok(input.includes('Authorization: Bearer ' + token + '\r\n'));
    const bytes = wire('{"value":"authorized"}');
    socket.write(bytes.subarray(0, -1));
    later(145, () => { socket.end(bytes.subarray(-1)); });
  }, {expectCancellationReset: true});
  const env = {AUTH_ORIGIN: at(issuer.port), RESOURCE_ORIGIN: at(resource.port)};
  const expected = {code: 1, stdout: '', stderr: 'authorization_failed\n'};
  assert.deepEqual(await child(t, ['run.mts'], env).result(), expected);
  assert.equal(resource.requests(), 0);
  issueReply = wire(good);
  wait = 110;
  assert.deepEqual(await child(t, ['run.mts'], env).result(), expected);
  assert.equal(resource.requests(), 1);
  await until(t, () => resource.open() === 0);
});

test('integration: SIGTERM cancels a running CLI while issuance is waiting for its body', async t => {
  const token = Buffer.alloc(32, 1).toString('base64url');
  const body = JSON.stringify({access_token: token, token_type: 'Bearer', expires_in: 30, scope: 'read:value'});
  const bytes = wire(body);
  let observedAt: number | undefined;
  const issuer = await peer(t, (socket, input) => {
    assert.ok(input.startsWith('POST /issue HTTP/1.1\r\n'));
    observedAt = performance.now();
    // Hold the last body byte indefinitely. The fixture owns the socket.
    socket.write(bytes.subarray(0, -1));
  }, {expectCancellationReset: true});
  const resource = await peer(t, socket => { socket.end(wire('{"value":"authorized"}')); });
  const cli = child(t, ['run.mts'], {AUTH_ORIGIN: at(issuer.port), RESOURCE_ORIGIN: at(resource.port)});
  await until(t, () => observedAt !== undefined);
  assert.ok(observedAt !== undefined);
  assert.equal(issuer.open(), 1);
  const cutoff = observedAt + 175;
  assert.ok(cli.signal(), 'Expected a running CLI to accept SIGTERM');
  assert.deepEqual(await cli.result(cutoff - performance.now()),
    {code: 1, stdout: '', stderr: 'authorization_failed\n'});
  await until(t, () => issuer.open() === 0, cutoff - performance.now());
  assert.ok(performance.now() < cutoff, 'Expected CLI exit and peer closure before the RPC deadline');
  assert.equal(issuer.requests(), 1);
  assert.equal(resource.requests(), 0);
});

test('unit: peer origin never maps configured port zero to a protocol default', () => {
  for (const value of ['http://127.0.0.1:0', 'https://127.0.0.1:0']) assert.throws(() => checkedPeerOrigin(value));
  assert.equal(checkedPeerOrigin('http://127.0.0.1:80'), 'http://127.0.0.1');
});

test('integration: each outbound result joins its local socket and request', async t => {
  for (const valid of [true, false]) {
    const server = await peer(t, (socket) => {

      const body = valid ? Buffer.from('{}') : Buffer.from([255]);
      socket.end(Buffer.concat([Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\nContent-Length: ' + body.length + '\r\n\r\n'), body]));
    }, {expectCancellationReset: !valid});
    const created = observeChannel('http.client.request.created');
    let requestClosed = false;
    let socketClosed = false;
    let localRequest: ObservedClientRequest | undefined;
    let requestClose: Promise<void> | undefined;
    let socketClose: Promise<void> | undefined;
    const observe = (event: unknown) => {
      if (typeof event !== 'object' || event === null || !('request' in event) ||
          !(event.request instanceof ObservedClientRequest)) return;
      const observed = event.request;
      localRequest = observed;
      requestClose = new Promise<void>(resolve => observed.once('close', () => {requestClosed = true; resolve();}));
      observed.once('socket', socket => {
        socketClose = new Promise<void>(resolve => socket.once('close', () => {socketClosed = true; resolve();}));
      });
    };
    const release = async () => {
      created.unsubscribe(observe);
      localRequest?.destroy();
      await requestClose;
      await socketClose;
    };
    cleanup(t, release);
    created.subscribe(observe);
    try {
      const call = joinedOutbound(new URL(at(server.port) + '/value'), {
        method: 'GET', end: joinedDeadline(), signal: t.signal, statuses: [200],
      });
      if (valid) assert.equal((await call).text, '{}');
      else await assert.rejects(call, error => error instanceof ObservedFault && error.status === 502);
      assert.equal(requestClosed, true);
      assert.equal(socketClosed, true);
    } finally {
      await release();
    }
  }
});


test('integration: CLI starts its shared RPC budget after synchronous configuration work', async t => {
  const token = Buffer.alloc(32, 1).toString('base64url');
  const issuer = await peer(t, socket => {
    socket.end(wire(JSON.stringify({access_token: token, token_type: 'Bearer', expires_in: 30, scope: 'read:value'})));
  });
  const resource = await peer(t, socket => { socket.end(wire('{"value":"authorized"}')); });
  // Model a scheduler/configuration pause before the first RPC. No wall-clock assertion is needed.
  const preload = `const env = process.env; let paused = false;
    process.env = new Proxy(env, {get(target, key) {
      if (key === 'AUTH_ORIGIN' && !paused) {
        paused = true; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      }
      return Reflect.get(target, key);
    }});`;
  const cli = child(t, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), 'run.mts'],
    {AUTH_ORIGIN: at(issuer.port), RESOURCE_ORIGIN: at(resource.port)});
  assert.deepEqual(await cli.result(), {code: 0, stdout: '{"value":"authorized"}\n', stderr: ''});
  assert.equal(issuer.requests(), 1);
  assert.equal(resource.requests(), 1);
});

import {waitInScope} from './fixture.mts';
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


test('unit: resource preserves a peer failure classified before teardown crosses cutoff', () => {
  assert.deepEqual(upstreamError(new ClassifiedFault(502), -1), {status: 502, code: 'upstream_failure'});
  assert.deepEqual(upstreamError(new ClassifiedFault(504), Infinity), {status: 504, code: 'timeout'});
  assert.deepEqual(upstreamError(new Error('local validation'), -1), {status: 504, code: 'timeout'});
});


test('unit: an aborted CLI cannot publish a valid authorization reply', () => {
  const body = '{"value":"authorized"}';
  assert.equal(authorizedOutput(body, new AbortController().signal), body);
  assert.throws(() => authorizedOutput(body, AbortSignal.abort()), {name: 'AbortError'});
});

test('integration: CLI accepts timely final framed EOF when local close crosses the cutoff', {timeout: 15000}, async t => {
  const token = Buffer.alloc(32, 1).toString('base64url');
  const issuer = await peer(t, socket => {
    socket.end(wire(JSON.stringify({access_token: token, token_type: 'Bearer', expires_in: 30, scope: 'read:value'})));
  });
  const resource = await peer(t, socket => { socket.write(wire('{"value":"authorized"}')); });
  const cli = child(t, ['--import', './test/hold-final-close.mts', 'run.mts'],
    {AUTH_ORIGIN: at(issuer.port), RESOURCE_ORIGIN: at(resource.port)});
  assert.deepEqual(await cli.result(), {code: 0, stdout: '{"value":"authorized"}\n', stderr: 'final_socket_closed\n'});
  assert.equal(resource.requests(), 1);
});

test('integration: repeated SIGTERM during final socket close joins the socket before CLI exit', async t => {
  const token = Buffer.alloc(32, 1).toString('base64url');
  const issuer = await peer(t, socket => {
    socket.end(wire(JSON.stringify({access_token: token, token_type: 'Bearer', expires_in: 30, scope: 'read:value'})));
  });
  const resource = await peer(t, socket => { socket.write(wire('{"value":"authorized"}')); });
  const cli = child(t, ['--import', './test/hold-final-close.mts', 'run.mts'], {
    AUTH_ORIGIN: at(issuer.port), RESOURCE_ORIGIN: at(resource.port), TEST_HOLD_CLOSE_BARRIER: '1',
  });
  await cli.waitForOutput('final_socket_destroy_started');
  assert.ok(cli.signal(), 'Expected the CLI to be waiting for final socket close');
  await cli.waitForOutput('final_close_sigterm_received');
  assert.ok(cli.signal(), 'Expected the CLI to accept a second SIGTERM during close');
  assert.deepEqual(await cli.result(), {
    code: 1,
    stdout: 'final_socket_destroy_started\nfinal_close_sigterm_received\n',
    stderr: 'final_socket_closed\nauthorization_failed\n',
  });
  assert.equal(resource.requests(), 1);
});

test('integration: resource classifies timely framed introspection across delayed local close', async t => {
  const env = await initialized(t);
  for (const [body, status, code] of [
    ['{"active":false}', 401, 'invalid_token'],
    ['{"active":false,"sub":"demo-user"}', 502, 'upstream_failure'],
    ['{"active":', 502, 'upstream_failure'],
    [JSON.stringify(active), 504, 'timeout'],
  ] as const) {
    const upstream = await peer(t, socket => { socket.write(wire(body)); });
    const resource = child(t, ['--import', './test/hold-final-close.mts', 'resource.mts'],
      {...env, AUTH_ORIGIN: at(upstream.port), CACHE_MS: '200', TEST_HOLD_CLOSE_PATH: '/introspect'});
    const port = await resource.port('resource');
    const result = await request(t, port, '/value', {token: 'opaque'});
    assert.equal(result.status, status, body);
    assert.deepEqual(result.value, {error: {code, message: code}});
    if (status === 401) assert.equal(result.headers.get('www-authenticate'), 'Bearer error="invalid_token"');
    assert.equal(upstream.requests(), 1);
    await resource.stop();
    assert.equal(resource.stderr(), 'final_socket_closed\n');
    await upstream.close();
  }
});

test('unit: CLI peer contract errors retain upstream 502', () => {
  const headers = new Map([['cache-control', 'no-store'], ['pragma', 'no-cache']]);
  for (const text of ['{', '{}', '{"scope":"a","sc\\u006fpe":"b"}']) {
    assert.throws(() => readIssuedToken(text, headers), error => error instanceof ClassifiedFault && error.status === 502);
    assert.throws(() => authorizedOutput(text, new AbortController().signal), error => error instanceof ClassifiedFault && error.status === 502);
  }
});
