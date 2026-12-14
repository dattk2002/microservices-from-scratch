import { sign, verify, type KeyObject } from 'node:crypto';
import { AUDIENCE, ISSUER, SUBJECT, canonical, exact, json, utf8, validClock } from './contract.mts';
export interface AccessClaims {
  iss: string; aud: string; sub: string; scope: string; iat: number; exp: number; jti: string;
}

export function signAccess(claims: AccessClaims, key: KeyObject): string {
  const input = [JSON.stringify({alg: 'ES256', typ: 'at+jwt', kid: 'issuer'}), JSON.stringify(claims)]
    .map(text => Buffer.from(text).toString('base64url')).join('.');
  const signature = sign('sha256', Buffer.from(input), {key, dsaEncoding: 'ieee-p1363'});
  return input + '.' + signature.toString('base64url');
}

interface ParsedAccess {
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
        header.typ !== 'at+jwt' || header.kid !== 'issuer') return;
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
    return {input: a + '.' + b, signature, claims: {iss, aud, sub, scope, iat, exp, jti}};
  } catch {
    return;
  }
}

export function verifyParsed(token: ParsedAccess, key: KeyObject): AccessClaims | undefined {
  if (verify('sha256', Buffer.from(token.input), {key, dsaEncoding: 'ieee-p1363'}, token.signature)) return token.claims;
}
