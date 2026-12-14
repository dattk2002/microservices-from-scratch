import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { LIMIT, exact, json, utf8 } from './contract.mts';

const names = {private: 'issuer-private.pem', public: 'issuer-public.pem'};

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
  const {privateKey, publicKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  writePrivate(join(path, names.private), privateKey.export({type: 'pkcs8', format: 'pem'}));
  writePrivate(join(path, names.public), publicKey.export({type: 'spki', format: 'pem'}));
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

function keyDirectory(directory: string): string {
  const path = resolve(directory);
  const manifest = json(utf8(readOwned(path, 'manifest.json')));
  if (!exact(manifest, ['private', 'public']) ||
      manifest.private !== names.private || manifest.public !== names.public) throw new Error('Invalid key manifest');
  return path;
}

function validate(key: KeyObject): KeyObject {
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('Expected P-256 key');
  }
  return key;
}

export function loadPublic(directory: string): KeyObject {
  const text = utf8(readOwned(keyDirectory(directory), names.public));
  if (!/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----\n$/.test(text)) throw new Error('Invalid PEM');
  return validate(createPublicKey(text));
}

export function loadIssuer(directory: string) {
  const text = utf8(readOwned(keyDirectory(directory), names.private));
  if (!/^-----BEGIN PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PRIVATE KEY-----\n$/.test(text)) throw new Error('Invalid PEM');
  const key = validate(createPrivateKey(text));
  const publicDer = createPublicKey(key).export({type: 'spki', format: 'der'});
  if (!publicDer.equals(loadPublic(directory).export({type: 'spki', format: 'der'}))) throw new Error('Key mismatch');
  return {key, fingerprint: createHash('sha256').update(publicDer).digest('hex')};
}
