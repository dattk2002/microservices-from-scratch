import { applyAppend, commitCandidate, limit, term } from './core.mts'
import type { AppendRequest, Id, ReplicaState } from './core.mts'
import { ack, exact, Fault, invalid, parseAppend, parseOperation, timeout, upstream } from './contract.mts'
import { bootstrap, openReplica, seedJson } from './persistence.mts'
import { configuredPort, forward, peerOrigin, serve } from './transport.mts'
import type { Budget, Reply, Route } from './transport.mts'

type PeerId = 'b' | 'c'
type Outcome = 'caught_up' | 'failed' | 'timeout'
interface Progress { id: PeerId; origin: URL; nextIndex: number; matchIndex: number }

const ok = (body: unknown): Reply => ({ status: 200, body })

function visible(state: ReplicaState) {
  return {
    ...state,
    entries: state.entries.map(entry => ({ ...entry, committed: entry.index <= state.commitIndex })),
  }
}

export function coordinator(store: ReturnType<typeof openReplica>, peers: readonly Progress[], replicate = forward) {
  let active: AbortController | undefined

  async function handle(route: Route, read: () => Promise<unknown>, caller: AbortSignal, scope: Budget): Promise<Reply> {
    if (route === '/state') return ok(visible(store.state))
    if (store.failed) throw new Fault(500, 'internal_error')
    if (route === '/append-entries') {
      const request = parseAppend(await read())
      const result = applyAppend(store.state, request)
      scope.check()
      if (!result.ok) {
        if (store.failed) throw new Fault(500, 'internal_error')
        throw new Fault(409, result.reason === 'prefix' ? 'prefix_mismatch' : 'protocol_violation')
      }
      store.save(result.state, scope.check)
      scope.check()
      return ok({ id: store.state.id, term, matchIndex: result.matchIndex })
    }
    if (active) throw new Fault(503, 'busy')
    const generation = new AbortController()
    active = generation
    const signal = AbortSignal.any([generation.signal, scope.signal])

    function live(): void {
      if (store.failed) throw new Fault(500, 'internal_error')
      scope.check()
      if (active !== generation) throw new Error('Stale coordinator')
      signal.throwIfAborted()
    }

    try {
      const body = await read()
      live()
      let index: number | undefined
      if (route === '/entries') {
        const operation = parseOperation(body)
        const existing = store.state.entries.find(entry => entry.operationId === operation.operationId)
        if (existing) {
          if (operation.value !== existing.value) throw new Fault(409, 'operation_conflict')
          index = existing.index
          if (index <= store.state.commitIndex) return ok({ index, committed: true })
          if (existing.term !== term && !store.state.entries.slice(index).some(entry => entry.term === term)) {
            throw new Fault(409, 'current_term_required')
          }
        } else {
          if (store.state.entries.length === limit) throw new Fault(409, 'log_full')
          index = store.state.entries.length + 1
          store.save({ ...store.state, entries: [...store.state.entries, { ...operation, index, term }] }, live)
          live()
        }
      } else if (!exact(body, [])) throw invalid()

      const entries = store.state.entries
      const last = entries.length
      let committed: Reply | undefined
      const appendRequests = new AbortController()
      const appendSignal = AbortSignal.any([signal, appendRequests.signal])

      function advance(): void {
        live()
        const match = { a: last, b: 0, c: 0 }
        for (const peer of peers) match[peer.id] = peer.matchIndex
        const commitIndex = commitCandidate(entries, match, store.state.commitIndex)
        if (commitIndex > store.state.commitIndex) store.save({ ...store.state, commitIndex }, live)
        live()
        if (index !== undefined && store.state.commitIndex >= index) {
          appendRequests.abort()
          committed = ok({ index, committed: true })
          scope.replyEarly?.(committed)
        }
      }

      async function sync(peer: Progress): Promise<Outcome> {
        let attempts = 0
        let replayed = false
        let advertisedCommit = 0
        let caughtUp = false
        const request = async (previous: number, suffix: AppendRequest['entries'], requestSignal: AbortSignal) => {
          live()
          requestSignal.throwIfAborted()
          attempts++
          const snapshot: AppendRequest = {
            leaderId: 'a', term, prevLogIndex: previous, prevLogTerm: entries[previous - 1]?.term ?? 0,
            entries: suffix, leaderCommit: store.state.commitIndex,
          }
          const reply = await replicate(peer.origin, snapshot, scope, requestSignal)
          live()
          requestSignal.throwIfAborted()
          const result = ack(reply.status, reply.body, peer.id, snapshot)
          live()
          requestSignal.throwIfAborted()
          if (result === 'matched') {
            peer.matchIndex = snapshot.prevLogIndex + snapshot.entries.length
            peer.nextIndex = peer.matchIndex + 1
            advertisedCommit = Math.min(snapshot.leaderCommit, peer.matchIndex)
          }
          return result
        }
        try {
          // Explicit catch-up first verifies any known prefix. An empty
          // response can never certify entries beyond that exact probe.
          let previous = Math.min(last, peer.nextIndex - 1)
          let probe = route === '/replicate' && previous < last && previous > 0
          while (attempts < limit) {
            const result = await request(previous, probe ? [] : entries.slice(previous), appendSignal)
            live()
            appendSignal.throwIfAborted()
            if (result === 'prefix') {
              peer.matchIndex = 0
              peer.nextIndex = 1
              if (replayed) return 'failed'
              replayed = true
              previous = 0
              probe = false
              continue
            }
            advance()
            if (!probe) {
              caughtUp = true
              break
            }
            probe = false
          }
          // A matched append remains a successful log sync even if the
          // follow-up carrying leaderCommit fails or runs out of time.
          if (caughtUp && attempts < limit && advertisedCommit < store.state.commitIndex) {
            await request(last, [], signal)
          }
          return caughtUp ? 'caught_up' : 'failed'
        } catch (error) {
          if (store.failed) generation.abort()
          if (caughtUp) return 'caught_up'
          return error instanceof Fault && error.status === 504 ? 'timeout' : 'failed'
        }
      }

      const outcomes = await Promise.all(peers.map(sync))
      if (index !== undefined) {
        if (committed) return committed
        live()
        if (outcomes.includes('timeout')) throw timeout()
        throw upstream()
      }

      caller.throwIfAborted()
      if (store.failed) throw new Fault(500, 'internal_error')
      return ok({
        state: visible(store.state),
        peers: peers.map((peer, offset) => ({ id: peer.id, matchIndex: peer.matchIndex, outcome: outcomes[offset] })),
      })
    } finally {
      active = undefined
      generation.abort()
    }
  }

  return handle
}

