import { SCOPE, json, nowSeconds, origin } from './contract.mts';
import { liveClaimsAt, parseAccess, readJwks, verifyParsed } from './jose.mts';
import { Fault, deadline, failure, launch, outbound, response } from './transport.mts';

export function upstreamError(error: unknown, end: number) {
  const timedOut = error instanceof Fault ? error.status === 504 : performance.now() >= end;
  return timedOut ? {status: 504, code: 'timeout'} : {status: 502, code: 'upstream_failure'};
}

function main(): void {
  const jwksUrl = new URL('/jwks', origin(process.env.ISSUER_ORIGIN));
  let inFlight = 0;
  launch('resource', {
    '/value': {method: 'GET', handle: async ({res, headers, signal}) => {
      const invalid = () => failure(res, 401, 'invalid_token', {'WWW-Authenticate': 'Bearer error="invalid_token"'});
      const match = /^Bearer +([A-Za-z0-9_.-]+)$/i.exec(headers.get('authorization') ?? '');
      const token = match?.[1] ? parseAccess(match[1], nowSeconds()) : undefined;
      if (!token) return invalid();
      if (inFlight >= 8) return failure(res, 503, 'busy');
      inFlight++;
      const end = deadline();
      try {
        const checked: {claims: ReturnType<typeof verifyParsed>} = {claims: undefined};
        await outbound(jwksUrl, {
          method: 'GET', signal, end, statuses: [200],
          inspect(peer) {
            const keys = readJwks(json(peer.text));
            checked.claims = verifyParsed(token, keys);
          },
        });
        const claims = checked.claims;
        if (signal.aborted) return;
        if (!claims || !liveClaimsAt(claims, nowSeconds())) return invalid();
        if (claims.scope !== SCOPE) {
          return failure(res, 403, 'insufficient_scope', {'WWW-Authenticate': 'Bearer error="insufficient_scope", scope="read:value"'});
        }
        response(res, 200, {value: 'authorized'});
      } catch (error) {
        if (signal.aborted) return;
        const {status, code} = upstreamError(error, end);
        failure(res, status, code);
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
