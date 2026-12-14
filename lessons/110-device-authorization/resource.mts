import { SCOPE, nowSeconds } from './contract.mts';
import { liveClaimsAt, parseAccess, verifyParsed } from './jose.mts';
import { loadPublic } from './keys.mts';
import { failure, launch, response } from './transport.mts';

function main(): void {
  const directory = process.env.KEY_DIR;
  if (!directory) throw new Error('Expected key directory');
  const key = loadPublic(directory);
  launch('resource', {
    '/value': {method: 'GET', handle: ({res, headers}) => {
      const match = /^Bearer +([A-Za-z0-9_.-]+)$/i.exec(headers.get('authorization') ?? '');
      const parsed = match?.[1] ? parseAccess(match[1], nowSeconds()) : undefined;
      const claims = parsed && verifyParsed(parsed, key);
      if (!claims || !liveClaimsAt(claims, nowSeconds())) {
        return failure(res, 401, 'invalid_token', {'WWW-Authenticate': 'Bearer error="invalid_token"'});
      }
      if (claims.scope !== SCOPE) {
        return failure(res, 403, 'insufficient_scope', {'WWW-Authenticate': 'Bearer error="insufficient_scope"'});
      }
      response(res, 200, {value: 'authorized'});
    }},
  });
}

if (import.meta.main) {
  try { main(); } catch {
    console.error('resource_startup_failed');
    process.exitCode = 1;
  }
}
