import { sign, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { CLIENT, SUBJECT, SCOPE, exact, json, utf8 } from './contract.mts';
import { canonical } from './pkce.mts';

export interface Claims {
  issuer: string;
  audience: string;
  subject: string;
  clientId: string;
  scope: string;
  expiresAt: number;
  tokenId: string;
}

function payload(claims: Claims): Buffer {
  const {issuer, audience, subject, clientId, scope, expiresAt, tokenId} = claims;
  return Buffer.from(JSON.stringify({issuer, audience, subject, clientId, scope, expiresAt, tokenId}));
}

export function signToken(claims: Claims, key: KeyObject): string {
  if (key.asymmetricKeyType !== 'ed25519' || key.type !== 'private') throw new Error('Expected Ed25519 private key');
  const bytes = payload(claims);
  return bytes.toString('base64url') + '.' + sign(null, bytes, key).toString('base64url');
}

function tokenParts(token: string): [string, string] | undefined {
  const [body, signature, ...rest] = token.split('.');
  if (!body || !signature || rest.length || !canonical(body) || !canonical(signature, 64)) return undefined;
  return [body, signature];
}

function claimsFrom(bytes: Buffer, issuer: string, audience: string): Claims | undefined {
  const parsed = json(utf8(bytes));
  if (!exact(parsed, ['issuer', 'audience', 'subject', 'clientId', 'scope', 'expiresAt', 'tokenId']) ||
      parsed.issuer !== issuer || parsed.audience !== audience || parsed.subject !== SUBJECT || parsed.clientId !== CLIENT ||
      typeof parsed.scope !== 'string' || typeof parsed.expiresAt !== 'number' || !Number.isSafeInteger(parsed.expiresAt) ||
      typeof parsed.tokenId !== 'string' || !canonical(parsed.tokenId, 32)) return undefined;
  const claims = {issuer, audience, subject: SUBJECT, clientId: CLIENT, scope: parsed.scope,
    expiresAt: parsed.expiresAt, tokenId: parsed.tokenId};
  return bytes.equals(payload(claims)) ? claims : undefined;
}

export function inspectToken(token: string, issuer: string, audience: string, now: number): Claims | undefined {
  const parts = tokenParts(token);
  if (!parts) return undefined;
  try {
    const claims = claimsFrom(Buffer.from(parts[0], 'base64url'), issuer, audience);
    return claims && current(claims, now, now) ? claims : undefined;
  } catch {
    return undefined;
  }
}

function current(claims: Claims, startedAt: number, finishedAt: number): boolean {
  return Number.isFinite(startedAt) && Number.isFinite(finishedAt) &&
    claims.expiresAt > Math.max(startedAt, finishedAt) && claims.expiresAt <= startedAt + 30_000;
}

export function verifyToken(token: string, key: KeyObject, issuer: string, audience: string, clock: number | (() => number)): 'valid' | 'scope' | 'invalid' {
  const now = typeof clock === 'number' ? () => clock : clock;
  const startedAt = now();
  const parts = tokenParts(token);
  if (!parts || key.asymmetricKeyType !== 'ed25519' || key.type !== 'public') return 'invalid';
  try {
    const bytes = Buffer.from(parts[0], 'base64url');
    if (!verify(null, bytes, key, Buffer.from(parts[1], 'base64url'))) return 'invalid';
    const claims = claimsFrom(bytes, issuer, audience);
    if (!claims || !current(claims, startedAt, now())) return 'invalid';
    return claims.scope === SCOPE ? 'valid' : 'scope';
  } catch {
    return 'invalid';
  }
}
