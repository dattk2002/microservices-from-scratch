import {tokenFrom, upstreamError} from '../front.mts';
import { assertActive, ownedWait } from './fixture.mts';
import {origin as checkedPeerOrigin} from '../contract.mts';
import {channel as observeChannel} from 'node:diagnostics_channel';
import {ClientRequest as ObservedClientRequest} from 'node:http';
import {Fault as ObservedFault, outbound as joinedOutbound, deadline as joinedDeadline} from '../transport.mts';
import {Wire as FramedWire, outbound as profileOutbound, deadline as profileDeadline} from '../transport.mts';
import { Wire } from '../transport.mts'
import {cleanup, cleanupStack, reclaimChild, requireReaper} from './fixture.mts';
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { delegate, resourceRejection, stsRejection } from '../policy.mts'

import { generateKeyPairSync, sign, verify } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Socket } from 'node:net'
import { PassThrough } from 'node:stream'
import { inspect, isDeepStrictEqual } from 'node:util'
import type { TestContext } from 'node:test'
import { ACCESS_TYPE, bearer, exact, exchangeForm, nowSeconds, parseForm } from '../contract.mts'
import { liveClaimsAt, signToken, verifyToken } from '../jose.mts'
import { loadActor, loadKey, loadSubject } from '../keys.mts'
import { protocolAssert, protocolJson as json } from './fixture.mts'
import { at, child, peer, raw, rawSocket, request as http, until, type Later } from './fixture.mts'

test('unit: protocol assertion failures omit both credentials from diagnostics', () => {
  const actual = 'testKeyA'
  const expected = 'testKeyB'
  const exchange = (token: string) => ({result: {access_token: token}})
  const cli = (token: string) => ({code: 0, stdout: JSON.stringify(exchange(token)), stderr: ''})
  const form = (token: string) => 'subject_token=' + token + '&client_id=front-service'
  const reply = (token: string) => 'HTTP/1.1 200 OK\r\n\r\n' + cli(token).stdout

  protocolAssert.deepEqual(json(JSON.stringify(exchange(actual))), exchange(actual))
  protocolAssert.deepEqual(exchange(actual), exchange(actual))
  protocolAssert.deepEqual(cli(actual), cli(actual))
  protocolAssert.equal(form(actual), form(actual))
  protocolAssert.match(reply(actual), /^HTTP\/1\.1 200 /)

  for (const mismatch of [
    () => json(actual),
    () => json('{"access_token":"' + actual + '",bad}'),
    () => protocolAssert.deepEqual(exchange(actual), exchange(expected)),
    () => protocolAssert.deepEqual(cli(actual), cli(expected)),
    () => protocolAssert.equal(form(actual), form(expected)),
    () => protocolAssert.match(reply(actual), new RegExp(expected)),
  ]) {
    assert.throws(mismatch, (error: unknown) => {
      assert.ok(error instanceof Error)
      for (const diagnostic of [inspect(error, {showHidden: true}), JSON.stringify(error)]) {
        assert.ok(!diagnostic.includes(actual), 'Failure disclosed the actual credential')
        assert.ok(!diagnostic.includes(expected), 'Failure disclosed the expected credential')
      }
      return true
    })
  }
})

const subject = {
  iss: 'urn:lesson:109:sts', aud: 'urn:lesson:109:front',
  sub: 'demo-user', scope: 'read:value write:value', can_act: { sub: 'front-service' },
  iat: 5, exp: 305, jti: 'AAAAAAAAAAAAAAAAAAAAAA',
}
const actor = {
  iss: 'urn:lesson:109:sts', aud: 'urn:lesson:109:sts',
  sub: 'front-service', scope: 'actor:exchange', iat: 10, exp: 310,
  jti: 'BBBBBBBBBBBBBBBBBBBBBA',
}
const request = { client_id: 'front-service', audience: 'urn:lesson:109:resource', scope: 'read:value' }

test('unit: front preserves an upstream failure classified before cleanup crosses the cutoff', () => {
  protocolAssert.deepEqual(upstreamError(new ObservedFault(502), -1), {status: 502, code: 'upstream_failure'});
  protocolAssert.deepEqual(upstreamError(new ObservedFault(504), -1), {status: 504, code: 'timeout'});
});

test('unit: child teardown fallback observes close before reporting the shutdown failure', async t => {
  assertActive(t)
  const output = new PassThrough({
    destroy(error, done) { setImmediate(done, error) },
  })
  let closed = false
  const exited = Promise.resolve()
  const outputClosed = new Promise<void>(resolve => output.once('close', () => {
    closed = true
    resolve()
  }))
  const joined = Promise.all([exited, outputClosed])
  cleanup(t, async () => {
    output.destroy()
    await joined
  })
  await assert.rejects(
    reclaimChild(() => true, () => output.destroy(), joined, 0),
    {message: 'Child did not close after process group teardown'},
  )
  assert.ok(closed, 'Teardown reported failure before observing close')
})

test('unit: raw fixture joins the socket before reporting the original delayed failure', async t => {
  const socket = new Socket()
  const client = rawSocket(socket, '')
  cleanup(t, async () => {
    client.cancel()
    await client.done.catch(() => {})
  })
  const original = new Error('delayed fixture failure')
  let closed = false
  socket.once('close', () => { closed = true })
  let extraWorkRan = false
  client.later(0, () => {
    client.later(0, () => { extraWorkRan = true })
    throw original
  })
  await assert.rejects(client.done, error => error === original)
  assert.ok(closed)
  await ownedWait(t, 20)
  protocolAssert.equal(extraWorkRan, false)
})

test('unit: delegated access preserves the user, records the actor and reduces scope', () => {
  const access = delegate(subject, actor, request, 40)
  protocolAssert.equal(access.sub, 'demo-user')
  protocolAssert.deepEqual(access.act, { sub: 'front-service' })
  protocolAssert.equal(access.scope, 'read:value')
  protocolAssert.equal(access.exp, 70)
})

test('unit: clips at either fixture expiry and denies equality at cutoff', () => {
  protocolAssert.equal(delegate(subject, actor, request, 290).exp, 305)
  protocolAssert.equal(delegate(subject, { ...actor, exp: 292 }, request, 290).exp, 292)
  assert.throws(() => delegate(subject, actor, request, 305), { message: 'invalid_grant' })
  assert.throws(() => delegate({ ...subject, exp: 306 }, actor, request, 290), { message: 'invalid_grant' })
})

test('unit: denies mismatched clients, principals, shapes, scopes and audiences', () => {
  assert.throws(() => delegate(subject, actor, { ...request, client_id: 'other' }, 40), { message: 'invalid_client' })
  assert.throws(() => delegate(subject, subject, request, 40), { message: 'invalid_grant' })
  assert.throws(() => delegate(subject, { ...actor, sub: 'other' }, request, 40), { message: 'invalid_grant' })
  assert.throws(() => delegate({ ...subject, can_act: { sub: 'other' } }, actor, request, 40), { message: 'invalid_grant' })
  const nested = { ...subject, can_act: { sub: 'front-service', act: { sub: 'other' } } }
  assert.throws(() => delegate(nested, actor, request, 40), { message: 'invalid_grant' })
  assert.throws(() => delegate(subject, actor, { ...request, scope: 'write:value' }, 40), { message: 'invalid_scope' })
  assert.throws(() => delegate(subject, actor, { ...request, audience: 'other' }, 40), { message: 'invalid_target' })
})

