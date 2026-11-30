import assert from 'node:assert/strict'
import { once } from 'node:events'
import { ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { hasMedia, normalizeDocument, patchMedia, validateDocument } from '../contract.mts'
import { decodeJson } from '../json.mts'
import type { Json } from '../patch.mts'
import { escapeStrings } from './fixture.mts'
import { child, cleanup, rawHttp, start, until, within } from './process.mts'
import { PeerBody, WireHead } from '../wire.mts'
import { applyPatch, parseOperations, parsePointer } from '../patch.mts'

test('unit: child reports a queued spawn failure without output pipes', { timeout: 2000 }, async t => {
  const failure = Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' })
  const processChild = Object.assign(new ChildProcess(), {
    exitCode: -24,
    kill: () => assert.fail('Cleanup tried to signal a process that never started'),
  })
  let uncaught: unknown
  const launch = child(t, [], {}, () => {
    process.nextTick(() => {
      try { processChild.emit('error', failure) } catch (error) { uncaught = error }
      processChild.emit('close', -24, null)
    })
    return processChild
  })
  await assert.rejects(launch, error => error === failure)
  assert.equal(uncaught, undefined)
})

test('unit: owned child cleanup surfaces a pipe error after readiness', { timeout: 4000 }, async () => {
  const releases: (() => unknown)[] = []
  const owner = { after: (release: () => unknown) => { releases.push(release) } }
  const failure = new Error('stdout failed after readiness')
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const processChild = Object.assign(new ChildProcess(), {
    pid: 1, stdout, stderr,
    kill: () => {
      stdout.end()
      stderr.end()
      processChild.emit('close', null, 'SIGTERM')
      return true
    },
  })
  const run = await child(owner, [], {}, () => processChild)
  try {
    const ready = once(run.stream, 'data')
    stdout.write('ready\n')
    assert.deepEqual(await ready, ['ready\n'])
    stdout.emit('error', failure)
  } finally {
    await assert.rejects(async () => {
      for (const release of releases) await release()
    }, error => error instanceof AggregateError && error.errors[0] === failure && stdout.writableEnded)
  }
})

test('unit: stop and teardown report a child crash after readiness', async () => {
  const releases: (() => unknown)[] = []
  const owner = { after: (release: () => unknown) => { releases.push(release) } }
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const processChild = Object.assign(new ChildProcess(), {
    pid: 1, stdout, stderr,
    kill: () => assert.fail('Cleanup tried to signal an exited process'),
  })
  const run = await child(owner, [], {}, () => processChild)
  try {
    const ready = once(run.stream, 'data')
    stdout.write('ready\n')
    await ready
    Object.assign(processChild, { exitCode: 1 })
    stdout.end()
    stderr.end()
    processChild.emit('close', 1, null)
    await assert.rejects(run.stop(), /Unexpected child exit.*code=1/)
  } finally {
    await assert.rejects(async () => {
      for (const release of releases) await release()
    }, /Unexpected child exit.*code=1/)
  }
})

for (const scenario of ['graceful', 'deliberate SIGTERM', 'acknowledged startup failure', 'unexpected SIGTERM', 'SIGKILL fallback']) {
  test(`unit: child cleanup handles ${scenario}`, { timeout: 3000 }, async () => {
    const releases: (() => unknown)[] = []
    const owner = { after: (release: () => unknown) => { releases.push(release) } }
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const processChild = Object.assign(new ChildProcess(), {
      pid: 1, stdout, stderr,
      kill: (signal: NodeJS.Signals) => {
        if (scenario === 'SIGKILL fallback' && signal === 'SIGTERM') return true
        assert.equal(signal, scenario === 'SIGKILL fallback' ? 'SIGKILL' : 'SIGTERM')
        close(null, signal)
        return true
      },
    })
    function close(code: number | null, signal: NodeJS.Signals | null): void {
      Object.assign(processChild, { exitCode: code, signalCode: signal })
      stdout.end()
      stderr.end()
      processChild.emit('close', code, signal)
    }
    const run = await child(owner, [], {}, () => processChild)
    try {
      if (scenario === 'graceful') close(0, null)
      if (scenario === 'unexpected SIGTERM') close(null, 'SIGTERM')
      if (scenario === 'acknowledged startup failure') {
        close(1, null)
        const outcome = await run.exited
        assert.deepEqual(outcome, { code: 1, signal: null })
        run.acknowledgeExit(outcome)
      }
    } finally {
      const release = async () => {
        for (const dispose of releases) await dispose()
      }
      if (scenario === 'unexpected SIGTERM') {
        await assert.rejects(release, /Unexpected child exit.*signal=SIGTERM/)
      } else if (scenario === 'SIGKILL fallback') {
        await assert.rejects(release, /Unexpected child exit.*signal=SIGKILL/)
      } else {
        await release()
      }
    }
  })
}

test('unit: document normalization returns an independent JSON tree without hidden functions', () => {
  const input = Object.defineProperty({}, 'x', { value: () => null })
  const document = normalizeDocument(input)
  assert.deepEqual(document, {})
  assert.notStrictEqual(document, input)
  assert.ok(document !== null && typeof document === 'object')
  assert.equal(Object.hasOwn(document, 'x'), false)
})

for (const [shape, input] of [
  ['hidden function', { nested: Object.defineProperty({}, 'toJSON', { value: assert.fail }) }],
  ['symbol key', { [Symbol('extra')]: assert.fail }],
  ['hidden accessor', Object.defineProperty({}, 'x', { get: assert.fail })],
  ['enumerable accessor', Object.defineProperty({}, 'x', { get: assert.fail, enumerable: true })],
  ['array extra field', Object.assign([null], { extra: true })],
] as const) {
  test(`unit: document assertion rejects ${shape} without invoking hooks`, () => {
    assert.throws(() => validateDocument(input), { status: 400 })
  })
}

test('unit: document assertion narrows an unknown input for the patch engine', () => {
  const input: unknown = { count: 1 }
  validateDocument(input)
  assert.deepEqual(applyPatch(input, [{ op: 'replace', path: '/count', value: 2 }]), { count: 2 })
})

test('unit: a hidden path cannot bypass the operation byte limit', () => {
  const value = [...Array.from({ length: 15 }, () => 'a'.repeat(256)), 'b'.repeat(177)]
  const operation = { op: 'add', path: '', value }
  assert.equal(Buffer.byteLength(JSON.stringify(operation)), 4097)
  Object.defineProperty(operation, 'path', { enumerable: false })
  assert.throws(() => applyPatch(null, [operation]), { status: 400 })
})

for (const [field, operation] of [
  ['op', { op: 'add', path: '', value: 1 }],
  ['from', { op: 'copy', path: '/b', from: '/a' }],
  ['value', { op: 'add', path: '/b', value: 1 }],
] as const) {
  test(`unit: patch rejects a hidden ${field} operation field`, () => {
    Object.defineProperty(operation, field, { enumerable: false })
    assert.throws(() => applyPatch({ a: 1 }, [operation]), { status: 400 })
  })
}

test('unit: poll deadline aborts the active predicate and waits for cleanup', { timeout: 1000 }, async () => {
  let cleaned = false
  await assert.rejects(until(async (signal?: AbortSignal) => {
    assert.ok(signal, 'Poll must supply a cancellation signal')
    await once(signal, 'abort')
    await new Promise<void>(resolve => setImmediate(resolve))
    cleaned = true
    signal.throwIfAborted()
    return false
  }, 30), /Condition did not become true before deadline/)
  assert.equal(cleaned, true)
})

test('unit: patch rollback preserves input when final test fails', () => {
  const input = { a: 1 }
  assert.throws(() => applyPatch(input, [
    { op: 'replace', path: '/a', value: 2 },
    { op: 'test', path: '/a', value: 1 },
  ]), { status: 409 })
  assert.deepEqual(input, { a: 1 })
})

test('unit: move within array uses post-removal index', () => {
  assert.deepEqual(applyPatch({ a: [0, 1, 2] }, [{ op: 'move', from: '/a/0', path: '/a/2' }]), { a: [1, 2, 0] })
})

test('unit: pointer escapes and own __proto__ data', () => {
  assert.deepEqual(parsePointer('/a~1b/~0'), ['a/b', '~'])
  const result = applyPatch({}, [{ op: 'add', path: '/__proto__', value: { x: 1 } }])
  assert.deepEqual(result, { ['__proto__']: { x: 1 } })
  assert.throws(() => applyPatch({}, [{ op: 'test', path: '/constructor', value: null }]), { status: 409 })
})

test('unit: intermediate limit rejects even if later operation shrinks', () => {
  const original = Array.from({ length: 127 }, () => 0)
  assert.throws(() => applyPatch(original, [
    { op: 'add', path: '/-', value: 0 },
    { op: 'remove', path: '/0' },
  ]), { status: 413 })
})

test('unit: root replacement and structural test use JSON values', () => {
  assert.deepEqual(applyPatch(null, [
    { op: 'replace', path: '', value: { a: true, b: 0.5 } },
    { op: 'test', path: '', value: { b: 0.5, a: true } },
  ]), { a: true, b: 0.5 })
  assert.equal(applyPatch(false, []), false)
})

test('unit: copy creates independent nodes', () => {
  assert.deepEqual(applyPatch({ a: { x: 1 } }, [
    { op: 'copy', from: '/a', path: '/b' },
    { op: 'replace', path: '/b/x', value: 2 },
  ]), { a: { x: 1 }, b: { x: 2 } })
})

test('unit: exact pointer, operation and document bounds', () => {
  const accepted = '/' + 'é'.repeat(127) + 'x'
  assert.equal(parsePointer(accepted).length, 1)
  assert.throws(() => parsePointer(accepted + 'x'), { status: 400 })
  assert.equal(parsePointer('/'.repeat(8)).length, 8)
  assert.throws(() => parsePointer('/'.repeat(9)), { status: 400 })
  assert.throws(() => parsePointer('/~2'), { status: 400 })

  const operations = Array.from({ length: 16 }, () => ({ op: 'test', path: '', value: null }))
  assert.equal(applyPatch(null, operations), null)
  assert.throws(() => applyPatch(null, [...operations, operations[0]]), { status: 400 })

  validateDocument('é'.repeat(128))
  assert.throws(() => validateDocument('é'.repeat(128) + 'x'), { status: 413 })
  validateDocument(Array.from({ length: 127 }, () => null))
  assert.throws(() => validateDocument(Array.from({ length: 128 }, () => null)), { status: 413 })
  const nested = (n: number): Json => n === 0 ? 0 : [nested(n - 1)]
  validateDocument(nested(8))
  assert.throws(() => validateDocument(nested(9)), { status: 413 })
  const document = [...Array.from({ length: 15 }, () => 'a'.repeat(256)), 'b'.repeat(207)]
  assert.equal(Buffer.byteLength(JSON.stringify(document)), 4096)
  validateDocument(document)
  assert.throws(() => validateDocument([...document.slice(0, -1), 'b'.repeat(208)]), { status: 413 })
  const opValue = [...document.slice(0, -1), 'b'.repeat(207 - Buffer.byteLength('{"op":"add","path":"","value":}'))]
  const add = { op: 'add', path: '', value: opValue }
  assert.equal(Buffer.byteLength(JSON.stringify(add)), 4096)
  assert.deepEqual(applyPatch(null, [add]), opValue)
  assert.throws(() => applyPatch(null, [{ ...add, value: [...opValue.slice(0, -1), opValue.at(-1) + 'x'] }]), { status: 413 })
  validateDocument(Number.MAX_SAFE_INTEGER)
  validateDocument(-Number.MAX_SAFE_INTEGER)
  assert.throws(() => validateDocument(Number.MAX_SAFE_INTEGER + 1), { status: 400 })
  assert.throws(() => validateDocument(-Number.MAX_SAFE_INTEGER - 1), { status: 400 })
})

test('unit: pointer traversal keeps array indexes canonical and move out of descendants', () => {
  assert.throws(() => applyPatch([0], [{ op: 'remove', path: '/00' }]), { status: 409 })
  assert.throws(() => applyPatch([0], [{ op: 'test', path: '/-', value: 0 }]), { status: 409 })
  assert.deepEqual(applyPatch([0], [{ op: 'add', path: '/-', value: 1 }]), [0, 1])
  assert.deepEqual(applyPatch([0, 1, 2], [{ op: 'move', from: '/2', path: '/0' }]), [2, 0, 1])
  assert.throws(() => applyPatch({ 'a/b': {} }, [{ op: 'move', from: '/a~1b', path: '/a~1b/child' }]), { status: 409 })
  assert.throws(() => applyPatch(null, [{ op: 'remove', path: '' }]), { status: 409 })
  assert.throws(() => applyPatch(null, [{ op: 'test', path: '', value: null, extra: true }]), { status: 400 })
  assert.throws(() => applyPatch(null, [{ op: { toString: null }, path: '', value: null }]), { status: 400 })
  assert.deepEqual(applyPatch(null, [{ op: 'test', path: '', value: null }]), null)
  assert.deepEqual(applyPatch(-0, [{ op: 'test', path: '', value: 0 }]), -0)
})

test('unit: JSON decoder rejects duplicate decoded keys and fatal UTF-8', () => {
  assert.throws(() => decodeJson(Buffer.from('{"a":0,"\\u0061":1}')), { status: 400 })
  assert.throws(() => decodeJson(Buffer.from([0x22, 0xc3, 0x22])), { status: 400 })
  assert.deepEqual(decodeJson(Buffer.from('{"a":{"a":1},"b":"a\\\"b"}')), { a: { a: 1 }, b: 'a"b' })
})

async function body(response: Response): Promise<unknown> { return await response.json() }

function exchange(url: string, init: RequestInit = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 2300)
  const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
  const response = Promise.resolve().then(() => fetch(url, { ...init, signal }))
  return {
    response,
    async release(): Promise<void> {
      clearTimeout(timer)
      controller.abort()
      const received = await response.catch(() => undefined)
      if (received?.body && !received.body.locked) await received.body.cancel().catch(() => {})
    },
  }
}

