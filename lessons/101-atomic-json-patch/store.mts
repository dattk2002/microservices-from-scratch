import type { DatabaseSync } from 'node:sqlite'
import { Fault, conflict, validateDocument, version, versionLimit } from './contract.mts'
import { decodeJson } from './json.mts'
import { applyPatch } from './patch.mts'
import { configuredPort, serve, snapshotReply } from './transport.mts'
import type { Snapshot } from './transport.mts'

function repository(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL CHECK (version BETWEEN 0 AND 1000000),
      document TEXT NOT NULL
    ) STRICT;
    INSERT INTO documents (id, version, document)
    VALUES (1, 0, '{"items":[0,1,2]}') ON CONFLICT (id) DO NOTHING;
  `)
  const select = db.prepare('SELECT version, document FROM documents WHERE id = 1')
  const update = db.prepare('UPDATE documents SET version = ?, document = ? WHERE id = 1 AND version = ?')

  function read(): Snapshot {
    const row = select.get()
    if (!row || !version(row.version) || typeof row.document !== 'string') throw new Error('Invalid database row')
    try {
      const document = decodeJson(Buffer.from(row.document))
      validateDocument(document)
      return { version: row.version, document }
    } catch {
      throw new Error('Invalid stored document')
    }
  }

  function patch(expected: number, operations: unknown): Snapshot {
    db.exec('BEGIN IMMEDIATE')
    try {
      const current = read()
      if (current.version !== expected) throw new Fault(412, 'precondition_failed')
      if (current.version === versionLimit) conflict()
      const document = applyPatch(current.document, operations)
      const next = { version: current.version + 1, document }
      if (update.run(next.version, JSON.stringify(document), expected).changes !== 1) {
        throw new Fault(412, 'precondition_failed')
      }
      db.exec('COMMIT')
      return next
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }
  return { read, patch }
}

if (import.meta.main) {
  const port = configuredPort(3101)
  const path = process.env.DB_PATH
  if (!path) throw new Error('DB_PATH is required')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path)
  try {
    const documents = repository(db)
    await serve('store', port, call => snapshotReply(call.method === 'GET'
      ? documents.read() : documents.patch(call.expected, call.operations)))
  } finally {
    db.close()
  }
}