test('unit: recognizes only exact STS OAuth rejection contracts', () => {
  protocolAssert.equal(stsRejection(503, { error: 'temporarily_unavailable' }), true)
  protocolAssert.equal(stsRejection(400, { error: 'invalid_grant' }), true)
  protocolAssert.equal(stsRejection(400, { error: 'internal_error' }), false)
  protocolAssert.equal(stsRejection(400, { error: 'invalid_grant', extra: true }), false)
  protocolAssert.equal(stsRejection(200, { error: 'invalid_grant' }), false)
})

test('unit: STS method rejection requires Allow POST', () => {
  const body = {error: 'invalid_request'}
  protocolAssert.equal(stsRejection(405, body, 'POST'), true)
  protocolAssert.equal(stsRejection(405, body), false)
  protocolAssert.equal(stsRejection(405, body, 'GET'), false)
})

test('unit: resource rejections require their matching Bearer challenge and error envelope', () => {
  for (const [status, code, challenge] of [
    [401, 'invalid_token', 'Bearer error="invalid_token"'],
    [403, 'insufficient_scope', 'Bearer error="insufficient_scope", scope="read:value"'],
  ] as const) {
    const body = {error: {code, message: code}}
    protocolAssert.equal(resourceRejection(status, body, challenge), true)
    protocolAssert.equal(resourceRejection(status, body, undefined), false)
    protocolAssert.equal(resourceRejection(status, body, 'Basic realm="test"'), false)
    protocolAssert.equal(resourceRejection(status, {error: {code: 'internal_error', message: 'internal_error'}}, challenge), false)
  }
})