function get(t: TestContext, origin: string, path = '/document', init?: RequestInit): Promise<Response> {
  const request = exchange(origin + path, init)
  cleanup(t, request.release)
  return request.response
}

function sendPatch(t: TestContext, origin: string, operations: string | Buffer, tag = '"v0"', signal?: AbortSignal): Promise<Response> {
  return get(t, origin, '/document', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json-patch+json', 'if-match': tag },
    body: typeof operations === 'string' ? operations : new Uint8Array(operations),
    ...(signal ? { signal } : {}),
  })
}

async function expectError(response: Response, status: number, code: string): Promise<void> {
  assert.equal(response.status, status)
  assert.equal(response.headers.get('content-type'), 'application/json;charset=utf-8')
  assert.deepEqual(await body(response), { error: { code, message: code } })
}

test('integration: concurrent preconditions allow one commit and restart preserves rollback', { timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'json-patch-'))
  cleanup(t, () => rm(dir, { recursive: true, force: true }))
  const database = join(dir, 'store.sqlite')
  const store = await start(t, 'store.mts', { DB_PATH: database })
  const gateway = await start(t, 'gateway.mts', { STORE_ORIGIN: store.origin })
  const patch = '[{"op":"move","from":"/items/0","path":"/items/2"}]'
  const caller = new AbortController()
  const requests: Promise<Response>[] = []
  cleanup(t, async () => {
    caller.abort()
    await Promise.allSettled(requests)
  })
  for (let index = 0; index < 2; index++) {
    const request = sendPatch(t, gateway.origin, patch, '"v0"', caller.signal)
    void request.catch(() => {})
    requests.push(request)
  }
  const results = await Promise.all(requests)
  const [success, stale] = results.sort((left, right) => left.status - right.status)
  assert.ok(success && stale)
  assert.equal(success.status, 200)
  assert.equal(success.headers.get('etag'), '"v1"')
  assert.deepEqual(await body(success), { version: 1, document: { items: [1, 2, 0] } })
  await expectError(stale, 412, 'precondition_failed')
  await expectError(await sendPatch(t, gateway.origin, '[]'), 412, 'precondition_failed')
  await expectError(await sendPatch(t, gateway.origin,
    '[{"op":"replace","path":"","value":false},{"op":"test","path":"","value":true}]', '"v1"'), 409, 'patch_conflict')
  const tooManyNodes = JSON.stringify([
    { op: 'replace', path: '', value: Array.from({ length: 124 }, () => null) },
    ...Array.from({ length: 4 }, () => ({ op: 'add', path: '/-', value: false })),
  ])
  await expectError(await sendPatch(t, gateway.origin, tooManyNodes, '"v1"'), 413, 'too_large')
  await store.stop()
  const restarted = await start(t, 'store.mts', { DB_PATH: database })
  const snapshot = await get(t, restarted.origin)
  assert.equal(snapshot.headers.get('etag'), '"v1"')
  assert.deepEqual(await body(snapshot), { version: 1, document: { items: [1, 2, 0] } })
  const empty = await sendPatch(t, restarted.origin, '[]', '"v1"')
  assert.equal(empty.headers.get('etag'), '"v2"')
  assert.deepEqual(await body(empty), { version: 2, document: { items: [1, 2, 0] } })
})

