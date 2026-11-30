import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export function initKeys(directory: string): void {
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  mkdirSync(directory, {mode: 0o700});
  try {
    writeFileSync(join(directory, 'private.pem'), privateKey.export({format: 'pem', type: 'pkcs8'}), {flag: 'wx', mode: 0o600});
    writeFileSync(join(directory, 'public.pem'), publicKey.export({format: 'pem', type: 'spki'}), {flag: 'wx', mode: 0o600});
  } catch (error) {
    rmSync(directory, {recursive: true, force: true});
    throw error;
  }
}