test('unit: verifies purposes independently and rejects oversized access lifetime and nested act', () => {
  const {privateKey, publicKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'})
  const token = signToken('subject+jwt', subject, privateKey)
  protocolAssert.equal(verifyToken(token, 'subject+jwt', publicKey, 40)?.sub, 'demo-user')
  protocolAssert.equal(verifyToken(token, 'actor+jwt', publicKey, 40), undefined)
  protocolAssert.equal(verifyToken(token, 'at+jwt', publicKey, 40), undefined)
  const access = delegate(subject, actor, request, 40)
  protocolAssert.equal(verifyToken(signToken('at+jwt', access, privateKey), 'at+jwt', publicKey, 40)?.exp, 70)
  for (const invalid of [
    {...access, exp: 71},
    {...access, act: {sub: 'front-service', act: {sub: 'other'}}},
  ]) protocolAssert.equal(verifyToken(signToken('at+jwt', invalid, privateKey), 'at+jwt', publicKey, 40), undefined)
})

const compactSignature = 'A'.repeat(86)
const compactLimit = 'AA.' + 'A'.repeat(4006) + '.' + compactSignature
const oversizedCompact = 'AAAA' + compactLimit

test('unit: Bearer checks canonical compact syntax and the complete credential cap', () => {
  protocolAssert.equal(bearer('Bearer ' + compactLimit), compactLimit)
  for (const token of ['AB.AA.AA', 'AB.AA.' + compactSignature, 'AA.AB.' + compactSignature,
    'AA.AA.' + compactSignature.slice(1) + 'B', oversizedCompact,
    '+'.repeat(4096), 'AA', 'AA..AA', 'AA.AA.AA.AA', 'AA.AA.AA=', 'AA.AA.A/', 'AA.AA.A+']) {
    protocolAssert.equal(bearer('Bearer ' + token), undefined, 'Non-profile Bearer credential')
  }
})

test('unit: ES256 verification rejects a correctly signed token on the wrong curve', () => {
  const {privateKey, publicKey} = generateKeyPairSync('ec', {namedCurve: 'secp256k1'})
  const header = Buffer.from('{"alg":"ES256","typ":"subject+jwt","kid":"sts"}').toString('base64url')
  const input = header + '.' + Buffer.from(JSON.stringify(subject)).toString('base64url')
  const signature = sign('sha256', Buffer.from(input), {key: privateKey, dsaEncoding: 'ieee-p1363'})
  protocolAssert.equal(verifyToken(input + '.' + signature.toString('base64url'), 'subject+jwt', publicKey, 40), undefined)
})

test('unit: ES256 signing rejects a private key on the wrong curve', () => {
  const {privateKey} = generateKeyPairSync('ec', {namedCurve: 'secp256k1'})
  assert.throws(() => signToken('subject+jwt', subject, privateKey), /P-256/)
})

const encode = (value: object) => new URLSearchParams(Object.entries(value)).toString()
test('unit: rejects malformed escapes, duplicate decoded fields and inexact forms', () => {
  const valid = encode(exchangeForm('a', 'b'))
  protocolAssert.equal(parseForm(valid)?.subject_token, 'a')
  for (const malformed of [valid + '&%63lient_id=x', valid + '&extra=x',
    valid.replace('subject_token=a', 'subject_token=%FF'),
    valid.replace('subject_token=a', 'subject_token=%xx'), valid.replace('subject_token=a&', '')]) {
    protocolAssert.equal(parseForm(malformed), undefined)
  }
})

async function bootstrap(t: TestContext) {
  assertActive(t);
  const creating = mkdtemp(join(tmpdir(), 'lesson109-'))
  cleanup(t, async () => rm(await creating, {recursive: true, force: true}))
  const root = await creating
  assertActive(t);
  const dir = join(root, 'keys')
  protocolAssert.deepEqual(await child(t, ['sts.mts', '--init', dir]).result(), {code: 0, stdout: '', stderr: ''})
  const file = join(dir, 'subject.jwt')
  return {dir, file, user: loadSubject(file), actor: loadActor(dir, loadKey(dir, 'public'))}
}

const expected = {value: 'delegated', sub: 'demo-user', actor: 'front-service'}
const envelope = (code: string) => ({error: {code, message: code}})

test('integration: independent STS, front, resource and CLI delegate without disclosing a token', async t => {
  const {dir, file, user, actor: service} = await bootstrap(t)
  const sts = await child(t, ['sts.mts'], {KEY_DIR: dir}).port('sts')
  const resource = await child(t, ['resource.mts'], {KEY_DIR: dir}).port('resource')
  const front = await child(t, ['front.mts'], {
    KEY_DIR: dir, STS_ORIGIN: at(sts), RESOURCE_ORIGIN: at(resource),
  }).port('front')
  const cli = await child(t, ['front.mts', '--run', file], {FRONT_ORIGIN: at(front)}).result()
  protocolAssert.deepEqual(cli, {code: 0, stdout: JSON.stringify(expected) + '\n', stderr: ''})
  protocolAssert.deepEqual((await http(t, front, '/value', {token: user})).value, expected)
  for (const token of [user, service]) {
    const result = await http(t, resource, '/value', {token})
    protocolAssert.equal(result.status, 401)
    protocolAssert.deepEqual(result.value, envelope('invalid_token'))
    protocolAssert.equal(result.headers.get('www-authenticate'), 'Bearer error="invalid_token"')
  }
  const form = exchangeForm(user, service)
  const submit = (value: object) => http(t, sts, '/token', {body: encode(value)})
  for (const [patch, code] of [
    [{client_id: 'other'}, 'invalid_client'], [{grant_type: 'other'}, 'unsupported_grant_type'],
    [{actor_token: user}, 'invalid_grant'], [{subject_token: service}, 'invalid_grant'],
    [{subject_token_type: 'other'}, 'invalid_grant'], [{audience: 'other'}, 'invalid_target'],
    [{scope: 'write:value'}, 'invalid_scope'], [{extra: 'unknown'}, 'invalid_request'],
  ] satisfies [object, string][]) {
    const result = await submit({...form, ...patch})
    protocolAssert.equal(result.status, 400)
    protocolAssert.deepEqual(result.value, {error: code})
    protocolAssert.equal(result.headers.get('cache-control'), 'no-store')
    protocolAssert.equal(result.headers.get('pragma'), 'no-cache')
  }
  protocolAssert.deepEqual((await http(t, front, '/value', {token: service})).value, envelope('upstream_failure'))

  const now = nowSeconds()
  const narrow = delegate({...subject, iat: now, exp: now + 20}, {...actor, iat: now, exp: now + 20}, request, now)
  const wrongScope = signToken('at+jwt', {...narrow, scope: 'write:value'}, loadKey(dir, 'private'))
  const rejected = await http(t, resource, '/value', {token: wrongScope})
  protocolAssert.equal(rejected.status, 403)
  protocolAssert.equal(rejected.headers.get('www-authenticate'), 'Bearer error="insufficient_scope", scope="read:value"')
  protocolAssert.deepEqual(rejected.value, envelope('insufficient_scope'))
})

test('integration: STS signs the exact delegated claims and clips either input expiry', async t => {
  const {dir} = await bootstrap(t)
  const port = await child(t, ['sts.mts'], {KEY_DIR: dir}).port('sts')
  const privateKey = loadKey(dir, 'private')
  const publicKey = loadKey(dir, 'public')
  const submit = (user: string, service: string) => http(t, port, '/token', {body: encode({
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token: user, subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    actor_token: service, actor_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    audience: 'urn:lesson:109:resource', scope: 'read:value', client_id: 'front-service',
  })})
  const now = nowSeconds()
  const tokens = new Set<string>()
  const ids = new Set<string>()
  for (const [userExpiry, serviceExpiry, expiry] of [
    [now + 20, now + 60, now + 20], [now + 20, now + 60, now + 20],
    [now + 60, now + 21, now + 21], [now + 60, now + 60, undefined],
  ] as const) {
    const user = signToken('subject+jwt', {...subject, iat: now - 2, exp: userExpiry}, privateKey)
    const service = signToken('actor+jwt', {...actor, iat: now - 1, exp: serviceExpiry}, privateKey)
    const before = nowSeconds()
    const reply = await submit(user, service)
    const after = nowSeconds()
    protocolAssert.equal(reply.status, 200)
    protocolAssert.equal(reply.headers.get('cache-control'), 'no-store')
    protocolAssert.equal(reply.headers.get('pragma'), 'no-cache')
    const value = reply.value
    assert.ok(exact(value, ['access_token', 'issued_token_type', 'token_type', 'expires_in', 'scope']))
    const {access_token: token, issued_token_type, token_type, expires_in, scope} = value
    protocolAssert.equal(issued_token_type, 'urn:ietf:params:oauth:token-type:access_token')
    protocolAssert.equal(token_type, 'Bearer')
    protocolAssert.equal(scope, 'read:value')
    assert.ok(typeof token === 'string' && !tokens.has(token))
    tokens.add(token)
    const [head, payload, signature, ...extra] = token.split('.')
    assert.ok(head && payload && signature && extra.length === 0)
    protocolAssert.deepEqual(json(Buffer.from(head, 'base64url').toString()), {alg: 'ES256', typ: 'at+jwt', kid: 'sts'})
    const sig = Buffer.from(signature, 'base64url')
    protocolAssert.equal(sig.length, 64)
    protocolAssert.equal(sig.toString('base64url'), signature)
    assert.ok(verify('sha256', Buffer.from(head + '.' + payload), {key: publicKey, dsaEncoding: 'ieee-p1363'}, sig))
    const claims = json(Buffer.from(payload, 'base64url').toString())
    assert.ok(exact(claims, ['iss', 'aud', 'sub', 'scope', 'act', 'iat', 'exp', 'jti']))
    const {iat, jti, ...identities} = claims
    assert.ok(typeof iat === 'number' && before <= iat && iat <= after)
    assert.ok(typeof jti === 'string' && !ids.has(jti))
    const id = Buffer.from(jti, 'base64url')
    protocolAssert.equal(id.length, 16)
    protocolAssert.equal(id.toString('base64url'), jti)
    ids.add(jti)
    const expectedExpiry = expiry ?? iat + 30
    protocolAssert.deepEqual(identities, {
      iss: 'urn:lesson:109:sts', aud: 'urn:lesson:109:resource', sub: 'demo-user',
      scope: 'read:value', act: {sub: 'front-service'}, exp: expectedExpiry,
    })
    protocolAssert.equal(expires_in, expectedExpiry - iat)
  }
  const liveUser = signToken('subject+jwt', {...subject, iat: now - 5, exp: now + 60}, privateKey)
  const liveActor = signToken('actor+jwt', {...actor, iat: now - 5, exp: now + 60}, privateKey)
  const expiredUser = signToken('subject+jwt', {...subject, iat: now - 5, exp: now}, privateKey)
  const expiredActor = signToken('actor+jwt', {...actor, iat: now - 5, exp: now}, privateKey)
  for (const [user, service] of [[expiredUser, liveActor], [liveUser, expiredActor]] as const) {
    const expired = await submit(user, service)
    protocolAssert.equal(expired.status, 400)
    protocolAssert.deepEqual(expired.value, {error: 'invalid_grant'})
  }
})

function wire(status: number, text: string | Buffer, extra = '', media = 'application/json;charset=utf-8'): Buffer {
  return Buffer.concat([Buffer.from('HTTP/1.1 ' + status + ' Test\r\nContent-Type: ' + media +
    '\r\nContent-Length: ' + Buffer.byteLength(text) + '\r\n' + extra + '\r\n'), Buffer.from(text)])
}
const cache = 'Cache-Control: no-store\r\nPragma: no-cache\r\n'
function makeAccess(dir: string) {
  const now = nowSeconds()
  const access = delegate({...subject, iat: now, exp: now + 60}, {...actor, iat: now, exp: now + 60}, request, now)
  return JSON.stringify({access_token: signToken('at+jwt', access, loadKey(dir, 'private')),
    issued_token_type: ACCESS_TYPE, token_type: 'Bearer', expires_in: 30, scope: 'read:value'})
}

test('unit: raw peer headers reject case-insensitive duplicate contract fields', () => {
  for (const name of ['Allow', 'WWW-Authenticate']) {
    const value = name === 'Allow' ? 'POST' : 'Bearer error="invalid_token"'
    const single = new Wire()
    single.push(wire(405, '{}', name + ': ' + value + '\r\n'))
    protocolAssert.equal(single.headValid, true, name)

    const duplicate = new Wire()
    duplicate.push(wire(405, '{}', name + ': ' + value + '\r\n' + name.toLowerCase() + ': ' + value + '\r\n'))
    protocolAssert.equal(duplicate.headInvalid, true, name)
  }
})

test('integration: front validates peer envelopes, framed EOF, byte caps and redirect containment', async t => {
  const {dir, user} = await bootstrap(t)
  const payload = makeAccess(dir)
  let resourceWire = wire(200, JSON.stringify(expected))
  const resource = await peer(t, (socket, input) => {
    const token = /^Authorization: Bearer (.+)\r$/im.exec(input)?.[1]
    assert.ok(token && token !== user)
    protocolAssert.equal(verifyToken(token, 'at+jwt', loadKey(dir, 'public'), nowSeconds())?.sub, 'demo-user')
    socket.write(resourceWire) // Framed end is sufficient while the peer keeps TCP open.
    return undefined
  })
  let stsWire = wire(200, payload, cache)
  let expectedSubject = user
  const sts = await peer(t, (socket, input) => {
    const formBody = input.slice(input.indexOf('\r\n\r\n') + 4)
    assert.ok(Buffer.byteLength(formBody, 'latin1') <= 8192)
    protocolAssert.equal(parseForm(formBody)?.subject_token === expectedSubject, true, 'STS received an unexpected subject credential')
    socket.write(stsWire)
    return undefined
  })
  const port = await child(t, ['front.mts'], {
    KEY_DIR: dir, STS_ORIGIN: at(sts.port), RESOURCE_ORIGIN: at(resource.port),
  }).port('front')
  for (const token of [undefined, '+'.repeat(4096), 'AA', 'AB.AA.AA', 'AB.AA.' + compactSignature, oversizedCompact]) {
    const rejected = await http(t, port, '/value', token === undefined ? {} : {token})
    protocolAssert.equal(rejected.status, 401)
    protocolAssert.deepEqual(rejected.value, envelope('invalid_token'))
    protocolAssert.equal(rejected.headers.get('www-authenticate'), 'Bearer error="invalid_token"')
    protocolAssert.equal(sts.requests(), 0)
    protocolAssert.equal(resource.requests(), 0)
  }
  const failed = async (token = user) => {
    const before = sts.requests()
    const result = await http(t, port, '/value', {token})
    protocolAssert.equal(result.status, 502)
    protocolAssert.deepEqual(result.value, envelope('upstream_failure'))
    protocolAssert.equal(sts.requests(), before + 1)
  }
  expectedSubject = compactLimit
  stsWire = wire(400, '{"error":"invalid_grant"}', cache)
  await failed(compactLimit)
  protocolAssert.equal(sts.requests(), 1)
  protocolAssert.equal(resource.requests(), 0)
  expectedSubject = 'AA.AA.AA'
  await failed(expectedSubject)
  protocolAssert.equal(sts.requests(), 2)
  protocolAssert.equal(resource.requests(), 0)
  expectedSubject = user

  const redirect = await peer(t, socket => { socket.end(wire(200, '{}')); return undefined })
  const compactEscape = (source: string) => source.replace(/"(?:[^"\\]|\\[\s\S])*"/g, quoted => {
    const token = json(quoted)
    protocolAssert.equal(typeof token, 'string')
    if (typeof token !== 'string') throw new Error('Expected string')
    return '"' + token.split('').map(c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '"'
  })
  // Padding is JSON whitespace. Escaping affects strings only, preserving expires_in.
  const oversized = compactEscape(payload).padEnd(8193, ' ')
  protocolAssert.equal(isDeepStrictEqual(json(oversized), json(payload)), true, 'Oversized fixture changed the token response')
  for (const reply of [
    wire(503, '{"error":"temporarily_unavailable"}', cache),
    wire(400, '{"error":"invalid_grant"}', cache),
    wire(400, '{"error":"invalid_scope"}', cache),
    wire(400, '{"error":"invalid_target"}', cache),
    wire(400, '{"error":"internal_error"}', cache),
    wire(400, '[{"error":"invalid_grant"}]', cache),
    wire(405, '{"error":"invalid_request"}', cache + 'Allow: POST\r\n'),
    wire(405, '{"error":"invalid_request"}', cache),
    wire(405, '{"error":"invalid_request"}', cache + 'Allow: POST\r\nallow: POST\r\n'),
    Buffer.from(wire(200, payload, cache).toString().replace('HTTP/1.1', 'HTTP/1.0')),
    wire(200, payload, cache + 'cache-control: no-store\r\n'),
    wire(200, payload, cache, 'text/plain'),
    wire(200, oversized, cache),
    wire(200, Buffer.from([0xff]), cache),
    wire(200, payload.replace(/"scope":/, '"s\\u0063ope":"read:value","scope":'), cache),
    Buffer.concat([wire(200, payload, cache), wire(200, payload, cache)]),
    wire(200, payload, cache + 'X-Pad:' + ' '.repeat(8190) + 'x\r\n'),
    wire(307, '{}', 'Location: ' + at(redirect.port) + '/capture\r\n'),
    wire(421, '{}', cache),
  ]) {
    stsWire = reply
    await failed()
    protocolAssert.equal(resource.requests(), 0)
    protocolAssert.equal(redirect.requests(), 0)
  }
  // No final blank line or FIN. The invalid framing is already irreversible.
  stsWire = Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\n')
  await failed()
  protocolAssert.equal(resource.requests(), 0)
  await until(t, () => sts.open() === 0)

  const exactBody = compactEscape(payload).padEnd(8192, ' ')
  protocolAssert.equal(Buffer.byteLength(exactBody), 8192)
  protocolAssert.equal(isDeepStrictEqual(json(exactBody), json(payload)), true, 'Exact-size fixture changed the token response')
  stsWire = wire(200, exactBody, cache)
  protocolAssert.deepEqual((await http(t, port, '/value', {token: user})).value, expected)
  const base = wire(200, payload, cache + 'X-Pad: z\r\n')
  const padding = 8192 - (base.indexOf('\r\n\r\n') + 4)
  stsWire = wire(200, payload, cache + 'X-Pad: ' + ' '.repeat(padding) + 'z\r\n')
  protocolAssert.equal(stsWire.indexOf('\r\n\r\n') + 4, 8192)
  protocolAssert.deepEqual((await http(t, port, '/value', {token: user})).value, expected)

  const framed = Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\n' +
    'Transfer-Encoding: chunked\r\n' + cache + '\r\n' + payload.length.toString(16) +
    '\r\n' + payload + '\r\n0\r\n\r\n')
  stsWire = framed
  protocolAssert.deepEqual((await http(t, port, '/value', {token: user})).value, expected)
  const invalidToken = JSON.stringify(envelope('invalid_token'))
  const insufficientScope = JSON.stringify(envelope('insufficient_scope'))
  const invalidChallenge = 'WWW-Authenticate: Bearer error="invalid_token"\r\n'
  const scopeChallenge = 'WWW-Authenticate: Bearer error="insufficient_scope", scope="read:value"\r\n'
  for (const rejection of [
    wire(401, invalidToken, invalidChallenge),
    wire(403, insufficientScope, scopeChallenge),
    wire(401, invalidToken),
    wire(403, insufficientScope),
    wire(401, invalidToken, invalidChallenge + invalidChallenge.replace('WWW-Authenticate', 'www-authenticate')),
    wire(403, insufficientScope, scopeChallenge + scopeChallenge.replace('WWW-Authenticate', 'www-authenticate')),
    wire(403, JSON.stringify(envelope('internal_error')), scopeChallenge),
    wire(401, 'null', invalidChallenge),
    wire(200, '{"value":"delegated"}'),
  ]) {
    resourceWire = rejection
    const before = resource.requests()
    await failed()
    protocolAssert.equal(resource.requests(), before + 1)
  }
})

