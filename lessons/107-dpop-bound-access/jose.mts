import { createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { AUDIENCE, ISSUER, SUBJECT, canonical, exact, json, utf8, validClock } from './contract.mts';

export interface PublicJwk { kty: 'EC'; crv: 'P-256'; x: string; y: string }

export function publicJwk(value: unknown): PublicJwk | undefined {
  if (!exact(value, ['kty', 'crv', 'x', 'y'])) return;
  const {kty, crv, x, y} = value;
  if (kty !== 'EC' || crv !== 'P-256' || typeof x !== 'string' || typeof y !== 'string' ||
      !canonical(x, 32) || !canonical(y, 32)) return;
  const jwk: PublicJwk = {kty, crv, x, y};
  try {
    jwkKey(jwk);
    return jwk;
  } catch {
    return;
  }
}

export function jwkKey(jwk: PublicJwk): KeyObject {
  return createPublicKey({format: 'jwk', key: {...jwk}});
}

export function signCompact(header: object, claims: object, key: KeyObject): string {
  const input = [header, claims].map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
  const signature = sign('sha256', Buffer.from(input), {key, dsaEncoding: 'ieee-p1363'});
  return input + '.' + signature.toString('base64url');
}

export function compact(raw: string) {
  if (Buffer.byteLength(raw) > 4096) return;
  const [a, b, c, ...extra] = raw.split('.');
  if (!a || !b || !c || extra.length) return;
  const header = canonical(a);
  const payload = canonical(b);
  const signature = canonical(c, 64);
  if (!header || header.length > 512 || !payload || payload.length > 2048 || !signature) return;
  try {
    return {header: json(utf8(header)), payload, input: Buffer.from(a + '.' + b), signature};
  } catch {
    return;
  }
}

export function signed(token: NonNullable<ReturnType<typeof compact>>, key: KeyObject): boolean {
  return verify('sha256', token.input, {key, dsaEncoding: 'ieee-p1363'}, token.signature);
}

export const accessHeader = {alg: 'ES256', typ: 'at+jwt', kid: 'issuer'};

export function verifyAccess(raw: string, key: KeyObject, now: number) {
  const token = compact(raw);
  if (!token || !validClock(now)) return;
  const {header} = token;
  if (!exact(header, ['alg', 'typ', 'kid']) || header.alg !== 'ES256' ||
      header.typ !== 'at+jwt' || header.kid !== 'issuer') return;
  try {
    if (!signed(token, key)) return;
    const claims = json(utf8(token.payload));
    if (!exact(claims, ['iss', 'aud', 'sub', 'scope', 'iat', 'exp', 'jti', 'cnf'])) return;
    const {iss, aud, sub, scope, iat, exp, jti, cnf} = claims;
    if (iss !== ISSUER || aud !== AUDIENCE || sub !== SUBJECT || !canonical(jti, 16) ||
        typeof iat !== 'number' || typeof exp !== 'number' || !validClock(iat) || !validClock(exp) ||
        iat >= exp || exp - iat > 30 || iat > now || now >= exp ||
        !exact(cnf, ['jkt']) || typeof cnf.jkt !== 'string' || !canonical(cnf.jkt, 32) ||
        typeof scope !== 'string') return;
    const scopes = scope.split(' ');
    if (scopes.some(item => !item || /[^\x21\x23-\x5b\x5d-\x7e]/.test(item)) ||
        new Set(scopes).size !== scopes.length) return;
    return {scope, iat, exp, jkt: cnf.jkt};
  } catch {
    return;
  }
}
