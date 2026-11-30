import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { applyAppend, commitCandidate } from '../core.mts'
import type { ReplicaState, AppendRequest } from '../core.mts'
import { DatabaseSync } from 'node:sqlite'
import { ack, decodeJson, exact, jsonMedia, parseOperation, timeout } from '../contract.mts'
import { firstResponse, framing, PeerBody, readBytes } from '../transport.mts'
import type { Reply } from '../transport.mts'
import { configuredDatabasePath, coordinator } from '../node.mts'
import { openReplica, seedJson } from '../persistence.mts'
import { call, fixture, isolated, latch, launch, ownedCall, rawCall, rawPeer, send, within } from './fixture.mts'
import type { Result } from './fixture.mts'

const seed = [1, 2, 3].map(index => ({ index, term: 1, operationId: `seed-${index}`, value: index }))
const entry = { index: 2, term: 2, operationId: 'new', value: 42 }
const replica: ReplicaState = { id: 'b', term: 2, commitIndex: 1, entries: seed }
const heartbeat: AppendRequest = {
  leaderId: 'a', term: 2, prevLogIndex: 1, prevLogTerm: 1, entries: [], leaderCommit: 3,
}

test('unit: runtime database configuration requires a plain persistent path', () => {
  for (const path of [
    undefined, '', ':memory:', 'file::memory:?cache=shared', 'file:memdb?mode=memory',
    'file:./replica.sqlite', 'FILE:replica.sqlite',
  ]) {
    assert.throws(() => configuredDatabasePath(path), /DB_PATH must name a persistent file/, String(path))
  }
  for (const path of ['./data/a.sqlite', '/data/a.sqlite', './file:name']) {
    assert.equal(configuredDatabasePath(path), path)
  }
})

test('unit: a stale SQLite writer cannot overwrite a committed entry', t => {
  const path = 'file:lesson102-stale?mode=memory&cache=shared'
  const initial = { entries: [], commitIndex: 0 as const }
  const first = openReplica(DatabaseSync, path, 'a', initial)
  t.after(() => first.close())
  const stale = openReplica(DatabaseSync, path, 'a', initial)
  t.after(() => stale.close())

  const committed: ReplicaState = { ...first.state, entries: [{ ...entry, index: 1 }], commitIndex: 1 }
  first.save(committed)
  assert.throws(() => stale.save({
    ...stale.state, entries: [{ index: 1, term: 2, operationId: 'stale', value: 7 }],
  }))
  assert.equal(stale.failed, true)
  assert.equal(stale.state.commitIndex, 0)

  const reopened = openReplica(DatabaseSync, path, 'a', initial)
  t.after(() => reopened.close())
  assert.deepEqual(reopened.state, committed)
})

test('unit: a reopened replica can update valid stored JSON with a different key order', t => {
  const path = 'file:lesson102-key-order?mode=memory&cache=shared'
  const db = new DatabaseSync(path)
  t.after(() => db.close())
  const initial = { entries: [], commitIndex: 0 as const }
  const first = openReplica(DatabaseSync, path, 'a', initial)
  t.after(() => first.close())
  db.prepare('UPDATE replica SET log=?').run('[{"value":42,"operationId":"new","term":2,"index":1}]')

  const reopened = openReplica(DatabaseSync, path, 'a', initial)
  t.after(() => reopened.close())
  const committed = { ...reopened.state, commitIndex: 1 }
  reopened.save(committed)
  const observer = openReplica(DatabaseSync, path, 'a', initial)
  t.after(() => observer.close())
  assert.deepEqual(observer.state, { id: 'a', term: 2, entries: [{ ...entry, index: 1 }], commitIndex: 1 })
})

test('unit: an oversized body chunk reports timeout at the deadline and 413 before it', async t => {
  for (const [arrivedAt, status, code] of [[499, 413, 'too_large'], [500, 504, 'timeout']] as const) {
    const socket = new Socket()
    t.after(() => socket.destroy())
    const message = new IncomingMessage(socket)
    const controller = new AbortController()
    t.after(() => controller.abort())
    let now = 0
    const body = readBytes(message, {
      signal: controller.signal,
      check() { if (now >= 500) throw timeout() },
    })
    const rejected = assert.rejects(body, { status, message: code })
    message.emit('data', Buffer.alloc(8192))
    now = arrivedAt
    message.emit('data', Buffer.alloc(1))
    await rejected
    for (const event of ['data', 'end', 'error', 'close']) assert.equal(message.listenerCount(event), 0)
  }
})

test('unit: rejecting an informational response prevents a subsequent final response from being parsed', async () => {
  const failure = new Error('unexpected informational response')
  let parsed = false
  let discarded = false
  const result = new Promise<string>((resolve, reject) => {
    const events = firstResponse(resolve, reject)
    events.fail(failure)
    events.receive(async () => { parsed = true; return 'ack' }, () => { discarded = true })
  })
  await assert.rejects(result, error => error === failure)
  assert.equal(parsed, false, 'a rejected exchange started parsing the final response')
  assert.equal(discarded, true)
})

test('unit: repairs an uncommitted suffix without mutating the input', () => {
  const before = structuredClone(replica)
  assert.deepEqual(applyAppend(replica, { ...heartbeat, entries: [entry] }), {
    state: { ...replica, commitIndex: 2, entries: [seed[0], entry] }, ok: true, matchIndex: 2,
  })
  assert.deepEqual(replica, before)
})

test('unit: conflicting committed suffix is rejected atomically', () => {
  const state = { ...replica, commitIndex: 2 }
  assert.deepEqual(applyAppend(state, { ...heartbeat, entries: [entry] }), { state, ok: false, reason: 'protocol' })
})

test('unit: heartbeat proves only its previous index', () => {
  const state = { ...replica, commitIndex: 0 }
  assert.deepEqual(applyAppend(state, heartbeat), { state: replica, ok: true, matchIndex: 1 })
})

test('unit: matching term cannot conceal a different command', () => {
  const state = { ...replica, entries: [seed[0]!, entry] }
  assert.deepEqual(applyAppend(state, { ...heartbeat, entries: [{ ...entry, value: 43 }] }), {
    state, ok: false, reason: 'protocol',
  })
})

test('unit: an earlier term conflict cannot hide a later same-term command mismatch', () => {
  const state: ReplicaState = {
    id: 'b', term: 2, commitIndex: 0, entries: [
      { index: 1, term: 1, operationId: 'seed-1', value: 1 },
      { index: 2, term: 2, operationId: 'x', value: 2 },
    ],
  }
  const before = structuredClone(state)
  assert.deepEqual(applyAppend(state, {
    ...heartbeat, prevLogIndex: 0, prevLogTerm: 0, leaderCommit: 2, entries: [
      { index: 1, term: 2, operationId: 'y', value: 3 },
      { index: 2, term: 2, operationId: 'z', value: 4 },
    ],
  }), { state: before, ok: false, reason: 'protocol' })
  assert.deepEqual(state, before)
})

test('unit: commit requires a distinct remote and a current-term entry', () => {
  const log = [seed[0]!, entry]
  assert.equal(commitCandidate(log, { a: 2, b: 0, c: 0 }, 0), 0)
  assert.equal(commitCandidate(log, { a: 2, b: 2, c: 0 }, 0), 2)
  assert.equal(commitCandidate(log, { a: 2, b: 0, c: 2 }, 0), 2)
  assert.equal(commitCandidate(seed, { a: 3, b: 3, c: 3 }, 0), 0)
  assert.equal(commitCandidate(log, { a: 2, b: 0, c: 0 }, 2), 2)
})