test('integration: front caps admission, reclaims on reset, bounds EOF and cancels on shutdown', async t => {
  const {dir, user} = await bootstrap(t)
  const resource = await peer(t, socket => { socket.end(wire(200, JSON.stringify(expected))); return undefined })
  const sts = await peer(t, () => undefined, {expectCancellationReset: true})
  const front = child(t, ['front.mts'], {KEY_DIR: dir, STS_ORIGIN: at(sts.port), RESOURCE_ORIGIN: at(resource.port)})
  const port = await front.port('front')
  const line = 'GET /value HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nAuthorization: Bearer ' + user + '\r\n\r\n'
  const pending = Array.from({length: 8}, () => raw(t, port, line))
  await until(t, () => sts.requests() === 8)
  const oversized = await http(t, port, '/value', {token: oversizedCompact})
  protocolAssert.equal(oversized.status, 401)
  protocolAssert.equal(oversized.headers.get('www-authenticate'), 'Bearer error="invalid_token"')
  protocolAssert.equal(sts.requests(), 8)
  const ninth = await http(t, port, '/value', {token: user})
  protocolAssert.equal(ninth.status, 503)
  protocolAssert.deepEqual(ninth.value, envelope('busy'))
  // Destroy after admission with a reset; ordinary FIN may still receive a reply.
  const cancelled = pending[0]
  assert.ok(cancelled)
  cancelled.socket.resetAndDestroy()
  await cancelled.done
  await until(t, () => sts.open() === 7)
  const next = raw(t, port, line)
  await until(t, () => sts.requests() === 9)
  protocolAssert.match(await next.done, /^HTTP\/1\.1 504 /)
  await until(t, () => sts.open() === 0)
  const stopping = raw(t, port, line)
  await until(t, () => sts.requests() === 10)
  await front.stop()
  await stopping.done
  await until(t, () => sts.open() === 0)
  protocolAssert.equal(resource.requests(), 0)
})

