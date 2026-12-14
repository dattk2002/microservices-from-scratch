import { randomBytes } from 'node:crypto';
import { ACTOR, AUDIENCE, ISSUER, SCOPE, exact, type ExchangeRequest } from './contract.mts';
import { actorClaims, subjectClaims, type AccessClaims, type ActorClaims, type SubjectClaims } from './jose.mts';

export function delegate(subject: SubjectClaims, actor: ActorClaims, request: ExchangeRequest, nowSec: number): AccessClaims {
  if (request.client_id !== ACTOR) throw new Error('invalid_client');
  const user = subjectClaims(subject, nowSec);
  const service = actorClaims(actor, nowSec);
  if (!user || !service || service.sub !== request.client_id || user.can_act.sub !== service.sub) {
    throw new Error('invalid_grant');
  }
  if (request.audience !== AUDIENCE) throw new Error('invalid_target');
  if (request.scope !== SCOPE) throw new Error('invalid_scope');
  return {
    iss: ISSUER, aud: AUDIENCE, sub: user.sub, scope: SCOPE, act: {sub: service.sub},
    iat: nowSec, exp: Math.min(nowSec + 30, user.exp, service.exp),
    jti: randomBytes(16).toString('base64url'),
  };
}

const errors = new Map<number, readonly string[]>([
  [400, ['invalid_request', 'invalid_client', 'unsupported_grant_type', 'invalid_grant', 'invalid_scope', 'invalid_target']],
  [405, ['invalid_request']], [408, ['invalid_request']], [413, ['invalid_request']],
  [415, ['invalid_request']], [503, ['temporarily_unavailable']], [500, ['server_error']],
]);

export const stsStatuses = [...errors.keys()];
export function stsRejection(status: number, value: unknown, allow?: string): boolean {
  return (status !== 405 || allow === 'POST') && exact(value, ['error']) && typeof value.error === 'string' &&
    (errors.get(status)?.includes(value.error) ?? false);
}

export function resourceRejection(status: number, value: unknown, challenge: string | undefined): boolean {
  if (status !== 401 && status !== 403) return false;
  const code = status === 401 ? 'invalid_token' : 'insufficient_scope';
  const expected = status === 401 ? 'Bearer error="invalid_token"' :
    'Bearer error="insufficient_scope", scope="read:value"';
  return challenge === expected && exact(value, ['error']) && exact(value.error, ['code', 'message']) &&
    value.error.code === code && value.error.message === code;
}