test('unit: duplicate decoded JSON keys and invalid UTF-8 are rejected', () => {
  assert.throws(() => decodeJson(Buffer.from('{"x":{"id":1,"\\u0069d":2}}')), /invalid_body/)
  assert.throws(() => decodeJson(Buffer.from([34, 0xc0, 0xaf, 34])), /invalid_body/)
  assert.deepEqual(decodeJson(Buffer.from('{"x":[true,0,null,{"id":1}],"id":"[{}]"}')), {
    x: [true, 0, null, { id: 1 }], id: '[{}]',
  })
})

test('unit: an empty append accepts exactly its own prefix index', () => {
  for (const matchIndex of [0, 2, 3]) assert.throws(() => ack(200, { id: 'b', term: 2, matchIndex }, 'b', heartbeat))
  assert.equal(ack(200, { id: 'b', term: 2, matchIndex: 1 }, 'b', heartbeat), 'matched')
  assert.throws(() => ack(409, { error: { code: 'internal_error', message: 'internal_error' } }, 'b', heartbeat))
})

test('unit: operation IDs allow the full ASCII range within the length bound', () => {
  for (const operationId of ['order 41', '\0\n\x7f', 'x'.repeat(32)]) {
    assert.deepEqual(parseOperation({ operationId, value: 7 }), { operationId, value: 7 })
  }
  for (const operationId of ['', 'x'.repeat(33), 'x'.repeat(32) + '\n', '\x80']) {
    assert.throws(() => parseOperation({ operationId, value: 7 }), /invalid_body/)
  }
})

for (const stop of ['cancel', 'expire'] as const) {
  test(`unit: a valid ACK delivered after ${stop} cannot advance the leader`, async () => {
    const store = openReplica(DatabaseSync, ':memory:', 'a', { entries: [], commitIndex: 0 })
    try {
      const peer = { id: 'b' as const, origin: new URL('http://127.0.0.1:7101'), nextIndex: 1, matchIndex: 0 }
      const sent = latch<void>()
      const held = latch<Reply>()
      const caller = new AbortController()
      let expired = false
      const replies: Reply[] = []
      const scope = {
        signal: caller.signal,
        replyEarly(reply: Reply) { replies.push(reply) },
        check() {
          caller.signal.throwIfAborted()
          if (expired) throw timeout()
        },
      }
      const handle = coordinator(store, [peer], async () => {
        sent.release()
        return held.promise
      })
      const pending = handle('/entries', async () => ({ operationId: 'late', value: 4 }), caller.signal, scope)
      void pending.catch(() => {})
      try {
        await within(sent.promise)
        if (stop === 'cancel') caller.abort()
        else expired = true
        held.release({ status: 200, body: { id: 'b', term: 2, matchIndex: 1 } })
        await assert.rejects(within(pending), stop === 'cancel' ? { name: 'AbortError' } : /timeout/)
        assert.equal(peer.matchIndex, 0)
        assert.equal(peer.nextIndex, 1)
        assert.equal(store.state.commitIndex, 0)
        assert.equal(store.state.entries.length, 1)
        assert.deepEqual(replies, [])
        const retrySignal = new AbortController().signal
        assert.deepEqual(await within(handle('/entries', async () => ({ operationId: 'late', value: 4 }), retrySignal, {
          signal: retrySignal, check() { retrySignal.throwIfAborted() },
        })), { status: 200, body: { index: 1, committed: true } })
        assert.equal(store.state.entries.length, 1)
        assert.equal(store.state.commitIndex, 1)
      } finally {
        caller.abort()
        held.release({ status: 200, body: { id: 'b', term: 2, matchIndex: 1 } })
        await within(pending.catch(() => {}))
      }
    } finally { store.close() }
  })
}

test('unit: majority cancels the surplus append and keeps the winning notification alive through delivery', async () => {
  let current: ReplicaState = { id: 'a', term: 2, entries: [], commitIndex: 0 }
  const store = {
    get state() { return current },
    failed: false,
    save(next: ReplicaState) { current = next },
    close() {},
  }
  const b = new URL('http://127.0.0.1:7101')
  const c = new URL('http://127.0.0.1:7102')
  const notified = latch<void>()
  const release = latch<void>()
  let surplus: AbortSignal | undefined
  let delivered = false
  const handle = coordinator(store, [
    { id: 'b', origin: b, nextIndex: 1, matchIndex: 0 },
    { id: 'c', origin: c, nextIndex: 1, matchIndex: 0 },
  ], async (origin, body, _scope, signal) => {
    if (origin === c) {
      surplus = signal
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      signal.throwIfAborted()
    }
    if (exact(body, ['leaderId', 'term', 'prevLogIndex', 'prevLogTerm', 'entries', 'leaderCommit']) && body.leaderCommit === 1) {
      notified.release()
      await release.promise
      delivered = !signal.aborted
    }
    return { status: 200, body: { id: 'b', term: 2, matchIndex: 1 } }
  })
  const caller = new AbortController()
  const publicReplies: Reply[] = []
  const scope = {
    signal: caller.signal, check() { caller.signal.throwIfAborted() },
    replyEarly(response: Reply) { publicReplies.push(response) },
  }
  const reply = handle('/entries', async () => ({ operationId: 'notify', value: 7 }), caller.signal, scope)
  void reply.catch(() => {})
  try {
    await within(notified.promise)
    assert.equal(surplus?.aborted, true)
    assert.equal(current.commitIndex, 1)
    assert.deepEqual(publicReplies, [{ status: 200, body: { index: 1, committed: true } }])
    await assert.rejects(handle('/replicate', async () => ({}), caller.signal, scope), /busy/)
    release.release()
    assert.deepEqual(await within(reply), { status: 200, body: { index: 1, committed: true } })
    assert.equal(delivered, true, 'the winning notification must survive until delivery')
  } finally {
    release.release()
    caller.abort()
    await within(reply.catch(() => {}))
  }
})

test('unit: simultaneous append ACKs produce one early reply and one notification', async () => {
  const store = openReplica(DatabaseSync, ':memory:', 'a', { entries: [], commitIndex: 0 })
  try {
    const b = new URL('http://127.0.0.1:7101')
    const c = new URL('http://127.0.0.1:7102')
    const notifications: string[] = []
    const replies: Reply[] = []
    const handle = coordinator(store, [
      { id: 'b', origin: b, nextIndex: 1, matchIndex: 0 },
      { id: 'c', origin: c, nextIndex: 1, matchIndex: 0 },
    ], async (origin, body) => {
      const request = requestShape(body)
      if (request.leaderCommit === 1) notifications.push(origin === b ? 'b' : 'c')
      return { status: 200, body: { id: origin === b ? 'b' : 'c', term: 2, matchIndex: 1 } }
    })
    const signal = new AbortController().signal
    await handle('/entries', async () => ({ operationId: 'simultaneous', value: 5 }), signal, {
      signal, check() {},
      replyEarly(response) { replies.push(response) },
    })
    assert.equal(store.state.commitIndex, 1)
    assert.deepEqual(replies, [{ status: 200, body: { index: 1, committed: true } }])
    assert.deepEqual(notifications, ['b'])
  } finally { store.close() }
})

