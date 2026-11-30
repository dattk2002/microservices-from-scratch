import { createPrivateKey, X509Certificate } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createSecureContext } from 'node:tls';
import { decodeJSON, exact, limit } from './contract.mts';

export interface PairPaths { readonly cert: string; readonly key: string }
export interface GenerationPaths { readonly server: PairPaths; readonly client: PairPaths }
export interface Leaf {
  readonly cert: string;
  readonly key: string;
  readonly pin: string;
}
interface Generation {
  readonly server: Leaf;
  readonly client: Leaf;
  readonly assertCurrent: () => void;
}
export interface Credentials {
  readonly ca: string;
  readonly old: Generation;
  readonly loadNext: () => Generation;
}

export function checkAncestors(path: string, uid: number): void {
  const parent = dirname(path);
  if (parent !== path) checkAncestors(parent, uid);
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (stat.uid !== 0 && stat.uid !== uid) ||
      ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)) throw new Error('Unsafe PKI ancestor');
}

function readOwned(path: string, uid: number): Buffer {
  const directory = dirname(path);
  checkAncestors(directory, uid);
  const dir = lstatSync(directory);
  if (dir.uid !== uid || (dir.mode & 0o077) !== 0) throw new Error('Unsafe PKI directory');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 ||
        (stat.mode & 0o777) !== 0o600 || stat.size > limit) throw new Error('Unsafe PKI file');
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      if (count === 0) break;
      size += count;
    }
    if (size > limit) throw new Error('PKI file too large');
    return buffer.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}

function pem(bytes: Buffer, label: 'CERTIFICATE' | 'PRIVATE KEY'): string {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  if (!new RegExp(`^-----BEGIN ${label}-----\\r?\\n[A-Za-z0-9+/=\\r\\n]+\\r?\\n-----END ${label}-----\\r?\\n?$`).test(text)) {
    throw new Error('Invalid PEM');
  }
  return text;
}

function localName(input: unknown): string {
  if (typeof input !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(input)) throw new Error('Invalid filename');
  return input;
}

function pair(input: unknown): PairPaths {
  if (!exact(input, ['cert', 'key'])) throw new Error('Invalid pair');
  return Object.freeze({ cert: localName(input.cert), key: localName(input.key) });
}

function generation(input: unknown): GenerationPaths {
  if (!exact(input, ['server', 'client'])) throw new Error('Invalid generation');
  return Object.freeze({ server: pair(input.server), client: pair(input.client) });
}

function validNow(cert: X509Certificate, now: number): boolean {
  return cert.validFromDate.getTime() <= now && now < cert.validToDate.getTime();
}

function invalidProfile(): never {
  throw new Error('Invalid certificate profile');
}

class DER {
  #offset = 0;

  readonly #bytes: Buffer;