test('integration: STS rejects standalone CONNECT and closes each connection', async t => {
  const {dir} = await bootstrap(t)
  const port = await child(t, ['sts.mts'], {KEY_DIR: dir}).port('sts')
  for (const [target, status, body] of [
    ['/token', 405, {error: 'invalid_request'}],
    ['127.0.0.1:' + port, 400, {error: {code: 'invalid_request', message: 'invalid_request'}}],
  ] as const) {
    const caller = raw(t, port, 'CONNECT ' + target + ' HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\n\r\n')
    const reply = await caller.done
    protocolAssert.equal(Number(reply.split(' ')[1]), status)
    if (status === 405) protocolAssert.match(reply, /\r\nAllow: POST\r\n/i)
    protocolAssert.deepEqual(json(reply.slice(reply.indexOf('\r\n\r\n') + 4)), body)
    assert.ok(caller.socket.destroyed)
  }
})

test('integration: STS chunk caps, route-specific errors, absolute target and first-message isolation', async t => {
  const {dir, user, actor: service} = await bootstrap(t)
  const port = await child(t, ['sts.mts'], {KEY_DIR: dir}).port('sts')
  const host = 'Host: 127.0.0.1:' + port + '\r\n'
  const head = 'POST ' + at(port) + '/token HTTP/1.1\r\n' + host +
    'Transfer-Encoding: chunked\r\nContent-Type: application/x-www-form-urlencoded\r\n\r\n'
  const body = encode(exchangeForm(user, service))
  const chunk = (part: string) => part.length.toString(16) + '\r\n' + part + '\r\n'
  const tail = 'CONNECT x:80 HTTP/1.1\r\n' + host + '\r\n'
  protocolAssert.match(await raw(t, port, head + chunk(body) + '0\r\n\r\n' + tail, true).done, /^HTTP\/1\.1 200 /)
  protocolAssert.match(await raw(t, port, head + chunk(body) + '0\r\n\r\n\0', true).done, /^HTTP\/1\.1 200 /)
  const now = nowSeconds()
  const key = loadKey(dir, 'private')
  function padded(typ: string, claims: typeof actor, bytes = 1750) {
    const header = Buffer.from(JSON.stringify({alg: 'ES256', typ, kid: 'sts'})).toString('base64url')
    const payload = Buffer.from(JSON.stringify({...claims, iat: now, exp: now + 300}).padEnd(bytes)).toString('base64url')
    const input = header + '.' + payload
    return input + '.' + sign('sha256', Buffer.from(input), {key, dsaEncoding: 'ieee-p1363'}).toString('base64url')
  }
  for (const size of [8192, 8193]) {
    const forms = [1750, 1751, 1752].map(bytes =>
      exchangeForm(padded('subject+jwt', subject, bytes), padded('actor+jwt', actor)))
    const form = forms.find(value => encode(value).length % 2 === size % 2)
    assert.ok(form)
    let additional = size - encode(form).length
    // Escape selected unreserved bytes, preserving separators and existing %HH.
    const expanded = encode(form).replace(/%[0-9A-F]{2}|[A-Za-z0-9]/g, part => {
      if (part.length !== 1 || additional === 0) return part
      additional -= 2
      return '%' + part.charCodeAt(0).toString(16).padStart(2, '0')
    })
    protocolAssert.equal(Buffer.byteLength(expanded), size)
    protocolAssert.deepEqual(parseForm(expanded), form)
    assert.ok(verifyToken(form.subject_token, 'subject+jwt', key, now))
    assert.ok(verifyToken(form.actor_token, 'actor+jwt', key, now))
    const chunks = expanded.split('').map(chunk).join('')
    protocolAssert.match(await raw(t, port, head + chunks + '0\r\n\r\n').done,
      size === 8192 ? /^HTTP\/1\.1 200 / : /^HTTP\/1\.1 413 /)
  }
  protocolAssert.match(await raw(t, port, head + '1;ext=x\r\na\r\n0\r\n\r\n').done, /^HTTP\/1\.1 400 /)
  protocolAssert.match(await raw(t, port, head + chunk(body)).done, /^HTTP\/1\.1 408 /)

  // A resetting idle timer would accept this valid form when it completes after 700 ms.
  const piece = Math.ceil(body.length / 8)
  const progressing = raw(t, port, head + chunk(body.slice(0, piece)))
  let offset = piece
  const progress = (): undefined => {
    if (progressing.socket.connecting) {
      progressing.later(100, progress)
      return
    }
    if (!progressing.socket.writable) return
    const next = body.slice(offset, offset + piece)
    offset += piece
    const last = offset >= body.length
    progressing.socket.write(chunk(next) + (last ? '0\r\n\r\n' : ''))
    if (!last) progressing.later(100, progress)
  }
  progressing.later(100, progress)
  protocolAssert.match(await progressing.done, /^HTTP\/1\.1 408 /)
  assert.ok(offset > piece, 'Sent body progress before receive deadline')
  for (const [header, want] of [
    ['Host: 127.0.0.1:' + port + '\r\n', 400],
    ['Connection: close, \xa0keep-alive\r\n', 400],
    ['X-Opaque: \xff\r\n', 200],
  ] satisfies [string, number][]) {
    const request = head.replace(host, host + header) + chunk(body) + '0\r\n\r\n'
    const reply = await raw(t, port, Buffer.from(request, 'latin1')).done
    protocolAssert.equal(Number(reply.split(' ')[1]), want)
  }
  for (const size of [8192, 8193]) {
    const base = head.replace(host, host + 'X-Pad: z\r\n')
    const paddedHead = base.replace('X-Pad: ', 'X-Pad: ' + ' '.repeat(size - Buffer.byteLength(base)))
    protocolAssert.equal(Buffer.byteLength(paddedHead), size)
    protocolAssert.match(await raw(t, port, paddedHead + chunk(body) + '0\r\n\r\n').done,
      size === 8192 ? /^HTTP\/1\.1 200 / : /^HTTP\/1\.1 (400|431) /)
  }
  for (const expectation of ['100-continue', 'unsupported']) {
    const expectHead = head.replace(host, host + 'Expect: ' + expectation + '\r\n')
    const answer = await raw(t, port, expectHead).done
    protocolAssert.match(answer, /^HTTP\/1\.1 400 /)
    protocolAssert.deepEqual(json(answer.split('\r\n\r\n')[1] ?? ''), {error: 'invalid_request'})
  }
  const noBody = await raw(t, port, 'HEAD /token HTTP/1.1\r\n' + host + 'Connection: Upgrade\r\nUpgrade: x\r\n\r\n').done
  protocolAssert.match(noBody, /^HTTP\/1\.1 405 /)
  protocolAssert.match(noBody, /\r\nAllow: POST\r\n/i)
  protocolAssert.equal(noBody.split('\r\n\r\n')[1], '')
  const badHost = await raw(t, port, head.replace(at(port), 'http://127.0.0.1:1') + '0\r\n\r\n').done
  protocolAssert.match(badHost, /^HTTP\/1\.1 400 /)
  const old = await raw(t, port, head.replace('HTTP/1.1', 'HTTP/1.0') + '0\r\n\r\n').done
  protocolAssert.match(old, /^HTTP\/1\.1 400 /)
})

