export type Id = 'a' | 'b' | 'c'
export interface Entry { index: number; term: number; operationId: string; value: number }
export interface ReplicaState { id: Id; term: number; commitIndex: number; entries: readonly Entry[] }
export interface AppendRequest {
  leaderId: 'a'; term: number; prevLogIndex: number; prevLogTerm: number
  entries: readonly Entry[]; leaderCommit: number
}
export type AppendOutcome = { state: ReplicaState } & (
  { ok: true; matchIndex: number } | { ok: false; reason: 'prefix' | 'protocol' }
)
export const term = 2
export const limit = 16
export function canonical(index: number): Entry {
  return { index, term: 1, operationId: `seed-${index}`, value: index }
}

export function validOperationId(value: unknown): value is string {
  return typeof value === 'string' && /^[\x00-\x7f]{1,32}$/.test(value)
}

export function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

export function validLog(entries: readonly Entry[], prevIndex = 0, prevTerm = 0): boolean {
  const ids = new Set<string>()
  if (prevIndex + entries.length > limit) return false
  return entries.every((entry, offset) => {
    const index = prevIndex + offset + 1
    if (entry.index !== index || !integer(entry.term, Math.max(1, prevTerm), term)
      || !validOperationId(entry.operationId) || !integer(entry.value, 0, 100) || ids.has(entry.operationId)) return false
    if (entry.term === 1 && (entry.operationId !== canonical(index).operationId || entry.value !== index)) return false
    prevTerm = entry.term
    ids.add(entry.operationId)
    return true
  })
}

export function applyAppend(state: ReplicaState, request: AppendRequest): AppendOutcome {
  const reject = (reason: 'prefix' | 'protocol'): AppendOutcome => ({ state, ok: false, reason })
  const { prevLogIndex, prevLogTerm } = request
  if (state.id === 'a' || state.term !== term || request.leaderId !== 'a' || request.term !== term
    || !integer(prevLogIndex, 0, limit) || !integer(prevLogTerm, prevLogIndex === 0 ? 0 : 1, prevLogIndex === 0 ? 0 : term)
    || !integer(request.leaderCommit, 0, limit) || !validLog(request.entries, prevLogIndex, prevLogTerm)) return reject('protocol')
  if (prevLogIndex !== 0 && state.entries[prevLogIndex - 1]?.term !== prevLogTerm) return reject('prefix')
  // A truncation must not hide a same-term command mismatch farther into the suffix.
  for (const incoming of request.entries) {
    const local = state.entries[incoming.index - 1]
    if (local?.term === incoming.term
      && (local.operationId !== incoming.operationId || local.value !== incoming.value)) return reject('protocol')
  }
  const entries = [...state.entries]
  for (const incoming of request.entries) {
    const local = entries[incoming.index - 1]
    if (local?.term !== incoming.term) {
      if (incoming.index <= state.commitIndex) return reject('protocol')
      entries.splice(incoming.index - 1)
      entries.push({ ...incoming })
    }
  }
  if (!validLog(entries)) return reject('protocol')
  const matchIndex = prevLogIndex + request.entries.length
  const commitIndex = Math.max(state.commitIndex, Math.min(request.leaderCommit, matchIndex))
  return { state: { ...state, entries, commitIndex }, ok: true, matchIndex }
}

export function commitCandidate(entries: readonly Entry[], match: Readonly<Record<Id, number>>, currentCommit: number): number {
  for (let offset = entries.length - 1; offset >= currentCommit; offset--) {
    const entry = entries[offset]
    if (entry?.term === term && match.a >= entry.index && (match.b >= entry.index || match.c >= entry.index)) return entry.index
  }
  return currentCommit
}