  constructor(bytes: Buffer) { this.#bytes = bytes; }

  get tag(): number | undefined { return this.#bytes[this.#offset]; }

  get done(): boolean { return this.#offset === this.#bytes.length; }

  read(tag: number): Buffer {
    if (this.#bytes[this.#offset++] !== tag) invalidProfile();
    let size = this.#bytes[this.#offset++];
    if (size === undefined) invalidProfile();
    if (size >= 128) {
      const count = size & 127;
      if (count < 1 || count > 2 || this.#offset + count > this.#bytes.length) invalidProfile();
      size = this.#bytes.readUIntBE(this.#offset, count);
      this.#offset += count;
      if (size < (count === 1 ? 128 : 256)) invalidProfile();
    }
    const start = this.#offset;
    this.#offset += size;
    if (this.#offset > this.#bytes.length) invalidProfile();
    return this.#bytes.subarray(start, this.#offset);
  }
}

function requireTime(validity: DER): void {
  const tag = validity.tag;
  if (tag !== 0x17 && tag !== 0x18) invalidProfile();
  const text = validity.read(tag).toString('latin1');
  const utc = tag === 0x17;
  if (text.length !== (utc ? 13 : 15) || !/^[0-9]+Z$/.test(text)) invalidProfile();

  const shortYear = Number(text.slice(0, 2));
  const year = utc ? shortYear + (shortYear < 50 ? 2000 : 1900) : Number(text.slice(0, 4));
  if (!utc && year < 2050) invalidProfile();
  const digits = text.slice(utc ? 2 : 4, -1);
  const month = digits.slice(0, 2);
  const day = digits.slice(2, 4);
  const hour = digits.slice(4, 6);
  const minute = digits.slice(6, 8);
  const second = digits.slice(8, 10);
  const date = new Date(Date.UTC(year, Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)));
  if (date.toISOString() !== `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`) invalidProfile();
}

// Fixed two-level teaching profile. Match complete extension entries, including
// criticality and values. Removing each match also rejects duplicate extensions.
function requireProfile(cert: X509Certificate, role: 'ca' | 'server' | 'client'): void {
  const raw = cert.raw;
  const key = cert.publicKey;
  if (raw.length > limit || key.asymmetricKeyType !== 'ec' ||
      key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') invalidProfile();

  const document = new DER(raw);
  const certificate = new DER(document.read(0x30));
  const tbs = new DER(certificate.read(0x30));
  const algorithm = '06082a8648ce3d040302'; // ecdsa-with-SHA256, without parameters
  if (certificate.read(0x30).toString('hex') !== algorithm) invalidProfile();
  certificate.read(0x03); // signature verified separately by X509Certificate
  if (!certificate.done || !document.done || tbs.read(0xa0).toString('hex') !== '020102') invalidProfile();

  tbs.read(0x02); // serial
  if (tbs.read(0x30).toString('hex') !== algorithm) invalidProfile();
  tbs.read(0x30); // issuer
  const validity = new DER(tbs.read(0x30));
  requireTime(validity); // notBefore
  requireTime(validity); // notAfter
  if (!validity.done) invalidProfile();
  tbs.read(0x30); // subject
  tbs.read(0x30); // public key

  const wrapper = new DER(tbs.read(0xa3));
  const extensions = new DER(wrapper.read(0x30));
  if (!wrapper.done || !tbs.done) invalidProfile();

  const expected = new Set(role === 'ca' ? [
    '0603551d130101ff040530030101ff', // basicConstraints: CA
    '0603551d0f0101ff040403020204',   // keyUsage: keyCertSign
  ] : [
    '0603551d130101ff04023000',       // basicConstraints: end entity
    '0603551d0f0101ff040403020780',   // keyUsage: digitalSignature
    role === 'server'
      ? '0603551d1104123010820e70726f76696465722e6c6f63616c' // SAN: provider.local
      : '0603551d110411300f820d676174657761792e6c6f63616c',  // SAN: gateway.local
    '0603551d25040c300a06082b0601050507030' + (role === 'server' ? '1' : '2'),
  ]);
  while (!extensions.done) {
    if (!expected.delete(extensions.read(0x30).toString('hex'))) invalidProfile();
  }
  if (expected.size !== 0) invalidProfile();
}

export function validateLeaf(leaf: X509Certificate, authority: X509Certificate, role: 'server' | 'client', now: number): void {
  requireProfile(leaf, role);
  const host = role === 'server' ? 'provider.local' : 'gateway.local';
  const eku = role === 'server' ? '1.3.6.1.5.5.7.3.1' : '1.3.6.1.5.5.7.3.2';
  if (leaf.ca || !validNow(leaf, now) || !leaf.checkIssued(authority) || !leaf.verify(authority.publicKey) ||
      leaf.checkHost(host, { subject: 'never', wildcards: false }) !== host ||
      leaf.keyUsage?.length !== 1 || leaf.keyUsage[0] !== eku || !leaf.fingerprint256) {
    throw new Error('Invalid leaf');
  }
}

export function credentials(manifest: string, wallClock = Date.now): Credentials {
  const path = resolve(manifest);
  const uid = process.getuid?.();
  if (uid === undefined || basename(path) !== 'manifest.json') throw new Error('Expected local manifest.json');
  const read = (name: string) => readOwned(join(dirname(path), name), uid);
  const config = decodeJSON(read('manifest.json'));
  if (!exact(config, ['ca', 'old', 'new'])) throw new Error('Invalid manifest');
  const old = generation(config.old);
  const next = generation(config.new);
  const ca = pem(read(localName(config.ca)), 'CERTIFICATE');
  const authority = new X509Certificate(ca);
  requireProfile(authority, 'ca');
  if (!authority.ca || !authority.checkIssued(authority) || !authority.verify(authority.publicKey)) {
    throw new Error('Invalid authority');
  }

  function load(paths: GenerationPaths) {
    const now = wallClock();
    if (!validNow(authority, now)) throw new Error('Invalid authority validity');
    function loadLeaf(files: PairPaths, role: 'server' | 'client') {
      const cert = pem(read(files.cert), 'CERTIFICATE');
      const key = pem(read(files.key), 'PRIVATE KEY');
      const leaf = new X509Certificate(cert);
      validateLeaf(leaf, authority, role, now);
      if (!leaf.checkPrivateKey(createPrivateKey(key))) throw new Error('Invalid leaf key');
      createSecureContext({ ca, cert, key, minVersion: 'TLSv1.3' });
      return { identity: Object.freeze({ cert, key, pin: leaf.fingerprint256 }), leaf };
    }
    const server = loadLeaf(paths.server, 'server');
    const client = loadLeaf(paths.client, 'client');
    function assertCurrent() {
      const current = wallClock();
      if (![authority, server.leaf, client.leaf].every(cert => validNow(cert, current))) {
        throw new Error('Invalid generation validity');
      }
    }
    assertCurrent();
    return Object.freeze({ server: server.identity, client: client.identity, assertCurrent });
  }

  return Object.freeze({ ca, old: load(old), loadNext: () => load(next) });
}
