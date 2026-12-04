import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { LIMIT, exact, json, utf8 } from './contract.mts';
import { readJwks } from './jose.mts';

const names = {old: 'old.pem', new: 'new.pem'};
const kids: readonly ('old' | 'new')[] = ['old', 'new'];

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
  for (const kid of kids) {
    const {privateKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
    writePrivate(join(path, names[kid]), privateKey.export({type: 'pkcs8', format: 'pem'}));
  }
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

function loadKey(directory: string, kid: 'old' | 'new') {
  const text = utf8(readOwned(directory, names[kid]));
  if (!/^-----BEGIN PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PRIVATE KEY-----\n$/.test(text)) throw new Error('Invalid PEM');
  const privateKey: KeyObject = createPrivateKey(text);
  if (privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('Expected P-256 key');
  }
  const {kty, crv, x, y} = createPublicKey(privateKey).export({format: 'jwk'});
  const jwk = {kty, crv, x, y, kid, use: 'sig', alg: 'ES256'};
  readJwks({keys: [jwk]});
  return {privateKey, jwk};
}

export function loadKeys(directory: string) {
  const path = resolve(directory);
  const manifest = json(utf8(readOwned(path, 'manifest.json')));
  if (!exact(manifest, kids) || manifest.old !== names.old || manifest.new !== names.new) throw new Error('Invalid key manifest');
  const old = loadKey(path, 'old');
  const next = loadKey(path, 'new');
  if (old.jwk.x === next.jwk.x && old.jwk.y === next.jwk.y) throw new Error('Expected distinct keys');
  return {old, new: next};
}