test('integration: store refuses to advance beyond the version ceiling', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'json-patch-ceiling-'))
  cleanup(t, () => rm(dir, { recursive: true, force: true }))
  const database = join(dir, 'store.sqlite')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(database)
  try {
    db.exec(`
      CREATE TABLE documents (id INTEGER PRIMARY KEY, version INTEGER NOT NULL, document TEXT NOT NULL);
      INSERT INTO documents VALUES (1, 1000000, 'false');
    `)
  } finally {
    db.close()
  }
  const store = await start(t, 'store.mts', { DB_PATH: database })
  await expectError(await sendPatch(t, store.origin, '[{"op":"replace","path":"","value":true}]', '"v1000000"'), 409, 'patch_conflict')
  const snapshot = await get(t, store.origin)
  assert.equal(snapshot.headers.get('etag'), '"v1000000"')
  assert.deepEqual(await body(snapshot), { version: 1000000, document: false })
})

test('integration: inbound wire and detached requests obey route, media and framing contracts', { timeout: 15000 }, async t => {
  const store = await start(t, 'store.mts', { DB_PATH: ':memory:' })
  const gateway = await start(t, 'gateway.mts', { STORE_ORIGIN: store.origin })
  for (const service of [store, gateway]) {
    await expectError(await get(t, service.origin, '/wrong'), 404, 'not_found')
    await expectError(await get(t, service.origin, '/document?unused=1'), 400, 'invalid_query')
    const method = await get(t, service.origin, '/document', { method: 'POST' })
    assert.equal(method.headers.get('allow'), 'GET, PATCH')
    await expectError(method, 405, 'method_not_allowed')
    const headers = { 'content-type': 'application/json-patch+json' }
    await expectError(await get(t, service.origin, '/document', { method: 'PATCH', headers, body: '[]' }), 428, 'precondition_required')
    await expectError(await sendPatch(t, service.origin, '[]', 'W/"v0"'), 412, 'precondition_failed')
    await expectError(await get(t, service.origin, '/document', {
      method: 'PATCH', headers: { ...headers, 'content-type': 'application/json', 'if-match': '"v0"' }, body: '[]',
    }), 415, 'unsupported_media_type')
    const base = 'Host: 127.0.0.1\r\nConnection: close\r\n'
    const request = (route: string, tail: string) => rawHttp(service.port, `${route} HTTP/1.1\r\n${base}${tail}`)
    const headerPrefix = 'GET /document HTTP/1.1\r\n' + base + 'X:'
    const exactHead = headerPrefix.padEnd(8187) + 'x\r\n\r\n'
    assert.equal(Buffer.byteLength(exactHead), 8192)
    assert.match(await rawHttp(service.port, exactHead), /^HTTP\/1\.1 200/)
    const oversizedHead = await rawHttp(service.port, exactHead.replace('X:', 'X: '))
    assert.match(oversizedHead, /^HTTP\/1\.1 431/)
    assert.match(oversizedHead, /"code":"headers_too_large"/)
    assert.match(await request('GET /document', 'X:\r\n'.repeat(2100) + '\r\n'), /^HTTP\/1\.1 431/)
    assert.match(await request('GET /document?', '\r\n'), /^HTTP\/1\.1 400/)
    assert.match(await request('GET /document', 'Content-Length: 1\r\n\r\nx'), /^HTTP\/1\.1 400/)
    assert.match(await request('GET /document', 'Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n'), /^HTTP\/1\.1 400/)
    const expect = await request('GET /document', 'Expect: 100-continue\r\n\r\n')
    assert.match(expect, /^HTTP\/1\.1 400/)
    const connect = await request('CONNECT 127.0.0.1:80', '\r\n')
    assert.match(connect, /^HTTP\/1\.1 405/)
    assert.match(connect, /Allow: GET, PATCH/i)
    assert.match(await rawHttp(service.port, 'GET /document HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n'), /^HTTP\/1\.1 400/)
    const rawPatch = (fields: string) => rawHttp(service.port, Buffer.from(
      `PATCH /document HTTP/1.1\r\n${base}${fields}\r\nContent-Length: 2\r\n\r\n[]`, 'latin1',
    ))
    const nbspTag = await rawPatch('If-Match: \u00a0"v0"\r\nContent-Type: application/json-patch+json')
    assert.match(nbspTag, /^HTTP\/1\.1 412/)
    assert.match(nbspTag, /"code":"precondition_failed"/)
    const nbspMedia = await rawPatch('If-Match: "v0"\r\nContent-Type: application/json-patch+json; charset=\u00a0utf-8')
    assert.match(nbspMedia, /^HTTP\/1\.1 415/)
    assert.match(nbspMedia, /"code":"unsupported_media_type"/)
    const oversizedOperation = JSON.stringify([
      { op: 'replace', path: '', value: Array<number>(125).fill(0) },
    ])
    await expectError(await sendPatch(t, service.origin, oversizedOperation), 413, 'too_large')
    const late = 'X:\r\n'.repeat(2005)
    const duplicate = await request('PATCH /document', 'If-Match: "v0"\r\n' + late + 'If-Match: "v0"\r\nContent-Length: 2\r\nContent-Type: application/json-patch+json\r\n\r\n[]')
    assert.match(duplicate, /^HTTP\/1\.1 400/)
    assert.match(duplicate, /"code":"duplicate_header"/)
    await expectError(await sendPatch(t, service.origin, Buffer.from([0x5b, 0xc3, 0x5d])), 400, 'invalid_json')
    await expectError(await sendPatch(t, service.origin, '[{"op":"add","path":"","value":{"x":1,"\\u0078":2}}]'), 400, 'invalid_json')
  }

  const escaped = escapeStrings(JSON.stringify([{ op: 'replace', path: '', value: {
    names: Array.from({ length: 5 }, () => 'é'.repeat(120)), enabled: true, other: null, value: 0.5,
  } }]))
  await expectError(await sendPatch(t, gateway.origin, escaped.padEnd(8193)), 413, 'too_large')
  const exact = await get(t, gateway.origin, '/document', {
    method: 'PATCH', headers: { 'if-match': '"v0"', 'content-type': 'application/json-patch+json; charset=utf-8' },
    body: escaped.padEnd(8192),
  })
  assert.equal(exact.status, 200)
  assert.equal(exact.headers.get('etag'), '"v1"')
  assert.deepEqual(await body(exact), { version: 1, document: {
    names: Array.from({ length: 5 }, () => 'é'.repeat(120)), enabled: true, other: null, value: 0.5,
  } })
})

