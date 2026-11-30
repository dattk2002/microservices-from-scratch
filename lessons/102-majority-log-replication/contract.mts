import { integer, limit, term, validLog, validOperationId } from './core.mts'
import type { AppendRequest, Entry, Id } from './core.mts'

export const wireLimit = 8192
export const jsonMedia = 'application/json;charset=utf-8'

export class Fault extends Error {
  readonly status: number
  constructor(status: number, code: string) {
    super(code)
    this.status = status
  }
}

export const invalid = () => new Fault(400, 'invalid_body')
export const timeout = () => new Fault(504, 'timeout')
export const upstream = () => new Fault(502, 'upstream_failure')
export const tooLarge = () => new Fault(413, 'too_large')

export function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

// JSON.parse checks grammar. A second lexical pass checks decoded object keys,
// including equivalent spellings such as "id" and "\u0069d".
export function decodeJson(bytes: Buffer): unknown {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    const value: unknown = JSON.parse(text)
    const objects: (Set<string> | null)[] = []
    const tokens = /"(?:[^"\\]|\\[\s\S])*"(?=\s*(:)?)|[{}\[\]]/g
    for (const match of text.matchAll(tokens)) {
      const token = match[0]
      if (token === '{') objects.push(new Set())
      else if (token === '[') objects.push(null)
      else if (token === '}' || token === ']') objects.pop()
      else if (match[1] === ':') {
        const key: unknown = JSON.parse(token)
        const scope = objects.at(-1)
        if (typeof key !== 'string' || !scope || scope.has(key)) throw invalid()
        scope.add(key)
      }
    }
    return value
  } catch {
    throw invalid()
  }
}

export function parseEntries(value: unknown): Entry[] {
  if (!Array.isArray(value) || value.length > limit) throw invalid()
  const entries: Entry[] = []
  const items: readonly unknown[] = value
  for (const item of items) {
    if (!exact(item, ['index', 'term', 'operationId', 'value']) || !integer(item.index, 1, limit)
      || !integer(item.term, 1, term) || !validOperationId(item.operationId) || !integer(item.value, 0, 100)) throw invalid()
    entries.push({ index: item.index, term: item.term, operationId: item.operationId, value: item.value })
  }
  return entries
}

export function parseAppend(value: unknown): AppendRequest {
  if (!exact(value, ['leaderId', 'term', 'prevLogIndex', 'prevLogTerm', 'entries', 'leaderCommit'])
    || value.leaderId !== 'a' || value.term !== term || !integer(value.prevLogIndex, 0, limit)
    || !integer(value.prevLogTerm, value.prevLogIndex === 0 ? 0 : 1, value.prevLogIndex === 0 ? 0 : term)
    || !integer(value.leaderCommit, 0, limit)) throw invalid()
  const entries = parseEntries(value.entries)
  if (!validLog(entries, value.prevLogIndex, value.prevLogTerm)) throw invalid()
  return { leaderId: 'a', term, prevLogIndex: value.prevLogIndex, prevLogTerm: value.prevLogTerm, entries, leaderCommit: value.leaderCommit }
}

export function parseOperation(value: unknown): { operationId: string; value: number } {
  if (!exact(value, ['operationId', 'value']) || !validOperationId(value.operationId) || !integer(value.value, 0, 100)) throw invalid()
  return { operationId: value.operationId, value: value.value }
}

export function envelope(code: string): { error: { code: string; message: string } } {
  return { error: { code, message: code } }
}

export function ack(status: number, body: unknown, id: Id, request: AppendRequest): 'matched' | 'prefix' {
  if (status === 409 && exact(body, ['error']) && exact(body.error, ['code', 'message'])
    && body.error.code === 'prefix_mismatch' && body.error.message === 'prefix_mismatch') return 'prefix'
  if (status !== 200 || !exact(body, ['id', 'term', 'matchIndex']) || body.id !== id || body.term !== term
    || body.matchIndex !== request.prevLogIndex + request.entries.length) throw upstream()
  return 'matched'
}
