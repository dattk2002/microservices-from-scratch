import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { tokenHash, TTL } from './contract.mts';

export type StoreConfig = {clientId: string; sub: string; scope: string};
export type RecordData = StoreConfig & {exp: number};

export function openStore(Database: typeof DatabaseSync, path: string, config: StoreConfig) {
  const db = new Database(path);
  try {
    db.exec(`PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS tokens(
        digest TEXT PRIMARY KEY CHECK(length(digest) = 64),
        client_id TEXT NOT NULL, sub TEXT NOT NULL, scope TEXT NOT NULL, exp INTEGER NOT NULL
      ) STRICT;`);
    const prune = db.prepare('DELETE FROM tokens WHERE exp <= ?');
    const count = db.prepare('SELECT count(*) AS n FROM tokens');
    const insert = db.prepare('INSERT INTO tokens(digest, client_id, sub, scope, exp) VALUES (?, ?, ?, ?, ?)');
    const remove = db.prepare('DELETE FROM tokens WHERE digest = ? AND client_id = ?');
    const find = db.prepare('SELECT client_id, sub, scope, exp FROM tokens WHERE digest = ? AND exp > ?');

    function write<T>(effect: () => T): T {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = effect();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    }

    return {
      issue(nowSec: number) {
        return write(() => {
          prune.run(nowSec);
          const n = count.get()?.n;
          if (typeof n !== 'number') throw new Error('Invalid token count');
          if (n >= 8) return;
          const token = randomBytes(32).toString('base64url');
          insert.run(tokenHash(token), config.clientId, config.sub, config.scope, nowSec + TTL);
          return {token};
        });
      },
      revoke(digest: string, clientId: string): void {
        write(() => { remove.run(digest, clientId); });
      },
      introspect(digest: string, nowSec: number): RecordData | undefined {
        const row = find.get(digest, nowSec);
        if (!row) return;
        const {client_id: clientId, sub, scope, exp} = row;
        if (typeof clientId !== 'string' || typeof sub !== 'string' ||
            typeof scope !== 'string' || typeof exp !== 'number' || !Number.isSafeInteger(exp)) {
          throw new Error('Invalid token record');
        }
        return {clientId, sub, scope, exp};
      },
      close(): void { db.close(); },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
