import type { KeyObject } from 'node:crypto';
import {
  ACCESS_TYPE, LIMIT, SCOPE, bearer, delegatedValue, exact, exchangeForm, isDelegated, json as parseJson, nowSeconds, origin,
} from './contract.mts';
import { liveClaimsAt, verifyToken } from './jose.mts';
import { loadActor, loadKey, loadSubject } from './keys.mts';
import { resourceRejection, stsRejection, stsStatuses } from './policy.mts';
import { Fault, deadline, failure, launch, outbound, peerPort, response, type PeerResponse } from './transport.mts';

function json(text: string): unknown {
  try { return parseJson(text); }
  catch { throw new Fault(502); }
}

export function tokenFrom(peer: PeerResponse, key: KeyObject): {token: string; iat: number; exp: number} | undefined {
  const value = json(peer.text);
  if (peer.headers.get('cache-control') !== 'no-store' || peer.headers.get('pragma') !== 'no-cache') throw new Fault(502);
  if (peer.status !== 200) {
    if (!stsRejection(peer.status, value, peer.headers.get('allow'))) throw new Fault(502);
    return;
  }
  if (!exact(value, ['access_token', 'issued_token_type', 'token_type', 'expires_in', 'scope']) ||
      typeof value.access_token !== 'string' || value.issued_token_type !== ACCESS_TYPE ||
      value.token_type !== 'Bearer' || value.scope !== SCOPE) throw new Fault(502);
  const claims = verifyToken(value.access_token, 'at+jwt', key, nowSeconds());
  if (!claims || claims.scope !== SCOPE || value.expires_in !== claims.exp - claims.iat) throw new Fault(502);
  return {token: value.access_token, iat: claims.iat, exp: claims.exp};
}

function resourceAccepted(peer: PeerResponse): boolean {
  const value = json(peer.text);
  if (peer.status === 200) return isDelegated(value);
  if (!resourceRejection(peer.status, value, peer.headers.get('www-authenticate'))) throw new Fault(502);
  return false;
}

export function upstreamError(error: unknown, end: number) {
  const timedOut = error instanceof Fault ? error.status === 504 : performance.now() >= end;
  return timedOut
    ? {status: 504, code: 'timeout'}
    : {status: 502, code: 'upstream_failure'};
}

function serve(): void {
  const sts = new URL(origin(process.env.STS_ORIGIN));
  const resource = new URL(origin(process.env.RESOURCE_ORIGIN));
  if (peerPort(sts) === peerPort(resource)) throw new Error('Expected distinct peers');
  const key = loadKey(process.env.KEY_DIR, 'public');
  const actor = loadActor(process.env.KEY_DIR, key);
  let active = 0;
  launch('front', {
    '/value': {method: 'GET', handle: async ({headers, res, signal}) => {
      const subject = bearer(headers.get('authorization'));
      if (!subject) return failure(res, 401, 'invalid_token', {'WWW-Authenticate': 'Bearer error="invalid_token"'});
      if (active >= 8) return failure(res, 503, 'busy');
      active++;
      const end = deadline();
      try {
        const body = new URLSearchParams(Object.entries(exchangeForm(subject, actor))).toString();
        if (Buffer.byteLength(body) > LIMIT) throw new Fault(502);
        let access: ReturnType<typeof tokenFrom>;
        await outbound(new URL('/token', sts), {
          method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
            'Content-Length': String(Buffer.byteLength(body))},
          body, end, signal, statuses: [200, ...stsStatuses],
          inspect(peer) {
            access = tokenFrom(peer, key);
            if (!access) throw new Fault(502);
          },
        });
        if (!access) throw new Fault(502);
        await outbound(new URL('/value', resource), {
          method: 'GET', headers: {Authorization: 'Bearer ' + access.token}, end, signal, statuses: [200, 401, 403],
          inspect(peer) {
            if (!resourceAccepted(peer)) throw new Fault(502);
          },
        });
        if (!liveClaimsAt(access, nowSeconds())) throw new Fault(502);
        if (!signal.aborted) response(res, 200, delegatedValue);
      } catch (error) {
        if (!signal.aborted) {
          const {status, code} = upstreamError(error, end);
          failure(res, status, code);
        }
      } finally {
        active--;
      }
    }},
  }, [sts, resource]);
}

async function main(args: string[]): Promise<void> {
  if (!args.length) return serve();
  if (args.length !== 2 || args[0] !== '--run' || !args[1]) throw new Error('Unexpected arguments');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    const front = new URL(origin(process.env.FRONT_ORIGIN));
    const token = loadSubject(args[1]);
    const end = deadline();
    const result = await outbound(new URL('/value', front), {
      method: 'GET', headers: {Authorization: 'Bearer ' + token},
      end, signal: controller.signal, statuses: [200],
    });
    if (!isDelegated(json(result.text))) throw new Fault(502);
    controller.signal.throwIfAborted();
    console.log(JSON.stringify(delegatedValue));
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}

if (import.meta.main) {
  try { await main(process.argv.slice(2)); } catch {
    console.error('front_failed');
    process.exitCode = 1;
  }
}