test('integration: invalid environment imports are silent and identical peers fail startup', async t => {
  const imports = ['sts', 'front', 'resource'].map(name => 'import "./' + name + '.mts";').join('')
  protocolAssert.deepEqual(await child(t, ['--input-type=module', '-e', imports], {
    KEY_DIR: '/absent', PORT: 'wrong', STS_ORIGIN: 'invalid', RESOURCE_ORIGIN: 'invalid',
  }).result(), {code: 0, stdout: '', stderr: ''})
  const {dir} = await bootstrap(t)
  const identical = await child(t, ['front.mts'], {
    STS_ORIGIN: 'http://127.0.0.1:80', RESOURCE_ORIGIN: 'http://127.0.0.1', KEY_DIR: dir,
  }).result()
  protocolAssert.deepEqual(identical, {code: 1, stdout: '', stderr: 'front_failed\n'})
})

test('integration: child readiness rejects trailing fields and extra startup lines', async t => {
  for (const output of ['READY front 19190 extra-data', 'unexpected startup output\nREADY front 19190']) {
    const script = 'console.log(' + JSON.stringify(output) + '); setInterval(() => {}, 1000);'
    await assert.rejects(child(t, ['-e', script]).port('front'), /Invalid readiness output/)
  }
})

test('integration: fixture joins a child whose descendant inherited its pipes', async t => {
  requireReaper()
  const script = `
    const {spawn} = require('node:child_process');
    const descendant = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {stdio: 'inherit'});
    descendant.unref();
    console.log('parent exited');
  `
  protocolAssert.deepEqual(await child(t, ['-e', script]).result(), {code: 0, stdout: 'parent exited\n', stderr: ''})
})

test('integration: front rejects invalid local actor configuration before readiness', async t => {
  const {dir, user} = await bootstrap(t)
  const file = join(dir, 'actor.jwt')
  const now = nowSeconds()
  for (const token of [
    'A'.repeat(4090) + '.AA.AA',
    compactLimit,
    user,
    signToken('actor+jwt', {...actor, iat: now - 300, exp: now}, loadKey(dir, 'private')),
    signToken('actor+jwt', {...actor, iat: now, exp: now + 300},
      generateKeyPairSync('ec', {namedCurve: 'prime256v1'}).privateKey),
  ]) {
    await writeFile(file, token)
    protocolAssert.deepEqual(await child(t, ['front.mts'], {
      KEY_DIR: dir, STS_ORIGIN: at(1), RESOURCE_ORIGIN: at(2),
    }).result(), {code: 1, stdout: '', stderr: 'front_failed\n'})
  }
})

test('integration: both front hops share the deadline through framed body end', async t => {
  const {dir, user, file} = await bootstrap(t)
  const payload = makeAccess(dir)
  function slow(socket: Socket, later: Later, bytes: Buffer): undefined {
    later(320, () => {
      socket.end(bytes.subarray(-1))
      return undefined
    })
    socket.write(bytes.subarray(0, -1))
    return undefined
  }
  const sts = await peer(t, (socket, _input, later) => slow(socket, later, wire(200, payload, cache)))
  const resource = await peer(t, (socket, _input, later) => slow(socket, later, wire(200, JSON.stringify(expected))),
    {expectCancellationReset: true})
  const port = await child(t, ['front.mts'], {
    KEY_DIR: dir, STS_ORIGIN: at(sts.port), RESOURCE_ORIGIN: at(resource.port),
  }).port('front')
  const result = await http(t, port, '/value', {token: user})
  protocolAssert.equal(result.status, 504)
  protocolAssert.deepEqual(result.value, envelope('timeout'))
  protocolAssert.equal(sts.requests(), 1)
  protocolAssert.equal(resource.requests(), 1)
  await until(t, () => sts.open() === 0 && resource.open() === 0)

  const silent = await peer(t, () => undefined, {expectCancellationReset: true})
  const cli = await child(t, ['front.mts', '--run', file], {FRONT_ORIGIN: at(silent.port)}).result()
  protocolAssert.deepEqual(cli, {code: 1, stdout: '', stderr: 'front_failed\n'})
  protocolAssert.equal(silent.requests(), 1)
  await until(t, () => silent.open() === 0)
})

test('integration: an empty chunked GET has a separate receive and relay deadline', async t => {
  const {dir, user} = await bootstrap(t)
  const payload = makeAccess(dir)
  const marker = join(dirname(dir), 'body-read-started')
  const preload = `
    import {IncomingMessage} from 'node:http';
    import {writeFileSync} from 'node:fs';
    const on = IncomingMessage.prototype.on;
    IncomingMessage.prototype.on = function (event, listener) {
      const result = on.call(this, event, listener);
      if (this.url === '/value' && event === 'data') writeFileSync(process.env.BODY_READ_MARKER, '');
      return result;
    };
  `
  const sts = await peer(t, (socket, _input, later) => {
    later(175, () => {
      socket.end(wire(200, payload, cache))
      return undefined
    })
    return undefined
  })
  const resource = await peer(t, socket => {
    socket.end(wire(200, JSON.stringify(expected)))
    return undefined
  })
  const service = child(t, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), 'front.mts'], {
    KEY_DIR: dir, STS_ORIGIN: at(sts.port), RESOURCE_ORIGIN: at(resource.port), BODY_READ_MARKER: marker,
  })
  const port = await service.port('front')
  const client = raw(t, port, 'GET /value HTTP/1.1\r\nHost: 127.0.0.1:' + port +
    '\r\nAuthorization: Bearer ' + user + '\r\nTransfer-Encoding: chunked\r\n\r\n')
  await until(t, () => existsSync(marker))
  await ownedWait(t, 375)
  client.socket.write('0\r\n\r\n')

  const reply = await client.done
  protocolAssert.match(reply, /^HTTP\/1\.1 200 /)
  protocolAssert.equal(reply.slice(reply.indexOf('\r\n\r\n') + 4), JSON.stringify(expected))
  protocolAssert.equal(sts.requests(), 1)
  protocolAssert.equal(resource.requests(), 1)
})