test('unit: retrying a pending seed requires a later current-term entry', async () => {
  const original = { index: 1, term: 1, operationId: 'seed-1', value: 1 }
  const store = openReplica(DatabaseSync, ':memory:', 'a', { entries: [original], commitIndex: 0 })
  try {
    const peer = { id: 'b' as const, origin: new URL('http://127.0.0.1:7101'), nextIndex: 2, matchIndex: 0 }
    const signal = new AbortController().signal
    const scope = { signal, check() { signal.throwIfAborted() } }
    let exchanges = 0
    let healthy = true
    const handle = coordinator(store, [peer], async (_, payload) => {
      exchanges++
      if (!healthy) throw new Error('Peer unavailable')
      const { previous, length } = requestShape(payload)
      return { status: 200, body: { id: 'b', term: 2, matchIndex: previous + length } }
    })
    const retrySeed = () => handle('/entries', async () => ({ operationId: 'seed-1', value: 1 }), signal, scope)
    await assert.rejects(retrySeed(), { status: 409, message: 'current_term_required' })
    assert.equal(exchanges, 0)
    assert.deepEqual(store.state, { id: 'a', term: 2, entries: [original], commitIndex: 0 })

    healthy = false
    await assert.rejects(handle('/entries', async () => ({ operationId: 'new', value: 42 }), signal, scope),
      { status: 502, message: 'upstream_failure' })
    assert.equal(store.state.commitIndex, 0)
    healthy = true
    assert.deepEqual(await retrySeed(), { status: 200, body: { index: 1, committed: true } })
    assert.deepEqual(store.state, { id: 'a', term: 2, entries: [original, entry], commitIndex: 2 })
  } finally { store.close() }
})

test('unit: an oversized chunk declaration is terminal before the first payload byte', () => {
  const body = new PeerBody('chunked')
  assert.equal(body.push(Buffer.from('200')), 'pending')
  assert.equal(body.push(Buffer.from('1\r\n')), 'invalid')
  assert.equal(body.push(Buffer.from('x')), 'invalid')
})

test('unit: transfer coding is invalid in HTTP/1.0', () => {
  const headers = new Map([['transfer-encoding', 'chunked']])
  assert.throws(() => framing(headers, '1.0'), { message: 'invalid_body' })
  assert.equal(framing(headers, '1.1'), 'chunked')
  assert.equal(framing(new Map([['content-length', '10']]), '1.0'), 10)
})

test('unit: chunk framing overhead does not consume the decoded payload budget', () => {
  const body = new PeerBody('chunked')
  const chunk = Buffer.from('1;note=fixture\r\nx\r\n')
  for (let offset = 0; offset < 8192; offset++) body.push(chunk)
  body.push(Buffer.from('0\r\n'))
  assert.equal(body.complete(8192), false, 'await the terminal CRLF')
  body.push(Buffer.from('\r\n'))
  assert.equal(body.complete(8192), true, '8192 decoded bytes fit even with chunk extensions')
  body.push(Buffer.from('HTTP/1.1'))
  assert.equal(body.complete(8192), false, 'reject surplus at the wire boundary')
})

test('integration: importing the entrypoint with invalid configuration is silent', () => {
  const url = new URL('../node.mts', import.meta.url)
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `await import(${JSON.stringify(url.href)})`], {
    env: { NODE_ID: 'invalid', DB_PATH: '', PORT: 'invalid' },
    encoding: 'utf8', timeout: 3000,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, '')
})

function error(result: Result, status: number, code: string): void {
  assert.equal(result.status, status, result.text)
  assert.deepEqual(result.body, { error: { code, message: code } })
}

// A completed public write can still own its bounded notification.
async function afterAdmission(origin: string, path: string, payload: unknown): Promise<Result> {
  const deadline = performance.now() + 1000
  while (true) {
    const result = await call(origin, path, payload)
    if (result.status !== 503 || performance.now() >= deadline) return result
    error(result, 503, 'busy')
    await delay(5)
  }
}

async function state(origin: string, commitIndex: number, count: number) {
  const result = await call(origin, '/state')
  assert.equal(result.status, 200)
  assert.ok(exact(result.body, ['id', 'term', 'commitIndex', 'entries']))
  assert.equal(result.body.term, 2)
  assert.equal(result.body.commitIndex, commitIndex)
  assert.ok(Array.isArray(result.body.entries))
  assert.equal(result.body.entries.length, count)
  const entries: readonly unknown[] = result.body.entries
  entries.forEach((entry, offset) => {
    assert.ok(exact(entry, ['index', 'term', 'operationId', 'value', 'committed']))
    assert.equal(entry.index, offset + 1)
    assert.equal(entry.committed, offset < commitIndex)
  })
  return entries
}

function requestShape(body: unknown) {
  assert.ok(exact(body, ['leaderId', 'term', 'prevLogIndex', 'prevLogTerm', 'entries', 'leaderCommit']))
  assert.equal(body.leaderId, 'a')
  assert.equal(body.term, 2)
  assert.ok(typeof body.prevLogIndex === 'number')
  assert.ok(Array.isArray(body.entries))
  return { previous: body.prevLogIndex, length: body.entries.length, leaderCommit: body.leaderCommit }
}

test('integration: one unavailable follower permits a write, both unavailable leave a durable pending entry', { timeout: 12000 }, async () => {
  await isolated(async (dir, own) => {
    const b = launch(own, dir, 'b', { seed: 3 })
    const rb = await b.ready()
    const c = launch(own, dir, 'c')
    const rc = await c.ready()
    await c.stop()
    const a = await launch(own, dir, 'a', { seed: 1, b: rb.origin, c: rc.origin }).ready()

    const oldOnly = await call(a.origin, '/replicate', {})
    assert.equal(oldOnly.status, 200)
    await state(a.origin, 0, 1)
    await state(rb.origin, 0, 3)
    const first = await call(a.origin, '/entries', { operationId: 'repair', value: 40 })
    assert.equal(first.status, 200, first.text)
    assert.deepEqual(first.body, { index: 2, committed: true })
    const repaired = await call(rb.origin, '/state')
    assert.ok(exact(repaired.body, ['id', 'term', 'commitIndex', 'entries']))
    assert.ok(Array.isArray(repaired.body.entries))
    assert.deepEqual(repaired.body.entries.map((entry: unknown) => exact(entry, ['index', 'term', 'operationId', 'value', 'committed']) && entry.operationId),
      ['seed-1', 'repair'])
    await b.stop()

    const operation = { operationId: 'pending', value: 41 }
    error(await afterAdmission(a.origin, '/entries', operation), 502, 'upstream_failure')
    await state(a.origin, 2, 3)
    const restarted = await launch(own, dir, 'b', { seed: 3, port: rb.port }).ready()
    const completed = await call(a.origin, '/entries', operation)
    assert.equal(completed.status, 200, completed.text)
    assert.deepEqual(completed.body, { index: 3, committed: true })
    await state(a.origin, 3, 3)
    error(await afterAdmission(a.origin, '/entries', { ...operation, value: 42 }), 409, 'operation_conflict')
    assert.equal((await call(a.origin, '/replicate', {})).status, 200)
    await state(restarted.origin, 3, 3)
  })
})

