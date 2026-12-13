import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { LIMIT, exact, json, utf8 } from './contract.mts';
import { jwkKey, publicJwk } from './jose.mts';

const names = {
  issuer: 'issuer.pem', trust: 'issuer.json', proof: 'proof.pem', secret: 'client.secret',
};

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
  const issuer = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  const proof = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  writePrivate(join(path, names.issuer), issuer.privateKey.export({type: 'pkcs8', format: 'pem'}));
  writePrivate(join(path, names.trust), JSON.stringify(issuer.publicKey.export({format: 'jwk'})));
  writePrivate(join(path, names.proof), proof.privateKey.export({type: 'pkcs8', format: 'pem'}));
  writePrivate(join(path, names.secret), randomBytes(32));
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

function directory(raw: string): string {
  const path = resolve(raw);
  const manifest = json(utf8(readOwned(path, 'manifest.json')));
  if (!exact(manifest, Object.keys(names)) || Object.entries(names).some(([key, file]) => manifest[key] !== file)) {
    throw new Error('Invalid key manifest');
  }
  return path;
}

function privateKey(path: string, name: string): KeyObject {
  const pem = utf8(readOwned(path, name));
  if (!/^-----BEGIN PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PRIVATE KEY-----\n$/.test(pem)) {
    throw new Error('Invalid PEM');
  }
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('Expected P-256');
  }
  return key;
}

function secret(path: string): Buffer {
  const bytes = readOwned(path, names.secret);
  if (bytes.length !== 32) throw new Error('Invalid secret');
  return bytes;
}

function trust(path: string): KeyObject {
  const jwk = publicJwk(json(utf8(readOwned(path, names.trust))));
  if (!jwk) throw new Error('Invalid issuer public key');
  return jwkKey(jwk);
}

export const basic = (bytes: Buffer) => 'Basic ' + Buffer.from('demo-client:' + bytes.toString('base64url')).toString('base64');

export function loadAuth(raw: string) {
  const path = directory(raw);
  return {issuer: privateKey(path, names.issuer), secret: secret(path)};
}

export function loadTrust(raw: string) {
  return trust(directory(raw));
}

export function loadClient(raw: string) {
  const path = directory(raw);
  const proof = privateKey(path, names.proof);
  const jwk = publicJwk(createPublicKey(proof).export({format: 'jwk'}));
  if (!jwk) throw new Error('Invalid proof key');
  return {proof, jwk, secret: secret(path), issuer: trust(path)};
}

export function keyDirectory(): string {
  if (!process.env.KEY_DIR) throw new Error('Expected KEY_DIR');
  return process.env.KEY_DIR;
}
