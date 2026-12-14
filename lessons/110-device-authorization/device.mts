import { CLIENT, FORM, GRANT_TYPE, SCOPE, canonical, exact, nowSeconds, origin, userCode } from './contract.mts';
import { liveClaimsAt, parseAccess } from './jose.mts';
import { ordinaryError, ordinaryErrors, peerJson } from './peer-json.mts';
import { initialInterval, schedule } from './scheduler.mts';
import { Fault, outbound, type PeerResponse } from './transport.mts';

function grantFrom(text: string, issuer: string) {
  const value = peerJson(text);
  const keys = ['device_code', 'user_code', 'verification_uri', 'expires_in'];
  if ((!exact(value, keys) && !exact(value, [...keys, 'interval'])) ||
      typeof value.device_code !== 'string' || !canonical(value.device_code, 32) || !userCode(value.user_code) ||
      value.verification_uri !== issuer + '/verify' || value.expires_in !== 30 ||
      (Object.hasOwn(value, 'interval') && value.interval !== 1)) throw new Fault(502);
  return {device: value.device_code, code: value.user_code, uri: value.verification_uri,
    interval: initialInterval(value.interval === 1 ? 1 : undefined)};
}

function cached(headers: ReadonlyMap<string, string>): void {
  if (headers.get('cache-control') !== 'no-store' || headers.get('pragma') !== 'no-cache') {
    throw new Fault(502);
  }
}

export function readToken(peer: PeerResponse) {
  cached(peer.headers);
  const value = peerJson(peer.text);
  if (!exact(value, ['access_token', 'token_type', 'expires_in', 'scope']) ||
      typeof value.access_token !== 'string' || value.token_type !== 'Bearer' ||
      value.scope !== SCOPE || typeof value.expires_in !== 'number') throw new Fault(502);
  const parsed = parseAccess(value.access_token, nowSeconds());
  if (!parsed || parsed.claims.scope !== SCOPE || value.expires_in !== parsed.claims.exp - parsed.claims.iat) {
    throw new Fault(502);
  }
  return {token: value.access_token, claims: parsed.claims};
}

const commonOAuthErrors = new Map<number, readonly string[]>([
  [405, ['invalid_request']],
  [408, ['invalid_request']],
  [413, ['invalid_request']],
  [415, ['invalid_request']],
  [500, ['server_error']],
  [503, ['temporarily_unavailable']],
]);

const issuanceErrors = new Map([
  ...commonOAuthErrors,
  [400, ['invalid_request', 'invalid_client']],
]);
const tokenErrors = new Map([
  ...commonOAuthErrors,
  [400, ['invalid_request', 'invalid_client', 'unsupported_grant_type', 'invalid_grant',
    'expired_token', 'access_denied', 'authorization_pending', 'slow_down']],
]);

const resourceErrors = new Map<number, readonly string[]>([
  ...ordinaryErrors,
  [401, ['invalid_token']],
  [403, ['insufficient_scope']],
]);

function oauthError(peer: PeerResponse, errors: ReadonlyMap<number, readonly string[]>) {
  cached(peer.headers);
  const value = peerJson(peer.text);
  if (!exact(value, ['error']) || typeof value.error !== 'string' ||
      !errors.get(peer.status)?.includes(value.error) ||
      (peer.status === 405 && peer.headers.get('allow') !== 'POST')) throw new Fault(502);
  if (value.error === 'authorization_pending') return 'pending';
  if (value.error === 'slow_down') return 'slow_down';
  throw new Error(value.error);
}

export async function runDevice(
  signal: AbortSignal, env = process.env, send = outbound, output: Pick<Console, 'log' | 'error'> = console,
): Promise<void> {
  const end = performance.now() + 12000;
  const auth = new URL(origin(env.AUTH_ORIGIN));
  const resource = new URL(origin(env.RESOURCE_ORIGIN));
  const port = (url: URL) => Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  if (auth.origin === resource.origin || port(auth) === port(resource)) throw new Error('Expected distinct origins and ports');

  function post(path: string, values: Record<string, string>, statuses: readonly number[]) {
    const body = Object.entries(values).map(([key, value]) => encodeURIComponent(key) + '=' + encodeURIComponent(value)).join('&');
    return send(new URL(path, auth), {method: 'POST', body,
      headers: {'Content-Type': FORM, 'Content-Length': String(Buffer.byteLength(body))},
      end, signal, statuses});
  }
  const issued = await post('/device_authorization', {client_id: CLIENT, scope: SCOPE},
    [200, ...issuanceErrors.keys()]);
  if (issued.status !== 200) oauthError(issued, issuanceErrors);
  cached(issued.headers);
  const grant = grantFrom(issued.text, auth.origin);
  signal.throwIfAborted();
  if (performance.now() >= end) throw new Error('Device deadline');
  output.error(grant.code + ' ' + grant.uri);
  const {token, claims} = await schedule<ReturnType<typeof readToken>>(grant.interval, end, signal, async () => {
    let peer: PeerResponse;
    try {
      peer = await post('/token', {client_id: CLIENT, grant_type: GRANT_TYPE, device_code: grant.device}, [200, ...tokenErrors.keys()]);
    } catch (error) {
      if (error instanceof Fault && error.status === 504 && !signal.aborted && performance.now() < end) {
        return {retry: 'timeout'};
      }
      throw error;
    }
    if (peer.status === 200) return {value: readToken(peer)};
    return {retry: oauthError(peer, tokenErrors)};
  });
  const result = await send(new URL('/value', resource), {
    method: 'GET', headers: {Authorization: 'Bearer ' + token}, end, signal, statuses: [200, ...resourceErrors.keys()],
  });
  if (result.status !== 200) {
    signal.throwIfAborted();
    throw ordinaryError(result, resourceErrors, 'GET');
  }
  // Outbound checks the deadline at framed EOF before joining its handles.
  const value = peerJson(result.text);
  if (!exact(value, ['value']) || value.value !== 'authorized') throw new Fault(502);
  if (signal.aborted || !liveClaimsAt(claims, nowSeconds())) throw new Error('Access denied');
  output.log(JSON.stringify(value));
}

if (import.meta.main) {
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.on('SIGTERM', stop).on('SIGINT', stop);
  try { await runDevice(abort.signal); } catch {
    console.error('authorization_failed');
    process.exitCode = 1;
  } finally {
    process.off('SIGTERM', stop).off('SIGINT', stop);
  }
}
