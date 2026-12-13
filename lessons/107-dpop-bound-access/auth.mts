import { randomBytes, timingSafeEqual, type KeyObject } from 'node:crypto';
import { AUDIENCE, ISSUER, SCOPE, SUBJECT, grant, nowSeconds, validClock } from './contract.mts';
import { accessHeader, signCompact } from './jose.mts';
import { basic, initKeys, keyDirectory, loadAuth } from './keys.mts';
import { verifyProof } from './proof.mts';
import { ReplayTable, ValidationClock } from './replay.mts';
import { launch, response } from './transport.mts';

function authenticated(header: string | undefined, secret: Buffer): boolean {
  const match = /^Basic +([A-Za-z0-9+/]+={0,2})(?![\s\S])/i.exec(header ?? '');
  const credential = match?.[1];
  if (!credential) return false;
  const received = Buffer.from(credential, 'base64');
  if (received.toString('base64') !== credential) return false;
  const expected = Buffer.from(basic(secret).slice(6), 'base64');
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export function tokenHandler(issuer: KeyObject, secret: Buffer, wall = nowSeconds) {
  const clock = new ValidationClock();
  const replay = new ReplayTable();
  return (body: string, headers: ReadonlyMap<string, string>, url: string) => {
    const kind = grant(body);
    if (kind === undefined) return {status: 400, body: {error: 'invalid_request'}};
    if (!authenticated(headers.get('authorization'), secret)) {
      return {status: 401, body: {error: 'invalid_client'}, headers: {'WWW-Authenticate': 'Basic realm="lesson-107"'}};
    }
    if (kind !== 'client_credentials') return {status: 400, body: {error: 'unsupported_grant_type'}};
    const now = clock.observe(wall());
    const proof = verifyProof(headers.get('dpop') ?? '', {method: 'POST', url}, now);
    const final = clock.observe(wall());
    if (!proof || final >= proof.expiresSec) {
      return {status: 400, body: {error: 'invalid_dpop_proof'}};
    }
    const expiresSec = final + 30;
    if (!validClock(final) || !validClock(expiresSec)) return {status: 500, body: {error: 'server_error'}};
    const admission = replay.claim(proof.thumbprint, proof.jti, proof.expiresSec, final);
    if (admission === 'replay') return {status: 400, body: {error: 'invalid_dpop_proof'}};
    if (admission === 'full') return {status: 503, body: {error: 'temporarily_unavailable'}};
    const access_token = signCompact(accessHeader, {
      iss: ISSUER, aud: AUDIENCE, sub: SUBJECT, scope: SCOPE, iat: final, exp: expiresSec,
      jti: randomBytes(16).toString('base64url'), cnf: {jkt: proof.thumbprint},
    }, issuer);
    return {status: 200, body: {access_token, token_type: 'DPoP', expires_in: 30, scope: SCOPE}};
  };
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 2 && args[0] === '--init' && args[1]) return initKeys(args[1]);
  if (args.length) throw new Error('Invalid arguments');
  const {issuer, secret} = loadAuth(keyDirectory());
  const issue = tokenHandler(issuer, secret);
  launch('auth', {'/token': {method: 'POST', form: true, oauth: true, handle: ({body, headers, origin, res}) => {
    const result = issue(body, headers, origin + '/token');
    response(res, result.status, result.body, true, result.headers);
  }}});
}

if (import.meta.main) {
  try { main(); } catch { console.error('auth_startup_failed'); process.exitCode = 1; }
}