test('integration: a stale leader sharing a database cannot erase a committed write', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    const b = await launch(own, dir, 'b').ready()
    const c = await launch(own, dir, 'c').ready()
    const options = { b: b.origin, c: c.origin }
    const first = launch(own, dir, 'a', options)
    const primary = await first.ready()
    const stale = launch(own, dir, 'a', options)
    const secondary = await stale.ready()
    assert.notEqual(primary.port, secondary.port)
    await state(secondary.origin, 0, 0)

    const written = await call(primary.origin, '/entries', { operationId: 'durable', value: 42 })
    assert.equal(written.status, 200, written.text)
    assert.deepEqual(written.body, { index: 1, committed: true })

    error(await call(secondary.origin, '/entries', { operationId: 'stale', value: 7 }), 500, 'internal_error')
    error(await call(secondary.origin, '/entries', { operationId: 'retry', value: 8 }), 500, 'internal_error')

    await stale.stop()
    await first.stop()
    const reopened = await launch(own, dir, 'a', options).ready()
    assert.deepEqual(await state(reopened.origin, 1, 1), [
      { index: 1, term: 2, operationId: 'durable', value: 42, committed: true },
    ])
  })
})

test('integration: a pending seed needs a current-term append even with healthy followers', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    const b = await launch(own, dir, 'b').ready()
    const c = await launch(own, dir, 'c').ready()
    const a = await launch(own, dir, 'a', { seed: 1, b: b.origin, c: c.origin }).ready()
    const seedOperation = { operationId: 'seed-1', value: 1 }
    error(await call(a.origin, '/entries', seedOperation), 409, 'current_term_required')
    const original = { index: 1, term: 1, ...seedOperation, committed: false }
    assert.deepEqual(await state(a.origin, 0, 1), [original])
    await state(b.origin, 0, 0)
    await state(c.origin, 0, 0)

    const appended = await call(a.origin, '/entries', { operationId: 'new', value: 42 })
    assert.equal(appended.status, 200, appended.text)
    assert.deepEqual(appended.body, { index: 2, committed: true })
    const retried = await afterAdmission(a.origin, '/entries', seedOperation)
    assert.equal(retried.status, 200, retried.text)
    assert.deepEqual(retried.body, { index: 1, committed: true })
    assert.deepEqual(await state(a.origin, 2, 2), [{ ...original, committed: true }, { ...entry, committed: true }])
  })
})

test('integration: one current-term append commits a canonical fifteen-entry prefix', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    const b = await launch(own, dir, 'b').ready()
    const c = await fixture(own, (_, response) => send(response, 500, {}))
    const a = await launch(own, dir, 'a', { seed: 15, b: b.origin, c: c.origin }).ready()
    const pending = await state(a.origin, 0, 15)
    assert.deepEqual(pending[14], { index: 15, term: 1, operationId: 'seed-15', value: 15, committed: false })
    const reply = await call(a.origin, '/entries', { operationId: 'order 41', value: 91 })
    assert.equal(reply.status, 200, reply.text)
    assert.deepEqual(reply.body, { index: 16, committed: true })
    const committed = await state(a.origin, 16, 16)
    assert.deepEqual(committed[15], { index: 16, term: 2, operationId: 'order 41', value: 91, committed: true })
  })
})

test('integration: full leader reopens and repairs both empty peers in one explicit catch-up', { timeout: 12000 }, async () => {
  await isolated(async (dir, own) => {
    const unavailableB = await fixture(own, (_, response) => send(response, 500, {}))
    const unavailableC = await fixture(own, (_, response) => send(response, 500, {}))
    const a = launch(own, dir, 'a', { seed: 15, b: unavailableB.origin, c: unavailableC.origin })
    const first = await a.ready()
    error(await call(first.origin, '/entries', { operationId: 'pending-16', value: 16 }), 502, 'upstream_failure')
    await state(first.origin, 0, 16)
    error(await call(first.origin, '/entries', { operationId: 'full', value: 91 }), 409, 'log_full')
    await a.crash()

    const b = await launch(own, dir, 'b', { file: 'empty-b.sqlite' }).ready()
    const c = await launch(own, dir, 'c', { file: 'empty-c.sqlite' }).ready()
    const fastReplay = latch<void>()
    const slowRejected = latch<void>()
    const releaseSlow = latch<void>()
    own(() => releaseSlow.release())
    const fast = await fixture(own, async (body, response) => {
      const req = requestShape(body)
      const result = await call(b.origin, '/append-entries', body)
      if (req.previous === 0) {
        assert.equal(req.length, 16)
        assert.equal(req.leaderCommit, 0)
        assert.equal(result.status, 200)
        fastReplay.release()
      } else {
        assert.equal(req.previous, 16)
        assert.equal(req.length, 0)
        assert.equal(result.status, req.leaderCommit === 0 ? 409 : 200)
      }
      send(response, result.status, result.body)
    })
    const slow = await fixture(own, async (body, response, closed) => {
      const req = requestShape(body)
      const result = await call(c.origin, '/append-entries', body)
      if (req.previous !== 0) {
        assert.equal(req.previous, 16)
        assert.equal(req.length, 0)
        assert.equal(result.status, 409)
        slowRejected.release()
        await Promise.race([releaseSlow.promise, closed])
        assert.equal(response.destroyed, false, 'slow peer was canceled before its replay')
      } else {
        assert.equal(req.length, 16)
        assert.equal(req.leaderCommit, 16)
        assert.equal(result.status, 200)
      }
      send(response, result.status, result.body)
    })
    const restarted = await launch(own, dir, 'a', { seed: 15, b: fast.origin, c: slow.origin }).ready()
    await state(restarted.origin, 0, 16)
    const started = performance.now()
    const { result: pending } = ownedCall(own, signal => call(restarted.origin, '/replicate', {}, signal))
    let report: Result
    try {
      await within(Promise.all([slowRejected.promise, fastReplay.promise]), 500)
      while (true) {
        const snapshot = await call(restarted.origin, '/state')
        assert.equal(snapshot.status, 200)
        assert.ok(exact(snapshot.body, ['id', 'term', 'commitIndex', 'entries']))
        assert.ok(performance.now() - started < 500, 'leader must commit before releasing the slow peer')
        if (snapshot.body.commitIndex === 16) break
        assert.equal(snapshot.body.commitIndex, 0)
        await delay(1)
      }
      releaseSlow.release()
      report = await pending
    } finally {
      releaseSlow.release()
    }
    assert.equal(report.status, 200, report.text)
    assert.ok(exact(report.body, ['state', 'peers']))
    assert.deepEqual(report.body.peers, [
      { id: 'b', matchIndex: 16, outcome: 'caught_up' },
      { id: 'c', matchIndex: 16, outcome: 'caught_up' },
    ])
    assert.deepEqual(report.body.state, (await call(restarted.origin, '/state')).body)
    assert.equal(fast.count, 3)
    assert.equal(slow.count, 2)
    await state(b.origin, 16, 16)
    await state(c.origin, 16, 16)
  })
})

test('integration: startup rejects SQLite memory URIs before readiness', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    for (const databasePath of ['file::memory:?cache=shared', 'file:/replica?mode=memory']) {
      const result = await launch(own, dir, 'a', {
        databasePath, b: 'http://127.0.0.1:7101', c: 'http://127.0.0.1:7102',
      }).rejected()
      assert.equal(result.code, 1, result.stderr)
      assert.match(result.stderr, /DB_PATH must name a persistent file/)
      assert.equal(result.output, '')
    }
  })
})

