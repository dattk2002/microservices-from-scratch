import { SCOPE, json, nowSeconds, origin } from './contract.mts';
import { liveClaimsAt, parseAccess, readJwks, verifyParsed } from './jose.mts';
import { Fault, failure, launch, outbound, response } from './transport.mts';

function main(): void {
  const jwksUrl = new URL('/jwks', origin(process.env.ISSUER_ORIGIN));
  let inFlight = 0;
  launch('resource', {
    '/value': {method: 'GET', handle: async ({res, headers, signal, end}) => {
      const invalid = () => failure(res, 401, 'invalid_token', {'WWW-Authenticate': 'Bearer error="invalid_token"'});
      const match = /^Bearer +([A-Za-z0-9_.-]+)$/i.exec(headers.get('authorization') ?? '');
      const token = match?.[1] ? parseAccess(match[1], nowSeconds()) : undefined;
      if (!token) return invalid();
      if (inFlight >= 8) return failure(res, 503, 'busy');
      inFlight++;
      try {
        const peer = await outbound(jwksUrl, {method: 'GET', signal, end, statuses: [200]});
        const keys = readJwks(json(peer.text));
        const claims = verifyParsed(token, keys);
        if (performance.now() >= end) return failure(res, 504, 'timeout');
        if (signal.aborted) return;
        if (!claims || !liveClaimsAt(claims, nowSeconds())) return invalid();
        if (claims.scope !== SCOPE) {
          return failure(res, 403, 'insufficient_scope', {'WWW-Authenticate': 'Bearer error="insufficient_scope", scope="read:value"'});
        }
        response(res, 200, {value: 'authorized'});
      } catch (error) {
        if (signal.aborted) return;
        if (performance.now() >= end || (error instanceof Fault && error.status === 504)) return failure(res, 504, 'timeout');
        failure(res, 502, 'upstream_failure');
      } finally {
        inFlight--;
      }
    }},
  }, jwksUrl);
}

if (import.meta.main) {
  try { main(); } catch {
    console.error('resource_startup_failed');
    process.exitCode = 1;
  }
}