export function configuredDatabasePath(path: string | undefined): string {
  if (!path || path === ':memory:' || /^file:/i.test(path)) {
    throw new Error('DB_PATH must name a persistent file using a plain filesystem path')
  }
  return path
}

async function main(): Promise<void> {
  const id = process.env.NODE_ID
  if (id !== 'a' && id !== 'b' && id !== 'c') throw new Error('NODE_ID must be a, b or c')
  const role = id === 'a' ? 'leader' : 'follower'
  if (process.env.ROLE !== undefined && process.env.ROLE !== role) throw new Error('ROLE disagrees with NODE_ID')
  if (process.env.TERM !== undefined && process.env.TERM !== String(term)) throw new Error('TERM must be 2')
  const path = configuredDatabasePath(process.env.DB_PATH)
  const initial = bootstrap(id, process.env.BOOTSTRAP ?? seedJson(0))
  const port = configuredPort(process.env.PORT ?? ({ a: '7100', b: '7101', c: '7102' })[id])
  const origins = id === 'a' ? [
    peerOrigin(process.env.PEER_B_ORIGIN ?? 'http://127.0.0.1:7101'),
    peerOrigin(process.env.PEER_C_ORIGIN ?? 'http://127.0.0.1:7102'),
  ] : []
  const peerPorts = origins.map(origin => Number(origin.port || (origin.protocol === 'https:' ? 443 : 80)))
  if (new Set(peerPorts).size !== peerPorts.length || peerPorts.includes(0)) throw new Error('Peer endpoints must be distinct and fixed')
  function checkPort(actual: number): void {
    if (peerPorts.includes(actual)) throw new Error('Leader port equals peer port')
  }
  checkPort(port)
  const { DatabaseSync } = await import('node:sqlite')
  const store = openReplica(DatabaseSync, path, id, initial)
  try {
    const peers = origins.map((origin, offset): Progress => ({
      id: offset === 0 ? 'b' : 'c', origin, nextIndex: store.state.entries.length + 1, matchIndex: 0,
    }))
    const routes = new Map<string, Route>([['/state', '/state']])
    if (id === 'a') {
      routes.set('/entries', '/entries')
      routes.set('/replicate', '/replicate')
    } else routes.set('/append-entries', '/append-entries')
    await serve(id, port, routes, coordinator(store, peers), checkPort)
  } finally { store.close() }
}

if (import.meta.main) {
  try { await main() } catch (error) {
    console.error(error instanceof Error ? error.message : 'Node startup failed')
    process.exitCode = 1
  }
}