test('integration: startup rejects inconsistent seeds, cloned identity and normalized duplicate origins', { timeout: 12000 }, async () => {
  await isolated(async (dir, own) => {
    const invalidSeeds = [
      { entries: [{ index: 1, term: 1, operationId: 'other', value: 1 }], commitIndex: 0 },
      { entries: [{ index: 2, term: 1, operationId: 'seed-2', value: 2 }], commitIndex: 0 },
      { entries: [{ index: 1, term: 2, operationId: 'seed-1', value: 1 }], commitIndex: 0 },
      { entries: [seed[0]], commitIndex: 1 },
    ]
    const options = [
      { seed: 16 },
      ...invalidSeeds.map(item => ({ bootstrap: JSON.stringify(item) })),
      { b: 'http://127.0.0.1:7101', c: 'http://127.0.0.1:07101/' },
    ]
    for (const config of options) {
      const result = await launch(own, dir, 'a', config).rejected()
      assert.equal(result.code, 1, result.stderr)
      assert.equal(result.output, '')
    }
    const b = launch(own, dir, 'b', { seed: 16 })
    await b.ready()
    await b.stop()
    for (const [id, length] of [['b', 15], ['c', 16]] as const) {
      const result = await launch(own, dir, id, { seed: length, file: 'b.sqlite' }).rejected()
      assert.equal(result.code, 1, result.stderr)
      assert.match(result.stderr, /configuration mismatch/)
      assert.equal(result.output, '')
    }
  })
})

test('integration: lost durable reply and retry preserve one operation and cancel stalled surplus', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    const b = await launch(own, dir, 'b').ready()
    let mode: 'lose' | 'stall' = 'lose'
    const held = latch<void>()
    const canceled = latch<number>()
    const notification = latch<void>()
    const releaseNotification = latch<void>()
    const notificationFinished = latch<boolean>()
    const c = await fixture(own, async (_, response, disconnected) => {
      if (mode === 'lose') {
        send(response, 500, { error: { code: 'internal_error', message: 'internal_error' } })
      } else {
        held.release()
        await disconnected
        canceled.release(performance.now())
      }
    })
    const proxy = await fixture(own, async (body, response, disconnected) => {
      const req = requestShape(body)
      const result = await call(b.origin, '/append-entries', body)
      assert.equal(result.status, 200)
      if (mode === 'lose') {
        response.destroy()
      } else {
        await Promise.race([held.promise, disconnected])
        if (response.destroyed) return
        if (req.leaderCommit === 1) {
          assert.equal(req.previous, 1)
          assert.equal(req.length, 0)
          notification.release()
          await Promise.race([releaseNotification.promise, disconnected])
          notificationFinished.release(!response.destroyed)
        }
        if (!response.destroyed) send(response, 200, result.body)
      }
      assert.equal(req.previous + req.length, 1)
    })
    own(() => releaseNotification.release())
    const a = await launch(own, dir, 'a', { b: proxy.origin, c: c.origin }).ready()
    const payload = { operationId: 'once', value: 50 }
    error(await call(a.origin, '/entries', payload), 502, 'upstream_failure')
    await state(b.origin, 0, 1)
    await state(a.origin, 0, 1)
    mode = 'stall'
    const started = performance.now()
    const reply = await call(a.origin, '/entries', payload)
    const replied = performance.now()
    assert.equal(reply.status, 200, reply.text)
    assert.deepEqual(reply.body, { index: 1, committed: true })
    assert.ok(replied - started < 500, `majority reply took ${replied - started} ms`)
    const closedAt = await within(canceled.promise)
    assert.ok(closedAt - started < 500, `surplus RPC closed after ${closedAt - started} ms`)
    await within(notification.promise)
    releaseNotification.release()
    assert.equal(await within(notificationFinished.promise), true, 'normal public response must leave the notification alive')
    await state(b.origin, 1, 1)
    await state(a.origin, 1, 1)
  })
})

test('integration: follower bounds heartbeat commit, rejects wrong identity, term and committed edits', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    const b = await launch(own, dir, 'b', { seed: 3 }).ready()
    for (const payload of [
      { ...heartbeat, leaderId: 'c' }, { ...heartbeat, term: 3 }, { ...heartbeat, term: 1 },
      { ...heartbeat, prevLogIndex: 0, prevLogTerm: 0, entries: [{ ...seed[0], value: 99 }] },
    ]) error(await call(b.origin, '/append-entries', payload), 400, 'invalid_body')
    const matched = await call(b.origin, '/append-entries', heartbeat)
    assert.equal(matched.status, 200)
    assert.deepEqual(matched.body, { id: 'b', term: 2, matchIndex: 1 })
    await state(b.origin, 1, 3)
    const replacement = {
      ...heartbeat, prevLogIndex: 0, prevLogTerm: 0,
      entries: [{ ...entry, index: 1 }], leaderCommit: 1,
    }
    error(await call(b.origin, '/append-entries', replacement), 409, 'protocol_violation')
    assert.equal((await call(b.origin, '/append-entries', { ...heartbeat, leaderCommit: 0 })).status, 200)
    await state(b.origin, 1, 3)
  })
})

test('integration: malformed acknowledgments cannot advance an empty probe or commit uncertified suffix', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    let mode: 'refuse' | 'over' | 'under' | 'wrong-peer' | 'wrong-term' | 'valid' = 'refuse'
    const b = await fixture(own, (body, response) => {
      const { previous, length } = requestShape(body)
      if (mode === 'refuse' || length !== 0) {
        send(response, 409, { error: { code: 'internal_error', message: 'internal_error' } })
        return
      }
      assert.equal(previous, 1)
      send(response, 200, {
        id: mode === 'wrong-peer' ? 'c' : 'b',
        term: mode === 'wrong-term' ? 3 : 2,
        matchIndex: mode === 'over' ? 3 : mode === 'under' ? 0 : 1,
      })
    })
    const c = await fixture(own, (_, response) => send(response, 421, {}))
    const a = await launch(own, dir, 'a', { seed: 1, b: b.origin, c: c.origin }).ready()
    for (const value of [2, 3]) {
      error(await call(a.origin, '/entries', { operationId: `op-${value}`, value }), 502, 'upstream_failure')
    }
    for (const variant of ['over', 'under', 'wrong-peer', 'wrong-term', 'valid'] as const) {
      mode = variant
      const before = b.count
      const report = await call(a.origin, '/replicate', {})
      assert.equal(report.status, 200)
      assert.ok(exact(report.body, ['state', 'peers']))
      assert.deepEqual(report.body.peers, [
        { id: 'b', matchIndex: variant === 'valid' ? 1 : 0, outcome: 'failed' },
        { id: 'c', matchIndex: 0, outcome: 'failed' },
      ])
      assert.equal(b.count - before, variant === 'valid' ? 2 : 1)
      await state(a.origin, 0, 3)
    }
  })
})

test('integration: deadline invalidates late votes and busy admission is released', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    const entered = latch<void>()
    const later = latch<void>()
    const completed = latch<void>()
    const canceled = latch<void>()
    let holdAck = true
    const b = await fixture(own, async (body, response, disconnected) => {
      const { previous, length } = requestShape(body)
      if (holdAck) {
        entered.release()
        await disconnected
        canceled.release()
        await later.promise
        response.once('error', () => {})
      }
      send(response, 200, { id: 'b', term: 2, matchIndex: previous + length })
      completed.release()
    })
    own(() => later.release())
    const c = await fixture(own, (_, response, disconnected) => disconnected.then(() => { assert.equal(response.destroyed, true) }))
    const a = await launch(own, dir, 'a', { b: b.origin, c: c.origin }).ready()
    const { result: pending } = ownedCall(own, signal =>
      call(a.origin, '/entries', { operationId: 'slow', value: 3 }, signal))
    await within(entered.promise)
    error(await call(a.origin, '/replicate', {}), 503, 'busy')
    error(await pending, 504, 'timeout')
    await within(canceled.promise)
    later.release()
    await within(completed.promise)
    holdAck = false
    await state(a.origin, 0, 1)
    const retry = await call(a.origin, '/entries', { operationId: 'slow', value: 3 })
    assert.equal(retry.status, 200, retry.text)
    await state(a.origin, 1, 1)
  })
})

