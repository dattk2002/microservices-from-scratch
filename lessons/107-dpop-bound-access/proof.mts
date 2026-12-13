import { createHash, randomBytes, type KeyObject } from 'node:crypto';
import { canonical, exact, json, utf8, validClock } from './contract.mts';
import { compact, jwkKey, publicJwk, signCompact, signed, type PublicJwk } from './jose.mts';

export interface ProofContext { method: 'GET' | 'POST'; url: string; ath?: string }
export interface VerifiedProof { thumbprint: string; jti: string; expiresSec: number }

export const tokenHash = (ascii: string) => createHash('sha256').update(ascii, 'ascii').digest('base64url');

function hashJwk(jwk: PublicJwk): string {
  return tokenHash(JSON.stringify({crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y}));
}

export function thumbprint(value: unknown): string | undefined {
  const jwk = publicJwk(value);
  return jwk && hashJwk(jwk);
}

export function verifyProof(raw: string, expected: ProofContext, nowSec: number): VerifiedProof | undefined {
  const token = compact(raw);
  if (!token || !validClock(nowSec)) return;
  const {header} = token;
  if (!exact(header, ['typ', 'alg', 'jwk']) || header.typ !== 'dpop+jwt' || header.alg !== 'ES256') return;
  const jwk = publicJwk(header.jwk);
  if (!jwk) return;
  try {
    if (!signed(token, jwkKey(jwk))) return;
    const claims = json(utf8(token.payload));
    const fields = ['jti', 'htm', 'htu', 'iat'];
    if (expected.method === 'GET') fields.push('ath');
    if (!exact(claims, fields)) return;
    const {jti, htm, htu, iat, ath} = claims;
    if (htm !== expected.method || htu !== expected.url ||
        (expected.method === 'GET' && (!canonical(ath, 32) || ath !== expected.ath)) ||
        typeof jti !== 'string' || !canonical(jti, 16) || typeof iat !== 'number' ||
        !validClock(iat) || iat > nowSec || nowSec - iat >= 5) return;
    const expiresSec = iat + 5;
    if (!validClock(expiresSec)) return;
    return {thumbprint: hashJwk(jwk), jti, expiresSec};
  } catch {
    return;
  }
}

export function makeProof(context: ProofContext, key: KeyObject, jwk: PublicJwk, iat: number): string {
  const {method: htm, url: htu, ath} = context;
  return signCompact({typ: 'dpop+jwt', alg: 'ES256', jwk},
    {jti: randomBytes(16).toString('base64url'), htm, htu, iat, ...(ath === undefined ? {} : {ath})}, key);
}
