import { constants, closeSync, fchmodSync, fstatSync, lstatSync, openSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { CLIENT, ISSUER } from './contract.mts';
import { decide, poll, type Decision, type Grant } from './grant.mts';

export interface Codes {deviceCode: string; userCode: string}

export function prepareDatabase(raw: string | undefined): string {
  if (!raw || raw === ':memory:' || /^file:/i.test(raw)) throw new Error('Expected a local DB file');
  const path = resolve(raw);
  const uid = process.getuid?.();
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || (stat.mode & 0o777) !== 0o600) {
      throw new Error('Unsafe DB file');
    }
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (opened.ino !== stat.ino || opened.dev !== stat.dev) throw new Error('DB file changed');
    } finally { closeSync(fd); }
    return path;
  }
  try { fchmodSync(fd, 0o600); } finally { closeSync(fd); }
  return path;
}

export function openStore(db: DatabaseSync, fingerprint: string, wall = Date.now) {
  function transaction<T>(action: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  db.exec('PRAGMA busy_timeout = 100; PRAGMA synchronous = FULL');
  transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS identity (
        id INTEGER PRIMARY KEY CHECK(id = 1), fingerprint TEXT NOT NULL, client TEXT NOT NULL, issuer TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS grants (
        device TEXT PRIMARY KEY, user TEXT UNIQUE NOT NULL, created INTEGER NOT NULL,
        expires INTEGER NOT NULL, next_poll INTEGER NOT NULL, poll_interval INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending', 'approved', 'denied', 'consumed'))
      ) STRICT;
    `);
    db.prepare('INSERT INTO identity VALUES (1, ?, ?, ?) ON CONFLICT(id) DO NOTHING').run(fingerprint, CLIENT, ISSUER);
    const saved = db.prepare('SELECT fingerprint, client, issuer FROM identity WHERE id = 1').get();
    if (saved?.fingerprint !== fingerprint || saved.client !== CLIENT || saved.issuer !== ISSUER) {
      throw new Error('Database identity mismatch');
    }
  });

  const findUser = db.prepare('SELECT * FROM grants WHERE user = ?');
  const findDevice = db.prepare('SELECT * FROM grants WHERE device = ?');
  function row(value: ReturnType<typeof findUser.get>): (Grant & {device: string}) | undefined {
    if (!value) return;
    const {state, device, expires, next_poll, poll_interval} = value;
    if ((state !== 'pending' && state !== 'approved' && state !== 'denied' && state !== 'consumed') ||
        typeof device !== 'string' || typeof expires !== 'number' ||
        typeof next_poll !== 'number' || typeof poll_interval !== 'number') throw new Error('Invalid grant row');
    return {state, device, expiresAt: expires, nextPoll: next_poll, interval: poll_interval};
  }
  const counts = db.prepare(`SELECT count(*) AS total,
    count(CASE WHEN expires > ? AND state IN ('pending', 'approved') THEN 1 END) AS live FROM grants`);
  const insert = db.prepare(`INSERT INTO grants VALUES (?, ?, ?, ?, ?, 1000, 'pending') ON CONFLICT DO NOTHING`);
  const stateUpdate = db.prepare('UPDATE grants SET state = ? WHERE device = ? AND state = ?');
  const scheduleUpdate = db.prepare(`UPDATE grants SET next_poll = ?, poll_interval = ?
    WHERE device = ? AND state = ? AND next_poll = ? AND poll_interval = ?`);

  return {
    issue(makeCodes: () => Codes) {
      return transaction(() => {
        const now = wall();
        const count = counts.get(now);
        if (!count || typeof count.total !== 'number' || typeof count.live !== 'number') throw new Error('Invalid counts');
        if (count.total >= 16 || count.live >= 8) return 'temporarily_unavailable';
        for (let attempt = 0; attempt < 8; attempt++) {
          const {deviceCode, userCode} = makeCodes();
          if (insert.run(deviceCode, userCode, now, now + 30000, now + 1000).changes === 1) return 'issued';
        }
        throw new Error('Code allocation failed');
      });
    },
    decision(code: string, choice: Decision) {
      return transaction(() => {
        const grant = row(findUser.get(code));
        const result = decide(grant, choice, wall());
        if (result === 'recorded' && grant?.state === 'pending' &&
            stateUpdate.run(choice === 'approve' ? 'approved' : 'denied', grant.device, 'pending').changes !== 1) {
          throw new Error('Decision changed');
        }
        return result;
      });
    },
    redeem(code: string, mint: () => {token: string; iat: number; exp: number}) {
      return transaction(() => {
        const grant = row(findDevice.get(code));
        let result = poll(grant, wall());
        if (grant && result.outcome === 'mint') {
          const {token, iat, exp} = mint();
          const finalWall = wall();
          result = poll(grant, finalWall);
          if (result.outcome === 'mint') {
            const nowSeconds = Math.floor(finalWall / 1000);
            if (nowSeconds < iat || nowSeconds >= exp) throw new Error('Minted token is outside its validity window');
            if (stateUpdate.run('consumed', code, 'approved').changes !== 1) throw new Error('Grant changed');
            return {outcome: 'mint', token} as const;
          }
        }
        if (grant && 'nextPoll' in result) {
          if (scheduleUpdate.run(result.nextPoll, result.interval, code, grant.state, grant.nextPoll, grant.interval).changes !== 1) {
            throw new Error('Poll schedule changed');
          }
        }
        return {outcome: result.outcome};
      });
    },
  };
}