test('integration: SQLite failure rolls back the log and locks follower writes until restart', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    const b = launch(own, dir, 'b')
    const serving = await b.ready()
    function sql(statement: string): void {
      const db = new DatabaseSync(b.path)
      try { db.exec(statement) } finally { db.close() }
    }
    sql(`CREATE TRIGGER broken AFTER UPDATE ON replica BEGIN SELECT RAISE(FAIL, 'simulated storage failure'); END;`)
    const request = {
      ...heartbeat, prevLogIndex: 0, prevLogTerm: 0,
      entries: [{ ...entry, index: 1 }], leaderCommit: 1,
    }
    error(await call(serving.origin, '/append-entries', request), 500, 'internal_error')
    sql('DROP TRIGGER broken')
    error(await call(serving.origin, '/append-entries', request), 500, 'internal_error')
    await state(serving.origin, 0, 0)
    await b.stop()
    const restart = await launch(own, dir, 'b').ready()
    await state(restart.origin, 0, 0)
    assert.deepEqual((await call(restart.origin, '/append-entries', request)).body, { id: 'b', term: 2, matchIndex: 1 })
    await state(restart.origin, 1, 1)
  })
})

test('integration: SQLITE_BUSY at leader COMMIT rolls back the index and cancels other votes', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    const follower = await launch(own, dir, 'b').ready()
    const entered = latch<void>()
    const closed = latch<void>()
    const lagging = await fixture(own, async (_, _response, disconnected) => {
      entered.release()
      await disconnected
      closed.release()
    })
    let holdReadLock: (() => void) | undefined
    const fast = await fixture(own, async (body, response, disconnected) => {
      await Promise.race([entered.promise, disconnected])
      if (response.destroyed) return
      const result = await call(follower.origin, '/append-entries', body)
      assert.equal(result.status, 200)
      holdReadLock?.()
      send(response, result.status, result.body)
    })
    const options = { b: fast.origin, c: lagging.origin }
    const leader = launch(own, dir, 'a', options)
    const serving = await leader.ready()
    const reader = new DatabaseSync(leader.path, { readOnly: true })
    try {
      assert.equal(reader.prepare('PRAGMA journal_mode').get()?.journal_mode, 'delete')
      const op = { operationId: 'commit-fault', value: 7 }
      holdReadLock = () => {
        holdReadLock = undefined
        // The first append is already durable. This SHARED lock allows the
        // writer's BEGIN IMMEDIATE and UPDATE, but blocks its exclusive COMMIT.
        reader.exec('BEGIN')
        assert.equal(reader.prepare('SELECT commit_index, log FROM replica').get()?.log,
          JSON.stringify([{ ...op, index: 1, term: 2 }]))
      }
      error(await call(serving.origin, '/entries', op), 500, 'internal_error')
      await within(closed.promise)
      assert.equal(reader.isTransaction, true)
      reader.exec('ROLLBACK')
      const persisted = reader.prepare('SELECT commit_index, log FROM replica').get()
      assert.equal(persisted?.commit_index, 0)
      assert.equal(persisted?.log, JSON.stringify([{ ...op, index: 1, term: 2 }]))
      await state(serving.origin, 0, 1)
      await state(follower.origin, 0, 1)
      error(await call(serving.origin, '/replicate', {}), 500, 'internal_error')
    } finally { reader.close() }
    await leader.stop()
    const restarted = await launch(own, dir, 'a', options).ready()
    await state(restarted.origin, 0, 1)
    assert.equal((await call(restarted.origin, '/entries', { operationId: 'commit-fault', value: 7 })).status, 200)
    await state(restarted.origin, 1, 1)
  })
})

function rawJson(payload: string | Buffer, extra = '', method = 'POST /append-entries'): Buffer {
  const body = Buffer.from(payload)
  return Buffer.concat([
    Buffer.from(`${method} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: ${jsonMedia}\r\nContent-Length: ${body.length}\r\n${extra}\r\n`),
    body,
  ])
}

function chunkedWire(start: string, payload: string): string {
  return `${start}\r\nConnection: close\r\nContent-Type: ${jsonMedia}\r\nTransfer-Encoding: chunked\r\n\r\n${Buffer.byteLength(payload).toString(16)}\r\n${payload}\r\n0\r\n\r\n`
}

test('integration: HTTP/1.0 chunked AppendEntries cannot mutate the follower', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    const b = await launch(own, dir, 'b').ready()
    const payload = JSON.stringify({
      ...heartbeat, prevLogIndex: 0, prevLogTerm: 0, entries: [{ ...entry, index: 1 }], leaderCommit: 1,
    })
    const result = await rawCall(b.port, chunkedWire('POST /append-entries HTTP/1.0\r\nHost: localhost', payload))
    assert.match(result, /^HTTP\/1\.[01] 400 /)
    assert.match(result, /"code":"invalid_body"/)
    await state(b.origin, 0, 0)
  })
})

test('integration: inbound chunked JSON accepts 8192 bytes and rejects 8193 before append', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    const b = await launch(own, dir, 'b').ready()
    const c = await launch(own, dir, 'c').ready()
    const a = await launch(own, dir, 'a', { b: b.origin, c: c.origin }).ready()
    const start = 'POST /entries HTTP/1.1\r\nHost: localhost'
    const payload = JSON.stringify({ operationId: 'chunk-limit', value: 9 })
    const oversized = await rawCall(a.port, chunkedWire(start, payload.padEnd(8193)))
    assert.match(oversized, /^HTTP\/1\.1 413 /)
    assert.match(oversized, /"code":"too_large"/)
    await state(a.origin, 0, 0)

    const accepted = await rawCall(a.port, chunkedWire(start, payload.padEnd(8192)))
    assert.match(accepted, /^HTTP\/1\.1 200 /)
    assert.match(accepted, /"index":1,"committed":true/)
    await state(a.origin, 1, 1)
  })
})

