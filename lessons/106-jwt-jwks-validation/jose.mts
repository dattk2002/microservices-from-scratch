import { createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { AUDIENCE, ISSUER, SCOPE, SUBJECT, canonical, exact, json, utf8, validClock } from './contract.mts';
export interface AccessClaims {
  iss: string; aud: string; sub: string; scope: string; iat: number; exp: number; jti: string;
}

export function signAccess(claims: AccessClaims, key: KeyObject, kid: string): string {
  const input = [JSON.stringify({alg: 'ES256', typ: 'at+jwt', kid}), JSON.stringify(claims)]
    .map(text => Buffer.from(text).toString('base64url')).join('.');
  const signature = sign('sha256', Buffer.from(input), {key, dsaEncoding: 'ieee-p1363'});
  return input + '.' + signature.toString('base64url');
}

export function readJwks(jwks: unknown): Map<string, KeyObject> {
  if (!exact(jwks, ['keys']) || !Array.isArray(jwks.keys) || jwks.keys.length < 1 || jwks.keys.length > 2) {
    throw new Error('Invalid key set');
  }
  const keys = new Map<string, KeyObject>();
  const entries: readonly unknown[] = jwks.keys;
  if (Reflect.ownKeys(entries).length !== entries.length + 1) throw new Error('Invalid key set');
  for (let index = 0; index < entries.length; index++) {
    if (!Object.hasOwn(entries, index)) throw new Error('Invalid key set');
    const value = entries[index];
    if (!exact(value, ['kty', 'crv', 'x', 'y', 'kid', 'use', 'alg']) ||
        value.kty !== 'EC' || value.crv !== 'P-256' || value.alg !== 'ES256' || value.use !== 'sig' ||
        (value.kid !== 'old' && value.kid !== 'new') || keys.has(value.kid) ||
        typeof value.x !== 'string' || typeof value.y !== 'string' ||
        !canonical(value.x, 32) || !canonical(value.y, 32)) throw new Error('Invalid public key');
    const key = createPublicKey({format: 'jwk', key: {kty: 'EC', crv: 'P-256', x: value.x, y: value.y}});
    keys.set(value.kid, key);
  }
  return keys;
}

interface ParsedAccess {
  kid: string;
  input: string;
  signature: Buffer;
  claims: AccessClaims;
}

export function liveClaimsAt(claims: Pick<AccessClaims, 'iat' | 'exp'>, nowSec: number): boolean {
  return validClock(nowSec) && claims.iat <= nowSec && nowSec < claims.exp;
}

export function parseAccess(token: string, nowSec: number): ParsedAccess | undefined {
  if (!validClock(nowSec) || Buffer.byteLength(token) > 4096) return;
  const [a, b, c, ...extra] = token.split('.');
  if (!a || !b || !c || extra.length) return;
  const headerBytes = canonical(a);
  const claimBytes = canonical(b);
  const signature = canonical(c, 64);
  if (!headerBytes || headerBytes.length > 512 || !claimBytes || claimBytes.length > 2048 || !signature) return;
  try {
    const header = json(utf8(headerBytes));
    if (!exact(header, ['alg', 'typ', 'kid']) || header.alg !== 'ES256' ||
        header.typ !== 'at+jwt' || (header.kid !== 'old' && header.kid !== 'new')) return;
    const claims = json(utf8(claimBytes));
    if (!exact(claims, ['iss', 'aud', 'sub', 'scope', 'iat', 'exp', 'jti'])) return;
    const {iss, aud, sub, scope, iat, exp, jti} = claims;
    if (typeof scope !== 'string') return;
    const scopes = scope.split(' ');
    if (scopes.some(item => !item || /[^\x21\x23-\x5b\x5d-\x7e]/.test(item)) ||
        new Set(scopes).size !== scopes.length) return;
    if (iss !== ISSUER || aud !== AUDIENCE || sub !== SUBJECT || typeof jti !== 'string' || !canonical(jti, 16) ||
        typeof iat !== 'number' || typeof exp !== 'number' || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) ||
        iat < 0 || iat >= exp || exp - iat > 30 || !liveClaimsAt({iat, exp}, nowSec)) return;
    return {kid: header.kid, input: a + '.' + b, signature, claims: {iss, aud, sub, scope, iat, exp, jti}};
  } catch {
    return;
  }
}

export function verifyParsed(token: ParsedAccess, keys: ReadonlyMap<string, KeyObject>): AccessClaims | undefined {
  const key = keys.get(token.kid);
  if (key && verify('sha256', Buffer.from(token.input), {key, dsaEncoding: 'ieee-p1363'}, token.signature)) return token.claims;
}

export function verifySigned(token: string, keys: ReadonlyMap<string, KeyObject>, nowSec: number): AccessClaims | undefined {
  const parsed = parseAccess(token, nowSec);
  if (parsed) return verifyParsed(parsed, keys);
}

export function verifyAccess(token: string, jwks: unknown, nowSec: number): AccessClaims | undefined {
  try {
    const claims = verifySigned(token, readJwks(jwks), nowSec);
    return claims?.scope === SCOPE ? claims : undefined;
  } catch {
    return;
  }
}