test('integration: pipelined Upgrade leaves the pending front response intact', async t => {
  const {dir, user} = await bootstrap(t)
  const payload = makeAccess(dir)
  const resource = await peer(t, socket => { socket.end(wire(200, JSON.stringify(expected))); return undefined })
  const sts = await peer(t, (socket, _input, later) => {
    later(100, () => {
      socket.end(wire(200, payload, cache))
      return undefined
    })
    return undefined
  })
  const port = await child(t, ['front.mts'], {
    KEY_DIR: dir, STS_ORIGIN: at(sts.port), RESOURCE_ORIGIN: at(resource.port),
  }).port('front')
  const first = 'GET /value HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nAuthorization: Bearer ' + user + '\r\n'
  const client = raw(t, port, first + '\r\n' + first + 'Connection: Upgrade\r\nUpgrade: x\r\n\r\n', true)
  const reply = await client.done
  protocolAssert.match(reply, /^HTTP\/1\.1 200 /)
  protocolAssert.equal(reply.slice(reply.indexOf('\r\n\r\n') + 4), JSON.stringify(expected))
  protocolAssert.equal(sts.requests(), 1)
  protocolAssert.equal(resource.requests(), 1)
})

test('integration: peer teardown reports the original delayed reply failure after cleanup', async t => {
  const cause = new Error('delayed fixture failure')
  let attempted = false
  const upstream = await peer(t, (_socket, _input, later) => {
    later(1000, () => { throw new Error('Cancelled timer ran') })
    later(10, () => {
      attempted = true
      throw cause
    })
    return undefined
  })
  const caller = raw(t, upstream.port, 'GET / HTTP/1.1\r\nHost: localhost\r\n\r\n')
  await until(t, () => attempted)
  await assert.rejects(upstream.close(), error => error === cause)
  protocolAssert.equal(upstream.open(), 0)
  protocolAssert.equal(upstream.pendingTimers(), 0)
  protocolAssert.equal(await caller.done, '')
  protocolAssert.equal(caller.socket.destroyed, true)
})

test('unit: cleanup joins every resource after failure in reverse acquisition order', async () => {
  const scope = cleanupStack();
  const order: string[] = [];
  const cause = new Error('original fixture failure');
  scope.add(() => {order.push('directory');});
  scope.add(async () => {order.push('peer'); throw cause;});
  scope.add(() => {order.push('child');});
  await assert.rejects(scope.close(), error => error === cause);
  protocolAssert.deepEqual(order, ['child', 'peer', 'directory']);
});

test('unit: wire retains decoded bytes through chunked EOF with valid coding OWS', () => {
  const wire = new FramedWire();
  wire.push(Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\t\r\n\r\n2\r\n{}\r\n0\r\n\r\n'));
  wire.begin('chunked');
  protocolAssert.equal(wire.bodyComplete, true);
  protocolAssert.deepEqual(wire.responsePayload, Buffer.from('{}'));
});

test('integration: valid chunk coding OWS completes before TCP FIN', async t => {
  const upstream = await peer(t, socket => {
    socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\nTransfer-Encoding: chunked\t\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n');
    return undefined;
  });
  const controller = new AbortController();
  let call: ReturnType<typeof profileOutbound> | undefined;
  cleanup(t, async () => {
    controller.abort();
    await call?.catch(() => {});
  });
  call = profileOutbound(new URL(at(upstream.port) + '/value'), {
    method: 'GET', end: profileDeadline(), signal: AbortSignal.any([t.signal, controller.signal]), statuses: [200],
  });
  const result = await call;
  protocolAssert.equal(result.status, 200);
  protocolAssert.equal(result.text, '{}');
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
    protocolAssert.deepEqual(bytes, expected, 'split at byte ' + split);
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
  protocolAssert.match(reply, /^HTTP\/1\.1 200 /);
  protocolAssert.match(reply, /\{"bytes":3\}/);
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
    const controller = new AbortController();
    let call: ReturnType<typeof joinedOutbound> | undefined;
    const release = async () => {
      created.unsubscribe(observe);
      controller.abort();
      localRequest?.destroy();
      await call?.catch(() => {});
      await requestClose;
      await socketClose;
    };
    cleanup(t, release);
    created.subscribe(observe);
    try {
      call = joinedOutbound(new URL(at(server.port) + '/value'), {
        method: 'GET', end: joinedDeadline(), signal: AbortSignal.any([t.signal, controller.signal]), statuses: [200],
      });
      if (valid) protocolAssert.equal((await call).text, '{}');
      else await assert.rejects(call, error => error instanceof ObservedFault && error.status === 502);
      protocolAssert.equal(requestClosed, true);
      protocolAssert.equal(socketClosed, true);
    } finally {
      await release();
    }
  }
});

test('unit: peer origin never maps configured port zero to a protocol default', () => {
  for (const value of ['http://127.0.0.1:0', 'https://127.0.0.1:0']) assert.throws(() => checkedPeerOrigin(value));
  protocolAssert.equal(checkedPeerOrigin('http://127.0.0.1:80'), 'http://127.0.0.1');
});


test('unit: syntactically valid compact credentials leave JWT structure checks to STS', () => {
  protocolAssert.equal(bearer('Bearer AA.AA.AA'), 'AA.AA.AA');
  protocolAssert.equal(Buffer.byteLength(compactLimit), 4096);
  protocolAssert.equal(bearer('Bearer ' + compactLimit), compactLimit);
});


test('unit: maximum lexical subject and bounded actor fit the complete encoded exchange form', () => {
  const maximumActor = 'A'.repeat(683) + '.' + 'A'.repeat(2731) + '.' + compactSignature;
  protocolAssert.equal(Buffer.byteLength(compactLimit), 4096);
  protocolAssert.equal(Buffer.byteLength(maximumActor), 3502);
  const body = new URLSearchParams(Object.entries(exchangeForm(compactLimit, maximumActor))).toString();
  protocolAssert.equal(Buffer.byteLength(body), 8001);
  assert.ok(Buffer.byteLength(body) <= 8192);
});


test('integration: CLI accepts timely final framed EOF when local close crosses the cutoff', {timeout: 15000}, async t => {
  const {file} = await bootstrap(t);
  const resource = await peer(t, socket => { socket.write(wire(200, JSON.stringify(expected))); return undefined; });
  const cli = child(t, ['--import', './test/hold-final-close.mts', 'front.mts', '--run', file],
    {FRONT_ORIGIN: at(resource.port)});
  protocolAssert.deepEqual(await cli.result(), {code: 0, stdout: JSON.stringify(expected) + '\n', stderr: 'final_socket_closed\n'});
  protocolAssert.equal(resource.requests(), 1);
});

