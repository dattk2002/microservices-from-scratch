import { createCache, usable } from './cache.mts';
import { RESOURCE, RPC_MS, nowSeconds, origin, readIntrospection, tokenHash, validToken } from './contract.mts';
import { loadCredential } from './keys.mts';
import type { PeerResponse } from './transport.mts';
import { Fault, failure, launch, outbound, response } from './transport.mts';

export function upstreamError(error: unknown, end: number) {
  const timedOut = error instanceof Fault ? error.status === 504 : performance.now() >= end;
  return timedOut ? {status: 504, code: 'timeout'} : {status: 502, code: 'upstream_failure'};
}

export function classifyIntrospection(peer: PeerResponse, end: number, mono = () => performance.now()) {
  let active: ReturnType<typeof readIntrospection>;
  try {
    if (peer.headers.get('cache-control') !== 'no-store' || peer.headers.get('pragma') !== 'no-cache') {
      throw new Error('Missing introspection cache directives');
    }
    active = readIntrospection(peer.text);
  } catch {
    throw new Fault(502);
  }
  // Transport already checked the framed EOF deadline. Only a grant
  // requires fresh authorization after local socket cleanup.
  if (active && mono() >= end) throw new Fault(504);
  return active;
}

function main(): void {
  const url = new URL('/introspect', origin(process.env.AUTH_ORIGIN));
  const authorization = 'Basic ' + loadCredential(process.env.KEY_DIR, RESOURCE).toString('base64');
  const rawCache = process.env.CACHE_MS ?? '200';
  if (rawCache !== '0' && rawCache !== '200') throw new Error('Invalid CACHE_MS');
  const cache = createCache(rawCache === '0' ? 0 : 200);
  let inFlight = 0;

  launch('resource', {
    '/value': {method: 'GET', handle: async ({res, headers, signal}) => {
      const invalid = () => failure(res, 401, 'invalid_token', {'WWW-Authenticate': 'Bearer error="invalid_token"'});
      const token = /^Bearer +([A-Za-z0-9._~+/-]+=*)(?![\s\S])/i.exec(headers.get('authorization') ?? '')?.[1];
      if (!validToken(token)) return invalid();
      const digest = tokenHash(token);
      const lookupWall = nowSeconds();
      const hit = cache.get(digest, performance.now(), lookupWall);
      if (hit) {
        const wallSec = nowSeconds();
        if (usable(hit, performance.now(), wallSec)) return response(res, 200, {value: 'authorized'});
      }
      if (inFlight >= 8) return failure(res, 503, 'busy');
      const body = 'token=' + encodeURIComponent(token);
      inFlight++;
      const dispatch = performance.now();
      const end = dispatch + RPC_MS;
      try {
        const peer = await outbound(url, {
          method: 'POST', body, signal, end, statuses: [200],
          headers: {Authorization: authorization, 'Content-Length': String(Buffer.byteLength(body)),
            'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8'},
        });
        const active = classifyIntrospection(peer, end);
        if (signal.aborted) return;
        if (!active) return invalid();
        const accepted = cache.publish(digest, active.exp, dispatch);
        const wallSec = nowSeconds();
        if (performance.now() >= end) return failure(res, 504, 'timeout');
        if (!accepted || wallSec >= active.exp) return invalid();
        response(res, 200, {value: 'authorized'});
      } catch (error) {
        if (!signal.aborted) {
          const {status, code} = upstreamError(error, end);
          failure(res, status, code);
        }
      } finally {
        inFlight--;
      }
    }},
  }, url);
}

if (import.meta.main) {
  try { main(); } catch {
    console.error('resource_startup_failed');
    process.exitCode = 1;
  }
}