test('integration: inbound routing, detached sockets and serialized wire bounds reject independently', { timeout: 12000 }, async () => {
  await isolated(async (dir, own) => {
    const b = await launch(own, dir, 'b').ready()
    const payload = JSON.stringify(heartbeat)
    const get = 'GET /state HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n'
    const exactHeader = (get + 'X-Pad:').padEnd(8187) + 'v\r\n\r\n'
    assert.equal(Buffer.byteLength(exactHeader), 8192)
    const success = await rawCall(b.port, exactHeader)
    assert.match(success, /^HTTP\/1\.1 200 /)
    assert.match(success, /\r\n[Cc]ontent-[Tt]ype: application\/json;charset=utf-8\r\n/)
    const validEscaped = payload.replace(/"(?:[^"\\]|\\[\s\S])*"/g, token => {
      const decoded: unknown = JSON.parse(token)
      assert.equal(typeof decoded, 'string')
      assert.ok(typeof decoded === 'string')
      return `"${Array.from(decoded, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')}"`
    })
    assert.deepEqual(JSON.parse(validEscaped), heartbeat)
    const oversized = validEscaped.padEnd(8193)
    assert.deepEqual(JSON.parse(oversized), heartbeat)
    const cases: readonly [string | Buffer, number, string][] = [
      [get.replace('/state', '/missing') + '\r\n', 404, 'not_found'],
      [get.replace('/state', '/state?extra=1') + '\r\n', 400, 'invalid_query'],
      [get.replace('GET', 'PUT') + '\r\n', 405, 'method_not_allowed'],
      [get + 'Content-Length: 1\r\n\r\n ', 400, 'invalid_body'],
      [get + 'Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n', 400, 'invalid_body'],
      [get + 'Expect: 100-continue\r\n\r\n', 400, 'invalid_body'],
      [get.replace('Connection: close', 'Connection: Upgrade') + 'Upgrade: protocol\r\n\r\n', 400, 'invalid_body'],
      ['CONNECT localhost:80 HTTP/1.1\r\nHost: localhost\r\n\r\n', 405, 'method_not_allowed'],
      [rawJson(payload, 'Content-Type: application/json\r\n'), 400, 'duplicate_header'],
      [rawJson(payload).toString().replace(jsonMedia, 'text/plain'), 415, 'unsupported_media_type'],
      [rawJson(oversized), 413, 'too_large'],
      [rawJson(Buffer.from([0x22, 0xff, 0x22])), 400, 'invalid_body'],
      [rawJson(payload.replace('"term":2', '"term":2,"\\u0074erm":2')), 400, 'invalid_body'],
      [exactHeader.replace('X-Pad:', 'X-Pad: '), 431, 'headers_too_large'],
    ]
    for (const [wire, status, code] of cases) {
      const result = await rawCall(b.port, wire)
      assert.match(result, new RegExp(`^HTTP/1\\.1 ${status} `))
      assert.match(result, new RegExp(code))
      assert.match(result, /\r\n[Cc]ontent-[Tt]ype: application\/json;charset=utf-8\r\n/)
      if (status === 405) assert.match(result, /\r\nAllow: GET/i)
    }
    for (const bad of [null, [], true, { ...heartbeat, term: { toString: null } }, { ...heartbeat, extra: true }]) {
      error(await call(b.origin, '/append-entries', bad), 400, 'invalid_body')
    }
    await state(b.origin, 0, 0)
  })
})

test('integration: informational response followed by a final ACK leaves the leader alive and uncommitted', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    const ackBody = JSON.stringify({ id: 'b', term: 2, matchIndex: 1 })
    const b = await rawPeer(own, socket => {
      socket.end('HTTP/1.1 100 Continue\r\n\r\n' +
        `HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: ${jsonMedia}\r\nContent-Length: ${Buffer.byteLength(ackBody)}\r\n\r\n${ackBody}`)
    })
    const c = await fixture(own, (_, response) => send(response, 421, {}))
    const a = await launch(own, dir, 'a', { b: b.origin, c: c.origin }).ready()
    error(await call(a.origin, '/entries', { operationId: 'informational', value: 13 }), 502, 'upstream_failure')
    assert.deepEqual(await state(a.origin, 0, 1), [
      { index: 1, term: 2, operationId: 'informational', value: 13, committed: false },
    ])
    assert.deepEqual([b.count, c.count], [1, 1])
  })
})

test('integration: raw client cleanup reports a tail exception after cancellation settles the result', async () => {
  await isolated(async (_, own) => {
    const b = await rawPeer(own, () => {})
    const controller = new AbortController()
    const failure = new Error('fixture tail callback failed')
    const tail = {
      afterMs: 0,
      get body(): string {
        controller.abort()
        throw failure
      },
    }
    await assert.rejects(rawCall(Number(new URL(b.origin).port),
      'POST /append-entries HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n',
      tail, controller.signal), error => {
      assert.ok(error instanceof AggregateError)
      assert.deepEqual(error.errors, [controller.signal.reason, failure])
      return true
    })
  })
})

test('integration: an oversized chunk declaration fails while the peer keeps the body open', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    const peerClosed = latch<void>()
    const b = await rawPeer(own, socket => {
      socket.once('close', () => peerClosed.release())
      socket.write(`HTTP/1.1 200 OK\r\nContent-Type: ${jsonMedia}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2001\r\n`)
    })
    const c = await fixture(own, (_, response) => send(response, 421, {}))
    const a = await launch(own, dir, 'a', { b: b.origin, c: c.origin }).ready()
    const operation = { operationId: 'oversized-declaration', value: 13 }
    error(await call(a.origin, '/entries', operation), 502, 'upstream_failure')
    await within(peerClosed.promise)
    assert.deepEqual(await state(a.origin, 0, 1), [
      { index: 1, term: 2, ...operation, committed: false },
    ])
    assert.equal(b.count, 1)
  })
})