for (const valid of [true, false]) {
  test(`integration: front preserves a timely ${valid ? 'valid' : 'malformed'} resource reply across late local close`, async t => {
    const {dir, user} = await bootstrap(t);
    const sts = await child(t, ['sts.mts'], {KEY_DIR: dir}).port('sts');
    const resource = valid
      ? await child(t, ['resource.mts'], {KEY_DIR: dir}).port('resource')
      : (await peer(t, socket => {
          socket.write(wire(200, '{"value":"delegated"}'));
          return undefined;
        })).port;
    const front = await child(t, ['--import', './test/hold-final-close.mts', 'front.mts'], {
      KEY_DIR: dir, STS_ORIGIN: at(sts), RESOURCE_ORIGIN: at(resource),
    }).port('front');
    const started = performance.now();
    const result = await http(t, front, '/value', {token: user});
    assert.ok(performance.now() - started >= 500, 'Front replied before the held close crossed the cutoff');
    protocolAssert.equal(result.status, valid ? 200 : 502);
    protocolAssert.deepEqual(result.value, valid ? expected : envelope('upstream_failure'));
  });
}

test('unit: validated exchange reply retains the issued-at bound for a later clock rollback', () => {
  const {privateKey, publicKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  const now = nowSeconds();
  const claims = delegate({...subject, iat: now, exp: now + 60},
    {...actor, iat: now, exp: now + 60}, request, now);
  const token = signToken('at+jwt', claims, privateKey);
  const validated = tokenFrom({
    status: 200,
    headers: new Map([['cache-control', 'no-store'], ['pragma', 'no-cache']]),
    text: JSON.stringify({access_token: token, issued_token_type: ACCESS_TYPE,
      token_type: 'Bearer', expires_in: 30, scope: 'read:value'}),
  }, publicKey);
  assert.ok(validated);
  protocolAssert.equal(validated.token, token);
  protocolAssert.equal(liveClaimsAt(validated, now), true);
  protocolAssert.equal(liveClaimsAt(validated, now - 1), false);
  protocolAssert.equal(liveClaimsAt(validated, now + 30), false);
  protocolAssert.equal(liveClaimsAt(validated, NaN), false);
});

test('integration: repeated SIGTERM lets front join its outbound socket during shutdown', async t => {
  const {dir, user} = await bootstrap(t);
  const sts = await child(t, ['sts.mts'], {KEY_DIR: dir}).port('sts');
  const resource = await peer(t, () => undefined, {expectCancellationReset: true});
  const front = child(t, ['--import', './test/hold-final-close.mts', 'front.mts'], {
    KEY_DIR: dir, STS_ORIGIN: at(sts), RESOURCE_ORIGIN: at(resource.port),
    HOLD_FINAL_CLOSE_BARRIER: 'shutdown',
  });
  const port = await front.port('front');
  const caller = raw(t, port, 'GET /value HTTP/1.1\r\nHost: 127.0.0.1:' + port +
    '\r\nAuthorization: Bearer ' + user + '\r\nConnection: close\r\n\r\n');
  await until(t, () => resource.requests() === 1);
  front.signal('SIGTERM');
  await until(t, () => front.stderr() === 'final_close_held\n');
  front.signal('SIGTERM');
  const stderr = 'final_close_held\nsecond_shutdown_signal\nfinal_socket_closed\n';
  protocolAssert.deepEqual(await front.result(stderr), {code: 0, stdout: 'READY front ' + port + '\n', stderr});
  await caller.done;
  await until(t, () => resource.open() === 0);
  protocolAssert.equal(resource.requests(), 1);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`integration: CLI handles ${signal} while the peer is pending`, async t => {
    const {file} = await bootstrap(t);
    const pending = await peer(t, () => undefined, {expectCancellationReset: true});
    const cli = child(t, ['front.mts', '--run', file], {FRONT_ORIGIN: at(pending.port)});
    await until(t, () => pending.requests() === 1);
    cli.signal(signal);
    protocolAssert.deepEqual(await cli.result(), {code: 1, stdout: '', stderr: 'front_failed\n'});
    await until(t, () => pending.open() === 0);
    protocolAssert.equal(pending.requests(), 1);
  });

  test(`integration: CLI handles ${signal} during final socket cleanup without printing success`, async t => {
    const {file} = await bootstrap(t);
    const final = await peer(t, socket => {
      socket.write(wire(200, JSON.stringify(expected)));
      return undefined;
    });
    const cli = child(t, ['--import', './test/hold-final-close.mts', 'front.mts', '--run', file], {
      FRONT_ORIGIN: at(final.port), HOLD_FINAL_CLOSE_BARRIER: '1',
    });
    await until(t, () => cli.stderr() === 'final_close_held\n');
    cli.signal(signal);
    protocolAssert.deepEqual(await cli.result(), {
      code: 1, stdout: '', stderr: 'final_close_held\nfinal_socket_closed\nfront_failed\n',
    });
    await until(t, () => final.open() === 0);
    protocolAssert.equal(final.requests(), 1);
  });
}

test('integration: STS rejects a clock rollback after delegated signing', async t => {
  const {dir, user, actor: service} = await bootstrap(t);
  const sts = await child(t, ['--import', './test/rollback-clock.mts', 'sts.mts'], {
    KEY_DIR: dir, ROLLBACK_CLOCK: 'sign',
  }).port('sts');
  const reply = await http(t, sts, '/token', {body: encode(exchangeForm(user, service))});
  protocolAssert.equal(reply.status, 400);
  protocolAssert.deepEqual(reply.value, {error: 'invalid_grant'});
});

test('integration: resource rejects a clock rollback after access verification', async t => {
  const {dir} = await bootstrap(t);
  const now = nowSeconds();
  const access = delegate(subject, actor, request, 40);
  const token = signToken('at+jwt', {...access, iat: now, exp: now + 30}, loadKey(dir, 'private'));
  const resource = await child(t, ['--import', './test/rollback-clock.mts', 'resource.mts'], {
    KEY_DIR: dir, ROLLBACK_CLOCK: 'verify',
  }).port('resource');
  const reply = await http(t, resource, '/value', {token});
  protocolAssert.equal(reply.status, 401);
  protocolAssert.deepEqual(reply.value, envelope('invalid_token'));
});

test('integration: front rejects a clock rollback after a successful resource hop', async t => {
  const {dir, user} = await bootstrap(t);
  const payload = makeAccess(dir);
  const sts = await peer(t, socket => { socket.end(wire(200, payload, cache)); return undefined; });
  const resource = await peer(t, socket => {
    socket.end(wire(200, JSON.stringify(expected)));
    return undefined;
  });
  const front = await child(t, ['--import', './test/rollback-clock.mts', 'front.mts'], {
    KEY_DIR: dir, STS_ORIGIN: at(sts.port), RESOURCE_ORIGIN: at(resource.port), ROLLBACK_CLOCK: 'verify',
  }).port('front');
  const reply = await http(t, front, '/value', {token: user});
  protocolAssert.equal(reply.status, 502);
  protocolAssert.deepEqual(reply.value, envelope('upstream_failure'));
  protocolAssert.equal(sts.requests(), 1);
  protocolAssert.equal(resource.requests(), 1);
});

test('unit: peer token JSON errors retain upstream 502', () => {
  const key = generateKeyPairSync('ec', {namedCurve: 'prime256v1'}).publicKey;
  const headers = new Map([['cache-control', 'no-store'], ['pragma', 'no-cache']]);
  for (const text of ['{', '{}', '{"scope":"a","sc\\u006fpe":"b"}']) {
    assert.throws(() => tokenFrom({status: 200, text, headers}, key), error => error instanceof ObservedFault && error.status === 502);
  }
});
