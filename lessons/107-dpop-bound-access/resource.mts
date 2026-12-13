import type { KeyObject } from 'node:crypto';
import { SCOPE, nowSeconds } from './contract.mts';
import { verifyAccess } from './jose.mts';
import { keyDirectory, loadTrust } from './keys.mts';
import { tokenHash, verifyProof } from './proof.mts';
import { ReplayTable, ValidationClock } from './replay.mts';
import { failure, launch, response } from './transport.mts';

export function valueHandler(issuer: KeyObject, wall = nowSeconds) {
  const clock = new ValidationClock();
  const replay = new ReplayTable();
  return (headers: ReadonlyMap<string, string>, url: string) => {
    const now = clock.observe(wall());
    const raw = /^DPoP +([A-Za-z0-9_.-]+)(?![\s\S])/i.exec(headers.get('authorization') ?? '')?.[1];
    const claims = raw && verifyAccess(raw, issuer, now);
    if (!raw || !claims) return {status: 401, code: 'invalid_token'};
    const proof = verifyProof(headers.get('dpop') ?? '', {method: 'GET', url, ath: tokenHash(raw)}, now);
    const final = clock.observe(wall());
    if (final >= claims.exp) return {status: 401, code: 'invalid_token'};
    if (!proof || final >= proof.expiresSec) return {status: 401, code: 'invalid_dpop_proof'};
    if (claims.jkt !== proof.thumbprint) return {status: 401, code: 'invalid_token'};
    if (claims.scope !== SCOPE) return {status: 403, code: 'insufficient_scope'};
    const admission = replay.claim(proof.thumbprint, proof.jti, proof.expiresSec, final);
    if (admission === 'replay') return {status: 401, code: 'invalid_dpop_proof'};
    if (admission === 'full') return {status: 503, code: 'busy'};
    return {status: 200, code: undefined};
  };
}

function main() {
  if (process.argv.length !== 2) throw new Error('Invalid arguments');
  const authorize = valueHandler(loadTrust(keyDirectory()));
  launch('resource', {'/value': {method: 'GET', handle: ({headers, origin, res}) => {
    const {status, code} = authorize(headers, origin + '/value');
    if (code) {
      const challenge = status === 401 || status === 403
        ? {'WWW-Authenticate': 'DPoP error="' + code + '", algs="ES256"'} : {};
      return failure(res, status, code, challenge);
    }
    response(res, status, {value: 'authorized'});
  }}});
}

if (import.meta.main) {
  try { main(); } catch { console.error('resource_startup_failed'); process.exitCode = 1; }
}
