import { authorized } from './client.mts';
import { CLIENT, SCOPE, fields, peers } from './contract.mts';
import { canonical } from './pkce.mts';
import { outbound } from './transport.mts';

export function redirect(location: string, target: string, callback: string, state?: string): URL {
  const url = new URL(location);
  if (url.origin + url.pathname !== target || url.href !== location || url.username || url.password ||
      url.hash || !url.search || location.includes('#')) throw new Error('Unexpected redirect destination');
  const query = url.search.slice(1);
  if (state === undefined) {
    const args = fields(query, ['response_type', 'client_id', 'redirect_uri', 'scope', 'state', 'code_challenge', 'code_challenge_method']);
    if (!args || args.get('response_type') !== 'code' || args.get('client_id') !== CLIENT ||
        args.get('redirect_uri') !== callback || args.get('scope') !== SCOPE ||
        args.get('code_challenge_method') !== 'S256' || !canonical(args.get('state') ?? '', 32) ||
        !canonical(args.get('code_challenge') ?? '', 32)) throw new Error('Unexpected redirect query');
  } else {
    const args = fields(query, ['code', 'state']);
    if (!args || args.get('state') !== state || !canonical(state, 32) ||
        !canonical(args.get('code') ?? '', 32)) throw new Error('Unexpected redirect query');
  }
  return url;
}

export async function run(config: ReturnType<typeof peers>, signal: AbortSignal): Promise<void> {
  const end = performance.now() + 3000;
  const callback = config.client + '/callback';
  async function follow(from: URL, target: string, state?: string): Promise<URL> {
    const peer = await outbound(from, {method: 'GET', signal, end, statuses: [302]});
    const location = peer.headers.get('location');
    if (!location || peer.text !== '') throw new Error('Unexpected redirect');
    return redirect(location, target, callback, state);
  }
  const authorize = await follow(new URL('/start', config.client), config.auth + '/authorize');
  const destination = await follow(authorize, callback, authorize.searchParams.get('state') ?? '');
  const peer = await outbound(destination, {method: 'GET', signal, end, statuses: [200]});
  if (!authorized(peer) || performance.now() >= end) throw new Error('Authorization failed');
}

if (import.meta.main) {
  try {
    await run(peers(), AbortSignal.timeout(3000));
    console.log(JSON.stringify({value: 'authorized'}));
  } catch {
    console.error('authorization_failed');
    process.exitCode = 1;
  }
}
