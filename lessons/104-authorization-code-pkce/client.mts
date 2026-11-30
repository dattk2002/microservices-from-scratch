import { CLIENT, SCOPE, exact, fields, json, media, peers } from './contract.mts';
import { canonical, challenge, randomId, Store } from './pkce.mts';
import { inspectToken } from './token.mts';
import { Fault, launch, response, failure, redirect, outbound } from './transport.mts';
import type { PeerResponse } from './transport.mts';

const oauthErrors = new Map([
  [400, ['invalid_request', 'invalid_client', 'unsupported_grant_type', 'invalid_grant']],
  [405, ['invalid_request']], [408, ['invalid_request']], [413, ['invalid_request']],
  [415, ['invalid_request']], [503, ['temporarily_unavailable']], [500, ['server_error']],
]);

function peerJson(peer: PeerResponse): unknown {
  if (!media(peer.headers.get('content-type'), 'application/json', true)) throw new Fault(502);
  return json(peer.text);
}

export function access(peer: PeerResponse, issuer: string, audience: string, now = Date.now()): string | undefined {
  if (peer.headers.get('cache-control')?.toLowerCase() !== 'no-store' ||
      peer.headers.get('pragma')?.toLowerCase() !== 'no-cache') throw new Fault(502);
  const body = peerJson(peer);
  if (peer.status !== 200) {
    if (!exact(body, ['error']) || typeof body.error !== 'string' ||
        !oauthErrors.get(peer.status)?.includes(body.error) ||
        (peer.status === 405 && peer.headers.get('allow') !== 'POST')) throw new Fault(502);
    return undefined;
  }
  if (!exact(body, ['access_token', 'token_type', 'expires_in', 'scope']) ||
      body.token_type !== 'Bearer' || body.expires_in !== 30 || body.scope !== SCOPE ||
      typeof body.access_token !== 'string' || inspectToken(body.access_token, issuer, audience, now)?.scope !== SCOPE) throw new Fault(502);
  return body.access_token;
}

export function authorized(peer: PeerResponse): boolean {
  const body = peerJson(peer);
  if (peer.status === 200) {
    if (!exact(body, ['value']) || body.value !== 'authorized') throw new Fault(502);
    return true;
  }
  const code = peer.status === 401 ? 'invalid_token' : peer.status === 403 ? 'insufficient_scope' : undefined;
  if (!code || !exact(body, ['error']) || !exact(body.error, ['code', 'message']) ||
      body.error.code !== code || body.error.message !== code) throw new Fault(502);
  return false;
}

if (import.meta.main) {
  const config = peers();
  const callback = config.client + '/callback';
  const flows = new Store<string>();
  let active = 0;
  launch({
    '/start': {method: 'GET', handle({res}) {
      const verifier = randomId();
      const state = flows.put(verifier);
      if (!state) return failure(res, 503, 'busy');
      redirect(res, config.auth + '/authorize?' + new URLSearchParams({
        response_type: 'code', client_id: CLIENT, redirect_uri: callback, scope: SCOPE,
        state, code_challenge: challenge(verifier), code_challenge_method: 'S256',
      }));
    }},
    '/callback': {method: 'GET', query: true, async handle({res, query, signal, end}) {
      const args = fields(query, ['code', 'state']);
      const code = args?.get('code') ?? '';
      const state = args?.get('state') ?? '';
      if (!canonical(code, 32) || !canonical(state, 32) || !flows.get(state)) return failure(res, 400, 'invalid_request');
      if (active >= 8) return failure(res, 503, 'busy');
      const verifier = flows.take(state);
      if (!verifier) return failure(res, 400, 'invalid_request');
      active++;
      try {
        const body = new URLSearchParams({grant_type: 'authorization_code', code, client_id: CLIENT,
          redirect_uri: callback, code_verifier: verifier}).toString();
        const token = access(await outbound(new URL('/token', config.auth), {
          method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8', 'Content-Length': String(Buffer.byteLength(body))},
          body, end, signal, statuses: [200, ...oauthErrors.keys()],
        }), config.auth, config.resource);
        if (!token) throw new Fault(502);
        const peer = await outbound(new URL('/value', config.resource), {
          method: 'GET', headers: {Authorization: 'Bearer ' + token}, end, signal, statuses: [200, 401, 403],
        });
        if (!authorized(peer)) throw new Fault(502);
        if (performance.now() >= end) throw new Fault(504);
        if (!signal.aborted) response(res, 200, {value: 'authorized'});
      } catch {
        if (!signal.aborted) {
          const late = performance.now() >= end;
          failure(res, late ? 504 : 502, late ? 'timeout' : 'upstream_failure');
        }
      } finally {
        active--;
      }
    }},
  });
}