async function setMode(t: TestContext, origin: string, mode: string, expected: string[] = []): Promise<void> {
  await counts(origin, expected)
  const response = await get(t, origin, '/mode/' + mode)
  assert.equal(response.status, 200)
  await response.arrayBuffer()
}

async function fixtureStats(origin: string, signal?: AbortSignal) {
  const request = exchange(origin + '/count', signal ? { signal } : undefined)
  try {
    const response = await request.response
    assert.equal(response.status, 200)
    const value = await body(response)
    if (typeof value !== 'object' || value === null || !('requests' in value) || typeof value.requests !== 'number'
      || !('pending' in value) || typeof value.pending !== 'number' || !('failures' in value)
      || !Array.isArray(value.failures) || !value.failures.every((detail: unknown) => typeof detail === 'string')) {
      throw new Error('Bad fixture count')
    }
    return { requests: value.requests, pending: value.pending, failures: value.failures }
  } finally {
    await request.release()
  }
}

async function counts(origin: string, expected: string[] = [], signal?: AbortSignal) {
  const stats = await fixtureStats(origin, signal)
  if (JSON.stringify(stats.failures) !== JSON.stringify(expected)) {
    throw new Error(`Unexpected fixture callback errors: ${JSON.stringify(stats.failures)}`)
  }
  return stats
}

