import { sign, verify, type KeyObject } from 'node:crypto';
import {
  ACTOR, ACTOR_SCOPE, AUDIENCE, FRONT, ISSUER, SUBJECT, SUBJECT_SCOPE,
  canonical, compactJws, exact, json, utf8, validClock,
} from './contract.mts';

export interface ActorClaims {
  iss: string; aud: string; sub: string; scope: string; iat: number; exp: number; jti: string;
}
export interface SubjectClaims extends ActorClaims {can_act: {sub: string}}
export interface AccessClaims extends ActorClaims {act: {sub: string}}
interface Claims {
  'subject+jwt': SubjectClaims;
  'actor+jwt': ActorClaims;
  'at+jwt': AccessClaims;
}
type Purpose = keyof Claims;
const baseKeys = ['iss', 'aud', 'sub', 'scope', 'iat', 'exp', 'jti'];

export function isP256(key: KeyObject): boolean {
  return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1';
}

export function signToken<T extends Purpose>(typ: T, claims: Claims[T], key: KeyObject): string {
  if (key.type !== 'private' || !isP256(key)) throw new Error('Expected P-256 private key');
  const input = [JSON.stringify({alg: 'ES256', typ, kid: 'sts'}), JSON.stringify(claims)]
    .map(text => Buffer.from(text).toString('base64url')).join('.');
  const signature = sign('sha256', Buffer.from(input), {key, dsaEncoding: 'ieee-p1363'});
  return input + '.' + signature.toString('base64url');
}

export function liveClaimsAt(claims: Pick<ActorClaims, 'iat' | 'exp'>, now: number): boolean {
  return validClock(now) && claims.iat <= now && now < claims.exp;
}

function base(value: Record<string, unknown>, now: number, ttl: number): ActorClaims | undefined {
  const {iss, aud, sub, scope, iat, exp, jti} = value;
  if (iss !== ISSUER || typeof aud !== 'string' || typeof sub !== 'string' ||
      typeof scope !== 'string' || typeof jti !== 'string' || !canonical(jti, 16) ||
      typeof iat !== 'number' || typeof exp !== 'number' || !validClock(iat) || !validClock(exp) ||
      exp - iat > ttl || !liveClaimsAt({iat, exp}, now)) return;
  const scopes = scope.split(' ');
  if (scopes.some(item => !item || /[^\x21\x23-\x5b\x5d-\x7e]/.test(item)) ||
      new Set(scopes).size !== scopes.length) return;
  return {iss, aud, sub, scope, iat, exp, jti};
}

export function subjectClaims(value: unknown, now: number): SubjectClaims | undefined {
  if (!exact(value, [...baseKeys, 'can_act']) || !exact(value.can_act, ['sub']) || value.can_act.sub !== ACTOR) return;
  const claims = base(value, now, 300);
  if (claims?.aud !== FRONT || claims.sub !== SUBJECT ||
      !['read:value write:value', 'write:value read:value'].includes(claims.scope)) return;
  return {...claims, scope: SUBJECT_SCOPE, can_act: {sub: ACTOR}};
}

export function actorClaims(value: unknown, now: number): ActorClaims | undefined {
  if (!exact(value, baseKeys)) return;
  const claims = base(value, now, 300);
  if (claims?.aud === ISSUER && claims.sub === ACTOR && claims.scope === ACTOR_SCOPE) return claims;
}

export function accessClaims(value: unknown, now: number): AccessClaims | undefined {
  if (!exact(value, [...baseKeys, 'act']) || !exact(value.act, ['sub']) || value.act.sub !== ACTOR) return;
  const claims = base(value, now, 30);
  if (claims?.aud === AUDIENCE && claims.sub === SUBJECT) return {...claims, act: {sub: ACTOR}};
}

const validators: {[T in Purpose]: (value: unknown, now: number) => Claims[T] | undefined} = {
  'subject+jwt': subjectClaims, 'actor+jwt': actorClaims, 'at+jwt': accessClaims,
};

export function verifyToken<T extends Purpose>(token: string, purpose: T, key: KeyObject, now: number): Claims[T] | undefined {
  const compact = compactJws(token);
  if (!compact || !isP256(key)) return;
  const {header, payload, signature, input} = compact;
  try {
    const value = json(utf8(header));
    if (!exact(value, ['alg', 'typ', 'kid']) ||
        value.alg !== 'ES256' || value.typ !== purpose || value.kid !== 'sts' ||
        !verify('sha256', Buffer.from(input), {key, dsaEncoding: 'ieee-p1363'}, signature)) return;
    return validators[purpose](json(utf8(payload)), now);
  } catch { return; }
}
