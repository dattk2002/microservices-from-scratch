import { generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from 'node:crypto';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { checkAncestors } from './certificate.mts';
import { dirname, join, resolve } from 'node:path';

function der(tag: number, ...parts: Buffer[]): Buffer {
  const contents = Buffer.concat(parts);
  // These small certificates use at most two octets for the long-form length.
  const size = contents.length;
  if (size > 65535) throw new Error('DER object too large');
  const length = size < 128 ? [size] : size < 256 ? [0x81, size] : [0x82, size >> 8, size & 255];
  return Buffer.concat([Buffer.from([tag, ...length]), contents]);
}

function seq(...parts: Buffer[]): Buffer {
  return der(0x30, ...parts);
}

// Only the OIDs used below are supported. Each supplied byte is a complete arc
// after the combined first two arcs, except where explicitly base-128 encoded.
function oid(...bytes: number[]): Buffer {
  return der(0x06, Buffer.from(bytes));
}

function name(commonName: string): Buffer {
  return seq(der(0x31, seq(oid(85, 4, 3), der(0x0c, Buffer.from(commonName)))));
}

function time(timestamp: number): Buffer {
  const iso = new Date(timestamp).toISOString();
  const digits = iso.slice(0, 19).replace(/\D/g, '');
  // RFC 5280 uses UTCTime for years 1950 through 2049.
  const utc = iso >= '1950' && iso < '2050';
  return der(utc ? 0x17 : 0x18, Buffer.from(`${utc ? digits.slice(2) : digits}Z`));
}

function extension(id: Buffer, critical: boolean, value: Buffer): Buffer {
  return seq(id, ...(critical ? [der(0x01, Buffer.from([255]))] : []), der(0x04, value));
}

function pemCertificate(raw: Buffer): string {
  const lines = raw.toString('base64').match(/.{1,64}/g);
  if (!lines) throw new Error('Empty certificate');
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

type Role = 'ca' | 'server' | 'client';
type Issuer = { name: string; key: KeyObject; certificate: X509Certificate };

// Educational certificate generator with a fixed profile and short validity.
export function issue(subject: string, role: Role, now: number, issuer?: Issuer, extraExtensions: readonly Buffer[] = [],
  encodeEnd = time) {
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const algorithm = seq(oid(42, 134, 72, 206, 61, 4, 3, 2)); // ecdsa-with-SHA256
  const ca = role === 'ca';
  const extensions = [
    extension(oid(85, 29, 19), true, ca ? seq(der(0x01, Buffer.from([255]))) : seq()),
    extension(oid(85, 29, 15), true, der(0x03, Buffer.from(ca ? [2, 0x04] : [7, 0x80]))),
  ];
  const purpose = role === 'client' ? 2 : 1;
  if (!ca) {
    extensions.push(extension(oid(85, 29, 17), false, seq(der(0x82, Buffer.from(subject)))));
    extensions.push(extension(oid(85, 29, 37), false, seq(oid(43, 6, 1, 5, 5, 7, 3, purpose))));
  }
  const serial = randomBytes(16);
  serial.writeUInt8((serial.readUInt8(0) & 0x3f) | 0x40, 0);
  const start = now - 60_000;
  const end = now + 86_400_000;
  const tbs = seq(der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, serial), algorithm,
    name(issuer?.name ?? subject), seq(time(start), encodeEnd(end)), name(subject),
    keys.publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, seq(...extensions, ...extraExtensions)));
  const signature = sign('sha256', tbs, issuer?.key ?? keys.privateKey);
  const cert = pemCertificate(seq(tbs, algorithm, der(0x03, Buffer.from([0]), signature)));
  const certificate = new X509Certificate(cert);
  if (!certificate.verify(issuer?.certificate.publicKey ?? keys.publicKey) ||
      !certificate.checkPrivateKey(keys.privateKey) || certificate.ca !== ca ||
      certificate.validToDate.getTime() <= now ||
      certificate.validFromDate.getTime() >= now ||
      (!ca && (certificate.checkHost(subject, { subject: 'never' }) !== subject ||
        certificate.keyUsage?.join(',') !== `1.3.6.1.5.5.7.3.${purpose}`))) {
    throw new Error('Generated certificate failed verification');
  }
  return {
    name: subject, certificate, key: keys.privateKey,
    pair: { cert, key: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() },
  };
}

export function writePKI(directory: string, authority = issue('Rotation experiment CA', 'ca', Date.now())): string {
  const path = resolve(directory);
  const uid = process.getuid?.();
  if (uid === undefined || dirname(path) === path) throw new Error('Unsafe PKI directory');
  checkAncestors(dirname(path), uid);
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw new Error('Unsafe PKI directory');
  }

  const now = Date.now();
  const files = new Map([['ca.pem', authority.pair.cert]]);
  function leaf(generation: string, role: 'server' | 'client') {
    const pair = issue(role === 'server' ? 'provider.local' : 'gateway.local', role, now, authority).pair;
    const cert = `${role}-${generation}.pem`;
    const key = `${role}-${generation}.key`;
    files.set(cert, pair.cert);
    files.set(key, pair.key);
    return { cert, key };
  }
  function generation(name: string) {
    return { server: leaf(name, 'server'), client: leaf(name, 'client') };
  }
  const manifest = { ca: 'ca.pem', old: generation('old'), new: generation('new') };
  files.set('manifest.json', JSON.stringify(manifest) + '\n');
  for (const name of files.keys()) {
    if (lstatSync(join(path, name), { throwIfNoEntry: false })) throw new Error('PKI file already exists');
  }
  for (const [name, contents] of files) {
    writeFileSync(join(path, name), contents, { flag: 'wx', mode: 0o600 });
  }
  return join(path, 'manifest.json');
}

if (import.meta.main) {
  try {
    const directory = process.argv[2];
    if (process.argv.length !== 3 || !directory) throw new Error('Expected PKI directory');
    console.log(JSON.stringify({ manifest: writePKI(directory) }));
  } catch {
    console.error('PKI setup failed. Use a private directory with unused fixture filenames.');
    process.exitCode = 1;
  }
}