async function startFixture(t: TestContext, env: Record<string, string> = {}, expected: string[] = []) {
  const fixture = await start(t, 'test/fixture.mts', env)
  cleanup(t, async () => { await counts(fixture.origin, expected) })
  return fixture
}

test('integration: gateway validates upstream wire, version and business errors', { timeout: 15000 }, async t => {
  const destination = await startFixture(t)
  const peer = await startFixture(t, { REDIRECT_ORIGIN: destination.origin })
  const gateway = await start(t, 'gateway.mts', { STORE_ORIGIN: peer.origin })
  await setMode(t, peer.origin, 'redirect')
  await expectError(await sendPatch(t, gateway.origin, '[]'), 502, 'upstream_failure')
  assert.equal((await counts(destination.origin)).requests, 0)
  assert.equal((await counts(peer.origin)).requests, 1)

  await setMode(t, peer.origin, 'drop')
  await expectError(await sendPatch(t, gateway.origin, '[]'), 502, 'upstream_failure')
  assert.equal((await counts(peer.origin)).requests, 2)
  for (const mode of ['misdirected', 'mime', 'bare', 'bare-conflict', 'nbsp-mime', 'chunked-oversize', 'encoding', 'wrong-tag', 'wrong-version', 'extra', 'duplicate-json', 'utf8',
    'incomplete', 'late-duplicate', 'two-final', 'headers-oversize', 'headers-many', 'oversize', 'upgrade', 'wrong-conflict', 'wrong-stale', 'wrong-large', 'primitive-conflict',
    'array-stale', 'extra-large', 'message-conflict']) {
    await setMode(t, peer.origin, mode)
    await expectError(await sendPatch(t, gateway.origin, '[]'), 502, 'upstream_failure')
    await counts(peer.origin)
  }
  for (const [mode, status, code] of [
    ['conflict', 409, 'patch_conflict'], ['stale', 412, 'precondition_failed'], ['large', 413, 'too_large'],
  ] as const) {
    await setMode(t, peer.origin, mode)
    await expectError(await sendPatch(t, gateway.origin, '[]'), status, code)
  }
  await setMode(t, peer.origin, 'conflict')
  await expectError(await get(t, gateway.origin), 502, 'upstream_failure')
  await counts(peer.origin)
  await setMode(t, peer.origin, 'slow-eof')
  await expectError(await sendPatch(t, gateway.origin, '[]'), 504, 'timeout')
  await counts(peer.origin)
  await setMode(t, peer.origin, 'chunked-exact')
  const chunked = await sendPatch(t, gateway.origin, '[]')
  assert.equal(chunked.status, 200)
  assert.equal(chunked.headers.get('etag'), '"v1"')
  assert.deepEqual(await body(chunked), { version: 1, document: { ok: true, n: null, f: 0.5 } })
  await setMode(t, peer.origin, 'headers-exact')
  const exactHeaders = await sendPatch(t, gateway.origin, '[]')
  assert.equal(exactHeaders.status, 200)
  assert.deepEqual(await body(exactHeaders), { version: 1, document: { ok: true, n: null, f: 0.5 } })
  await setMode(t, peer.origin, 'exact')
  const exact = await sendPatch(t, gateway.origin, '[]')
  assert.equal(exact.status, 200)
  assert.deepEqual(await body(exact), { version: 1, document: Array.from({ length: 6 }, () => 'é'.repeat(120)) })
})

