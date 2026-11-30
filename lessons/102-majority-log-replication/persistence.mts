import type { DatabaseSync } from 'node:sqlite'
import { canonical, integer, limit, term, validLog } from './core.mts'
import type { Entry, Id, ReplicaState } from './core.mts'
import { decodeJson, exact, parseEntries } from './contract.mts'

export interface Bootstrap {
  entries: Entry[]
  commitIndex: 0
}

export function bootstrap(id: Id, raw: string): Bootstrap {
  const value = decodeJson(Buffer.from(raw))
  if (!exact(value, ['entries', 'commitIndex']) || value.commitIndex !== 0) throw new Error('Invalid bootstrap')
  const entries = parseEntries(value.entries)
  if (entries.length > (id === 'a' ? limit - 1 : limit) || !validLog(entries) || entries.some(entry => entry.term !== 1)) {
    throw new Error('Invalid bootstrap recipe')
  }
  return { entries, commitIndex: 0 }
}

export function seedJson(length: number): string {
  return JSON.stringify({ entries: Array.from({ length }, (_, offset) => canonical(offset + 1)), commitIndex: 0 })
}

export function openReplica(Database: typeof DatabaseSync, path: string, id: Id, initial: Bootstrap) {
  const db = new Database(path)
  const metadata = JSON.stringify({ id, role: id === 'a' ? 'leader' : 'follower', term, bootstrap: initial })
  let state: ReplicaState = { id, term, ...initial }
  let persistedLog = JSON.stringify(initial.entries)
  let failed = false
  try {
    db.exec(`
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS replica (
        singleton INTEGER PRIMARY KEY CHECK (singleton=1),
        metadata TEXT NOT NULL, log TEXT NOT NULL, commit_index INTEGER NOT NULL
      ) STRICT;
    `)
    const row = db.prepare('SELECT metadata, log, commit_index FROM replica WHERE singleton=1').get()
    if (!row) {
      db.prepare('INSERT INTO replica VALUES (1, ?, ?, 0)').run(metadata, persistedLog)
    } else {
      if (row.metadata !== metadata || typeof row.log !== 'string') throw new Error('Replica configuration mismatch')
      const entries = parseEntries(decodeJson(Buffer.from(row.log)))
      if (!validLog(entries) || !integer(row.commit_index, 0, entries.length)) throw new Error('Invalid stored log')
      if (id === 'a' && (entries.length < initial.entries.length
        || initial.entries.some((_, offset) => entries[offset]?.term !== 1)
        || entries.slice(initial.entries.length).some(entry => entry.term !== term)
        || (row.commit_index > 0 && entries[row.commit_index - 1]?.term !== term))) throw new Error('Invalid leader history')
      // Preserve the stored bytes, since parsing normalizes entry key order.
      persistedLog = row.log
      state = { id, term, entries, commitIndex: row.commit_index }
    }
    const update = db.prepare(`
      UPDATE replica SET log=?, commit_index=?
      WHERE singleton=1 AND metadata=? AND log=? AND commit_index=?
    `)
    return {
      get state(): ReplicaState { return state },
      get failed(): boolean { return failed },
      save(next: ReplicaState, verify?: () => void): void {
        if (failed) throw new Error('Storage locked')
        let sqliteStep = true
        try {
          db.exec('BEGIN IMMEDIATE')
          const log = JSON.stringify(next.entries)
          if (update.run(log, next.commitIndex, metadata, persistedLog, state.commitIndex).changes !== 1) {
            throw new Error('Replica changed since it was read')
          }
          sqliteStep = false
          verify?.()
          sqliteStep = true
          db.exec('COMMIT')
          persistedLog = log
          state = next
        } catch (error) {
          if (sqliteStep) failed = true
          try {
            if (db.isTransaction) db.exec('ROLLBACK')
          } catch (rollbackError) {
            failed = true
            throw rollbackError
          }
          throw error
        }
      },
      close(): void { db.close() },
    }
  } catch (error) {
    db.close()
    throw error
  }
}
