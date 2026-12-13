import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { ACTOR, ACTOR_SCOPE, FRONT, ISSUER, LIMIT, SUBJECT, SUBJECT_SCOPE, bearer, exact, json, nowSeconds, utf8 } from './contract.mts';
import { isP256, signToken, verifyToken } from './jose.mts';

const names = {private: 'sts.pem', public: 'sts-public.pem', subject: 'subject.jwt', actor: 'actor.jwt'};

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
  const iat = nowSeconds();
  const fixture = (aud: string, sub: string, scope: string) => ({
    iss: ISSUER, aud, sub, scope, iat, exp: iat + 300, jti: randomBytes(16).toString('base64url'),
  });
  writePrivate(join(path, names.private), privateKey.export({type: 'pkcs8', format: 'pem'}));
  writePrivate(join(path, names.public), publicKey.export({type: 'spki', format: 'pem'}));
  writePrivate(join(path, names.subject), signToken('subject+jwt', {
    ...fixture(FRONT, SUBJECT, SUBJECT_SCOPE), can_act: {sub: ACTOR},
  }, privateKey));
  writePrivate(join(path, names.actor), signToken('actor+jwt', fixture(ISSUER, ACTOR, ACTOR_SCOPE), privateKey));
  writePrivate(join(path, 'manifest.json'), JSON.stringify(names));
}

function readOwned(directory: string, name: string): Buffer {
  const uid = owner();
  checkAncestors(directory, uid);
  const dir = lstatSync(directory);
  if (dir.uid !== uid || (dir.mode & 0o7777) !== 0o700) throw new Error('Unsafe key directory');
  const fd = openSync(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 ||
        (stat.mode & 0o7777) !== 0o600 || stat.size < 1 || stat.size > LIMIT) throw new Error('Unsafe key file');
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

function keyDirectory(directory: string | undefined): string {
  if (!directory) throw new Error('Expected KEY_DIR');
  const path = resolve(directory);
  const manifest = json(utf8(readOwned(path, 'manifest.json')));
  if (!exact(manifest, Object.keys(names)) || Object.entries(names).some(([name, file]) => manifest[name] !== file)) {
    throw new Error('Invalid manifest');
  }
  return path;
}

export function loadKey(directory: string | undefined, use: 'public' | 'private'): KeyObject {
  const text = utf8(readOwned(keyDirectory(directory), names[use]));
  const pattern = use === 'private'
    ? /^-----BEGIN PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PRIVATE KEY-----\n(?![\s\S])/
    : /^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----\n(?![\s\S])/;
  if (!pattern.test(text)) throw new Error('Invalid PEM');
  const key = use === 'private' ? createPrivateKey(text) : createPublicKey(text);
  if (!isP256(key)) {
    throw new Error('Expected P-256');
  }
  return key;
}

function tokenFile(directory: string, name: string): string {
  const token = utf8(readOwned(directory, name));
  if (bearer('Bearer ' + token) !== token) throw new Error('Invalid token file');
  return token;
}

export function loadActor(directory: string | undefined, key: KeyObject): string {
  const token = tokenFile(keyDirectory(directory), names.actor);
  if (!verifyToken(token, 'actor+jwt', key, nowSeconds())) throw new Error('Invalid actor fixture');
  return token;
}
export const loadSubject = (file: string) => tokenFile(dirname(resolve(file)), basename(file));