test('integration: complete Content-Length lets the gateway close a peer that withholds FIN', { timeout: 10000 }, async t => {
  const peer = await startFixture(t)
  const gateway = await start(t, 'gateway.mts', { STORE_ORIGIN: peer.origin })
  await setMode(t, peer.origin, 'complete-without-fin')
  const began = performance.now()
  const response = await sendPatch(t, gateway.origin, '[]')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('etag'), '"v1"')
  assert.deepEqual(await body(response), { version: 1, document: { ok: true, n: null, f: 0.5 } })
  await until(async signal => {
    const stats = await counts(peer.origin, [], signal)
    return stats.requests === 1 && stats.pending === 0
  }, Math.max(0, 500 - (performance.now() - began)))
  assert.ok(performance.now() - began < 500, 'Gateway must close the peer socket before the deadline')
})

test('integration: fixture preserves request and timer exceptions, including after a response', { timeout: 10000 }, async t => {
  const expected: string[] = []
  const peer = await startFixture(t, {}, expected)
  const gateway = await start(t, 'gateway.mts', { STORE_ORIGIN: peer.origin })
  await setMode(t, peer.origin, 'fault')
  expected.push('Intentional fixture callback fault')
  await expectError(await sendPatch(t, gateway.origin, '[]'), 502, 'upstream_failure')
  assert.equal((await counts(peer.origin, expected)).requests, 1)
  await setMode(t, peer.origin, 'fault-timer', expected)
  expected.push('Intentional fixture timer fault')
  await expectError(await sendPatch(t, gateway.origin, '[]'), 502, 'upstream_failure')
  assert.equal((await counts(peer.origin, expected)).requests, 2)
  await setMode(t, peer.origin, 'fault-after-response', expected)
  expected.push('Intentional fixture fault after response')
  const response = await sendPatch(t, gateway.origin, '[]')
  assert.equal(response.status, 200)
  assert.deepEqual(await body(response), { version: 1, document: { ok: true, n: null, f: 0.5 } })
  await until(async signal => (await fixtureStats(peer.origin, signal)).failures.length >= expected.length, 250)
  await counts(peer.origin, expected)
})

test('integration: test exchange releases a response with headers and a stalled body', { timeout: 6000 }, async t => {
  const peer = await startFixture(t)
  await setMode(t, peer.origin, 'stall-body')
  const request = exchange(peer.origin + '/document')
  try {
    const response = await request.response
    assert.equal(response.status, 200)
    assert.equal((await counts(peer.origin)).pending, 1)
  } finally {
    await request.release()
  }
  await until(async signal => (await counts(peer.origin, [], signal)).pending === 0, 500)
})

test('integration: gateway times out and recovers capacity when a caller disconnects', { timeout: 10000 }, async t => {
  const peer = await startFixture(t)
  const gateway = await start(t, 'gateway.mts', { STORE_ORIGIN: peer.origin })
  await setMode(t, peer.origin, 'hold')
  await expectError(await sendPatch(t, gateway.origin, '[]'), 504, 'timeout')
  await until(async signal => (await counts(peer.origin, [], signal)).pending === 0, 1000)
  const callers = Array.from({ length: 8 }, () => new AbortController())
  const requests: Promise<number | { aborted: boolean, error: unknown }>[] = []
  try {
    for (const controller of callers) {
      requests.push(sendPatch(t, gateway.origin, '[]', '"v0"', controller.signal)
        .then(async response => { await response.arrayBuffer(); return response.status })
        .catch((error: unknown) => ({ aborted: controller.signal.aborted, error })))
    }
    await until(async signal => (await counts(peer.origin, [], signal)).pending === 8, 350)
    await expectError(await sendPatch(t, gateway.origin, '[]'), 503, 'busy')
    assert.equal((await counts(peer.origin)).requests, 9)
    const first = callers[0]
    assert.ok(first)
    first.abort()
    const canceled = await requests[0]
    assert.ok(typeof canceled === 'object' && canceled.aborted)
    await until(async signal => (await counts(peer.origin, [], signal)).pending === 7, 250)
    await setMode(t, peer.origin, 'good')
    const recovered = await sendPatch(t, gateway.origin, '[]')
    assert.equal(recovered.status, 200)
    assert.deepEqual(await body(recovered), { version: 1, document: { ok: true, n: null, f: 0.5 } })
    assert.equal((await counts(peer.origin)).pending, 7)
  } finally {
    callers.forEach(controller => controller.abort())
    await Promise.all(requests)
  }
})