test('integration: peer wire validation rejects redirects, excess bytes, duplicates and malformed semantic errors', { timeout: 12000 }, async () => {
  await isolated(async (dir, own) => {
    const destination = await fixture(own, (_, response) => send(response, 200, { id: 'b', term: 2, matchIndex: 1 }))
    const c = await fixture(own, (_, response) => send(response, 421, {}))
    const valid = JSON.stringify({ id: 'b', term: 2, matchIndex: 1 })
    function wire(status: number, body: string | Buffer, extra = '', media = jsonMedia): Buffer {
      const bytes = Buffer.from(body)
      return Buffer.concat([
        Buffer.from(`HTTP/1.1 ${status} Reply\r\nConnection: close\r\nContent-Type: ${media}\r\nContent-Length: ${bytes.length}\r\n${extra}\r\n`),
        bytes,
      ])
    }
    let response = wire(307, '{}', `Location: ${destination.origin}/steal\r\n`)
    let keepOpen = false
    const peer = await rawPeer(own, socket => {
      if (keepOpen) socket.write(response)
      else socket.end(response)
    })
    const a = await launch(own, dir, 'a', { b: peer.origin, c: c.origin }).ready()
    const operation = { operationId: 'transport', value: 13 }
    error(await call(a.origin, '/entries', operation), 502, 'upstream_failure')
    assert.equal(destination.count, 0, 'redirect payload reached its destination')
    for (const malformed of [
      Buffer.concat([wire(200, valid), wire(200, valid)]),
      wire(200, valid, 'Content-Type: application/json;charset=utf-8\r\n'),
      wire(200, valid, `X-Pad:${' '.repeat(8192)}v\r\n`),
      wire(200, valid, '', 'application/json'),
      wire(200, valid, 'Content-Encoding: gzip\r\n'),
      wire(200, valid.padEnd(8193)),
      wire(200, Buffer.from([0x22, 0xc0, 0xaf, 0x22])),
      wire(101, valid, 'Upgrade: unknown\r\n'),
      wire(409, 'null'),
      wire(409, '[]'),
      wire(409, '{"error":{"code":"prefix_mismatch","message":"other"}}'),
      wire(409, '{"error":{"code":"internal_error","message":"internal_error"}}'),
      Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: ${jsonMedia}\r\nConnection: close\r\n\r\n${valid}`),
    ]) {
      response = malformed
      const before = peer.count
      error(await call(a.origin, '/entries', operation), 502, 'upstream_failure')
      assert.equal(peer.count - before, 1, 'malformed response triggered a replay')
    }
    await state(a.origin, 0, 1)
    for (const malformed of [
      chunkedWire('HTTP/1.1 200 OK', valid.padEnd(8193)),
      chunkedWire('HTTP/1.0 200 OK', valid),
    ]) {
      response = Buffer.from(malformed)
      error(await call(a.origin, '/entries', operation), 502, 'upstream_failure')
      await state(a.origin, 0, 1)
    }
    const report = await call(a.origin, '/replicate', {})
    assert.equal(report.status, 200)
    assert.ok(exact(report.body, ['state', 'peers']))
    assert.deepEqual(report.body.peers, [
      { id: 'b', matchIndex: 0, outcome: 'failed' },
      { id: 'c', matchIndex: 0, outcome: 'failed' },
    ])
    await state(a.origin, 0, 1)
    // A valid framed message ends at the HTTP body boundary, even with FIN held.
    response = Buffer.from(chunkedWire('HTTP/1.1 200 OK', valid.padEnd(8192)))
    keepOpen = true
    const reply = await call(a.origin, '/entries', operation)
    assert.equal(reply.status, 200, reply.text)
    assert.deepEqual(reply.body, { index: 1, committed: true })
    await state(a.origin, 1, 1)
  })
})

test('integration: caller disconnect cancels both RPCs and a later retry acquires admission', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    const enteredB = latch<void>()
    const enteredC = latch<void>()
    const closedB = latch<void>()
    const closedC = latch<void>()
    const b = await fixture(own, async (_, _response, disconnected) => {
      enteredB.release()
      await disconnected
      closedB.release()
    })
    const c = await fixture(own, async (_, _response, disconnected) => {
      enteredC.release()
      await disconnected
      closedC.release()
    })
    const a = await launch(own, dir, 'a', { b: b.origin, c: c.origin }).ready()
    const operation = { operationId: 'canceled', value: 88 }
    const { result: write, cancel } = ownedCall(own, signal => call(a.origin, '/entries', operation, signal))
    await within(Promise.all([enteredB.promise, enteredC.promise]))
    cancel()
    await assert.rejects(write, { name: 'AbortError' })
    await within(Promise.all([closedB.promise, closedC.promise]))
    await state(a.origin, 0, 1)
    const report = await call(a.origin, '/replicate', {})
    assert.equal(report.status, 200, report.text)
    assert.ok(exact(report.body, ['state', 'peers']))
    assert.deepEqual(report.body.peers, [
      { id: 'b', matchIndex: 0, outcome: 'timeout' },
      { id: 'c', matchIndex: 0, outcome: 'timeout' },
    ])
    await state(a.origin, 0, 1)
  })
})

test('integration: SIGTERM cancels active replication and the leader exits cleanly', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    const enteredB = latch<void>()
    const enteredC = latch<void>()
    const closedB = latch<void>()
    const closedC = latch<void>()
    const b = await fixture(own, async (body, _, disconnected) => {
      assert.equal(requestShape(body).length, 1)
      enteredB.release()
      await disconnected
      closedB.release()
    })
    const c = await fixture(own, async (body, _, disconnected) => {
      assert.equal(requestShape(body).length, 1)
      enteredC.release()
      await disconnected
      closedC.release()
    })
    const options = { b: b.origin, c: c.origin }
    const leader = launch(own, dir, 'a', options)
    const a = await leader.ready()
    const deadline = performance.now() + 400
    let stopping = false
    function shutdownDisconnect(error: unknown): boolean {
      return stopping && error instanceof Error &&
        /^(socket hang up|HTTP exchange closed before completion|Incomplete fixture response)$/.test(error.message)
    }
    const { result: pending } = ownedCall(own, signal =>
      call(a.origin, '/entries', { operationId: 'shutdown', value: 4 }, signal), shutdownDisconnect)
    await within(Promise.all([enteredB.promise, enteredC.promise]), deadline - performance.now())
    stopping = true
    await within(Promise.all([
      assert.rejects(pending, shutdownDisconnect), leader.stop(), closedB.promise, closedC.promise,
    ]), deadline - performance.now())
    assert.ok(performance.now() < deadline, 'shutdown exceeded the fixture deadline')
    const restarted = await launch(own, dir, 'a', options).ready()
    const entries = await state(restarted.origin, 0, 1)
    assert.deepEqual(entries[0], { index: 1, term: 2, operationId: 'shutdown', value: 4, committed: false })
    assert.deepEqual([b.count, c.count], [1, 1])
  })
})

test('integration: the body EOF shares the operation deadline and incomplete JSON never appends', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    const a = await launch(own, dir, 'a').ready()
    const body = '{"operationId":"incomplete","value":1'
    const wire = `POST /entries HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: ${jsonMedia}\r\nContent-Length: ${body.length + 1}\r\n\r\n${body}`
    const result = await rawCall(a.port, wire)
    assert.match(result, /^HTTP\/1\.1 504 /)
    assert.match(result, /"code":"timeout"/)
    await state(a.origin, 0, 0)
  })
})

test('integration: a complete ACK JSON in an unterminated chunked body cannot vote', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    const partial = latch<void>()
    const completed = latch<void>()
    const b = await fixture(own, async (body, response) => {
      const { previous, length } = requestShape(body)
      await delay(290)
      response.writeHead(200, { 'content-type': jsonMedia, 'transfer-encoding': 'chunked', connection: 'close' })
      response.write(JSON.stringify({ id: 'b', term: 2, matchIndex: previous + length }))
      partial.release()
      await delay(290)
      response.once('error', () => {})
      response.end()
      completed.release()
    })
    const c = await fixture(own, (_, response) => send(response, 500, { error: { code: 'internal_error', message: 'internal_error' } }))
    const a = await launch(own, dir, 'a', { b: b.origin, c: c.origin }).ready()
    const { result: pending } = ownedCall(own, signal =>
      call(a.origin, '/entries', { operationId: 'missing-eof', value: 4 }, signal))
    await within(partial.promise)
    error(await pending, 504, 'timeout')
    await within(completed.promise)
    await state(a.origin, 0, 1)
  })
})

test('integration: inbound body and peer ACK share the same 500 ms deadline', { timeout: 10000 }, async () => {
  await isolated(async (dir, own) => {
    const ackStarted = latch<void>()
    const b = await fixture(own, async (body, response, disconnected) => {
      const { previous, length } = requestShape(body)
      assert.equal(previous + length, 1)
      const ackBody = JSON.stringify({ id: 'b', term: 2, matchIndex: 1 })
      response.writeHead(200, {
        'content-type': jsonMedia, 'content-length': Buffer.byteLength(ackBody), connection: 'close',
      })
      response.write(ackBody.slice(0, -1))
      ackStarted.release()
      const timer = new AbortController()
      void disconnected.then(() => timer.abort())
      try {
        await delay(350, undefined, { signal: timer.signal })
        response.end(ackBody.slice(-1))
      } catch (error) {
        if (!timer.signal.aborted) throw error
      }
    })
    const c = await fixture(own, (_, response) => send(response, 421, {}))
    const a = await launch(own, dir, 'a', { b: b.origin, c: c.origin }).ready()
    const body = JSON.stringify({ operationId: 'shared-deadline', value: 4 })
    const wire = `POST /entries HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: ${jsonMedia}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body.slice(0, -1)}`
    const { result: pending } = ownedCall(own, signal =>
      rawCall(a.port, wire, { body: body.slice(-1), afterMs: 220 }, signal))
    await within(ackStarted.promise)
    const result = await pending
    assert.match(result, /^HTTP\/1\.1 504 /)
    assert.match(result, /"code":"timeout"/)
    const entries = await state(a.origin, 0, 1)
    assert.deepEqual(entries, [{ index: 1, term: 2, operationId: 'shared-deadline', value: 4, committed: false }])
  })
})
