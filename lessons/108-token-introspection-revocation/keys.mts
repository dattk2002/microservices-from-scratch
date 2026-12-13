import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { CLIENT, LIMIT, RESOURCE, canonical, exact, json, utf8 } from './contract.mts';

const names = {[CLIENT]: 'client.secret', [RESOURCE]: 'resource.secret'};
const roles = [CLIENT, RESOURCE] as const;
export type Role = typeof roles[number];

function owner(): number {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('Unix file ownership required');
  return uid;
}

function checkAncestors(path: string, uid: number): void {
  const parent = dirname(path);
  if (parent !== path) checkAncestors(parent, uid);
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0) ||
      ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)) throw new Error('Unsafe ancestor');
}

function writePrivate(path: string, contents: string | Buffer): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, contents);
  } finally {
    closeSync(fd);
  }
}

export function initKeys(directory: string): void {
  const path = resolve(directory);
  checkAncestors(dirname(path), owner());
  mkdirSync(path, {mode: 0o700});
  chmodSync(path, 0o700);
  for (const role of roles) writePrivate(join(path, names[role]), randomBytes(32).toString('base64url'));
  writePrivate(join(path, 'manifest.json'), JSON.stringify(names));
}

function readOwned(directory: string, name: string): Buffer {
  const uid = owner();
  checkAncestors(directory, uid);
  const dir = lstatSync(directory);
  if (dir.uid !== uid || (dir.mode & 0o777) !== 0o700) throw new Error('Unsafe key directory');
  const fd = openSync(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 ||
        (stat.mode & 0o777) !== 0o600 || stat.size < 1 || stat.size > LIMIT) throw new Error('Unsafe key file');
    const bytes = Buffer.alloc(LIMIT + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (count === 0) break;
      size += count;
    }
    if (size !== stat.size) throw new Error('Key file changed');
    return bytes.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}

export function loadCredential(directory: string | undefined, role: Role): Buffer {
  if (!directory) throw new Error('Missing credential directory');
  const path = resolve(directory);
  const manifest = json(utf8(readOwned(path, 'manifest.json')));
  if (!exact(manifest, roles) || roles.some(name => manifest[name] !== names[name])) {
    throw new Error('Invalid secret manifest');
  }
  const secret = utf8(readOwned(path, names[role]));
  if (!canonical(secret, 32)) throw new Error('Invalid secret');
  return Buffer.from(role + ':' + secret, 'ascii');
}

export function basicMatches(header: string | undefined, credential: Buffer): boolean {
  const encoded = /^Basic +([A-Za-z0-9+/]+={0,2})(?![\s\S])/i.exec(header ?? '')?.[1];
  if (!encoded) return false;
  const supplied = Buffer.from(encoded, 'base64');
  return supplied.length === credential.length && supplied.toString('base64') === encoded &&
    timingSafeEqual(supplied, credential);
}

export function databasePath(raw: string | undefined): string {
  if (!raw || raw === ':memory:' || /^file:/i.test(raw)) throw new Error('Expected a local database path');
  const path = resolve(raw);
  const uid = owner();
  checkAncestors(dirname(path), uid);
  try { writePrivate(path, ''); } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) {
    throw new Error('Unsafe database file');
  }
  return path;
}
