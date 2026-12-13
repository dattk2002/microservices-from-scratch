import { SCOPE, bearer, delegatedValue, nowSeconds } from './contract.mts';
import { liveClaimsAt, verifyToken } from './jose.mts';
import { loadKey } from './keys.mts';
import { failure, launch, response } from './transport.mts';

function main(): void {
  if (process.argv.length !== 2) throw new Error('Unexpected arguments');
  const key = loadKey(process.env.KEY_DIR, 'public');
  launch('resource', {
    '/value': {method: 'GET', handle: ({res, headers}) => {
      const token = bearer(headers.get('authorization'));
      const claims = token && verifyToken(token, 'at+jwt', key, nowSeconds());
      if (!claims || !liveClaimsAt(claims, nowSeconds())) {
        return failure(res, 401, 'invalid_token', {'WWW-Authenticate': 'Bearer error="invalid_token"'});
      }
      if (claims.scope !== SCOPE) {
        return failure(res, 403, 'insufficient_scope', {'WWW-Authenticate': 'Bearer error="insufficient_scope", scope="read:value"'});
      }
      response(res, 200, delegatedValue);
    }},
  });
}

if (import.meta.main) {
  try { main(); } catch {
    console.error('resource_startup_failed');
    process.exitCode = 1;
  }
}