test('integration: imports stay silent with invalid runtime settings', { timeout: 6000 }, async t => {
  const run = await child(t, ['--input-type=module', '-e', "await import('./store.mts'); await import('./gateway.mts')"], {
    PORT: 'bad', STORE_ORIGIN: 'invalid', DB_PATH: '',
  })
  const result = await within(run.exited, 2000)
  assert.deepEqual(result, { code: 0, signal: null })
  assert.deepEqual(run.output(), { stdout: '', stderr: '' })
})

test('integration: normalized gateway self-origin is rejected before readiness', { timeout: 6000 }, async t => {
  const run = await child(t, ['gateway.mts'], { PORT: '4110', STORE_ORIGIN: 'http://127.1:04110/' })
  const result = await within(run.exited, 2000)
  assert.deepEqual(result, { code: 1, signal: null })
  assert.equal(run.output().stdout, '')
  assert.match(run.output().stderr, /Gateway and store ports must differ/)
  run.acknowledgeExit(result)
})

test('unit: operation wrapper counts toward node limit', () => {
  const replace = (length: number) => ({ op: 'replace', path: '', value: Array<number>(length).fill(0) })
  assert.deepEqual(applyPatch(null, [replace(124)]), Array<number>(124).fill(0))
  assert.throws(() => applyPatch(null, [replace(125)]), { status: 413 })
})

test('unit: operation wrapper counts toward depth limit', () => {
  const nested = (depth: number): Json => depth === 0 ? 0 : [nested(depth - 1)]
  assert.deepEqual(applyPatch(null, [{ op: 'replace', path: '', value: nested(7) }]), nested(7))
  assert.throws(() => applyPatch(null, [{ op: 'replace', path: '', value: nested(8) }]), { status: 413 })
})

test('unit: media whitespace is limited to SP and HTAB', () => {
  assert.equal(hasMedia(' \tApplication/JSON-Patch+JSON \t;\t charset \t= "UTF-8" \t', patchMedia), true)
  for (const value of [
    '\u00a0application/json-patch+json', 'application/json-patch+json;\u00a0charset=utf-8',
    'application/json-patch+json;charset=\u00a0utf-8', 'application/json-patch+json;charset=utf-8\n',
  ]) assert.equal(hasMedia(value, patchMedia), false, JSON.stringify(value))
})

test('unit: shared input members become independent JSON subtrees', () => {
  const shared = { x: 1 }
  const input = { a: shared, b: shared }
  assert.deepEqual(applyPatch(input, [{ op: 'replace', path: '/a/x', value: 2 }]), { a: { x: 2 }, b: { x: 1 } })
  assert.deepEqual(input, { a: { x: 1 }, b: { x: 1 } })
})

test('unit: added and copied values have independent JSON subtrees', () => {
  const shared = { x: 1 }
  const value = { a: shared, b: shared }
  assert.deepEqual(applyPatch({}, [
    { op: 'add', path: '/source', value },
    { op: 'copy', from: '/source', path: '/copy' },
    { op: 'replace', path: '/copy/a/x', value: 2 },
    { op: 'replace', path: '/source/b/x', value: 3 },
  ]), { source: { a: { x: 1 }, b: { x: 3 } }, copy: { a: { x: 2 }, b: { x: 1 } } })
  assert.deepEqual(value, { a: { x: 1 }, b: { x: 1 } })
})

test('unit: cyclic input and operation values reject at the bounded depth', () => {
  const cycle: Json[] = []
  cycle.push(cycle)
  assert.throws(() => applyPatch(cycle, []), { status: 413 })
  assert.throws(() => applyPatch(null, [{ op: 'add', path: '', value: cycle }]), { status: 413 })
})

const dashOperations = [
  { op: 'copy', from: '/items/0', path: '/items/-' },
  { op: 'move', from: '/items/1', path: '/items/-' },
  { op: 'add', path: '/-', value: 3 },
  { op: 'test', path: '/-', value: 3 },
  { op: 'replace', path: '/-', value: 4 },
  { op: 'copy', from: '/-', path: '/kept' },
  { op: 'move', from: '/-', path: '/moved' },
  { op: 'move', from: '/moved', path: '/-' },
  { op: 'remove', path: '/-' },
  { op: 'copy', from: '/kept', path: '/-' },
]

test('unit: dash appends for copy and move on arrays and is an ordinary object key', () => {
  assert.deepEqual(applyPatch({ items: [0, 1, 2] }, dashOperations), { items: [0, 2, 0, 1], kept: 4, '-': 4 })
})

test('integration: copy and move append to arrays and dash remains an ordinary object member', { timeout: 10000 }, async t => {
  const store = await start(t, 'store.mts', { DB_PATH: ':memory:' })
  const gateway = await start(t, 'gateway.mts', { STORE_ORIGIN: store.origin })
  const response = await sendPatch(t, gateway.origin, JSON.stringify(dashOperations))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('etag'), '"v1"')
  assert.deepEqual(await body(response), { version: 1, document: { items: [0, 2, 0, 1], kept: 4, '-': 4 } })
})

test('integration: gateway SIGTERM releases an active upstream socket before its deadline', { timeout: 10000 }, async t => {
  const peer = await startFixture(t)
  const gateway = await start(t, 'gateway.mts', { STORE_ORIGIN: peer.origin })
  await setMode(t, peer.origin, 'hold')
  const caller = new AbortController()
  const began = performance.now()
  let request: Promise<number | string> | undefined
  let stopped: Promise<void> | undefined
  try {
    request = sendPatch(t, gateway.origin, '[]', '"v0"', caller.signal)
      .then(async response => { await response.arrayBuffer(); return response.status })
      .catch(() => 'disconnected')
    await until(async signal => (await counts(peer.origin, [], signal)).pending === 1, 200)
    stopped = gateway.stop()
    void stopped.catch(() => {})
    await until(async signal => (await counts(peer.origin, [], signal)).pending === 0, 180)
    assert.ok(performance.now() - began < 450, 'Peer must close before the outbound deadline')
    await stopped
    assert.deepEqual(await gateway.exited, { code: 0, signal: null })
    assert.equal(await request, 'disconnected')
  } finally {
    caller.abort()
    await Promise.allSettled([request, stopped])
  }
})

test('unit: hidden serialization hook cannot mask oversized data', () => {
  const document = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, 'x'.repeat(256)]))
  Object.defineProperty(document, 'toJSON', { value: () => null })
  assert.throws(() => applyPatch(document, []), { status: 413 })
})

test('unit: operation size includes the normalized nested value', () => {
  const value = Array<string>(15).fill('x'.repeat(256)).concat('x'.repeat(180))
  Object.defineProperty(value, 'toJSON', { value: () => null })
  assert.throws(() => parseOperations([{ op: 'test', path: '', value }]), { status: 413 })
})

test('unit: hidden hooks are never called on valid data', () => {
  let calls = 0
  const value = { x: 1 }
  Object.defineProperty(value, 'toJSON', { value: () => { calls++; return null } })
  assert.deepEqual(applyPatch(value, []), { x: 1 })
  assert.deepEqual(applyPatch(null, [{ op: 'add', path: '', value }]), { x: 1 })
  assert.equal(calls, 0)
})

test('unit: enumerable accessors are rejected without invoking them', () => {
  let calls = 0
  const input = { get x() { calls++; return 1 } }
  const operation = { get op() { calls++; return 'test' }, path: '', value: null }
  assert.throws(() => applyPatch(input, []), { status: 400 })
  assert.throws(() => parseOperations([operation]), { status: 400 })
  assert.equal(calls, 0)
})

test('unit: peer JSON media requires UTF-8 charset', () => {
  assert.equal(hasMedia('application/json', 'application/json', true), false)
  assert.equal(hasMedia(' \tApplication/JSON ; charset = "UTF-8" \t', 'application/json', true), true)
  assert.equal(hasMedia('application/json-patch+json', patchMedia), true)
})

test('unit: raw header accounting keeps leading whitespace and excludes the body', () => {
  for (const line of ['GET /document HTTP/1.1', 'HTTP/1.1 200 OK']) {
    const prefix = line + '\r\nX:'
    const head = prefix.padEnd(8187) + 'x\r\n\r\n'
    const wire = new WireHead()
    wire.push(Buffer.from(head.slice(0, -1)))
    wire.push(Buffer.from(head.slice(-1) + 'x'.repeat(8192)))
    assert.equal(wire.valid, true)
    const oversized = new WireHead()
    oversized.push(Buffer.from(head.replace('X:', 'X: ')))
    assert.equal(oversized.valid, false)
  }
})

test('unit: peer framing ends at exactly one final response', () => {
  const second = Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}')
  for (const [length, frame] of [[2, '{}'], [undefined, '2\r\n{}\r\n0\r\n\r\n']] as const) {
    const valid = new PeerBody(length)
    for (const ch of frame) valid.push(Buffer.from(ch))
    assert.equal(valid.complete, true)
    const invalid = new PeerBody(length)
    invalid.push(Buffer.concat([Buffer.from(frame), second]))
    assert.equal(invalid.complete, false)
  }
})

test('unit: blank lines before the start line cannot hide oversized headers', () => {
  const head = new WireHead()
  head.push(Buffer.from('\r\n\r\nGET /document HTTP/1.1\r\nX:' + ' '.repeat(8192) + 'x\r\n\r\n'))
  assert.equal(head.valid, false)
})

test('unit: peer chunk framing leaves room for a full 8192-byte payload', () => {
  const body = new PeerBody()
  body.push(Buffer.from('1000;example=value\r\n' + 'x'.repeat(4096) + '\r\n'))
  body.push(Buffer.from('1000\r\n' + 'x'.repeat(4096) + '\r\n0\r\n'))
  assert.equal(body.complete, false)
  body.push(Buffer.from('\r\n'))
  assert.equal(body.complete, true)
  body.push(Buffer.from('x'))
  assert.equal(body.complete, false)
})
