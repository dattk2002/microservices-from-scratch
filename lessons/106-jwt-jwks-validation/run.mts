import { SCOPE, exact, json as parseJson, nowSeconds, origin } from './contract.mts';
import { parseAccess } from './jose.mts';
import { deadline, Fault, outbound } from './transport.mts';

function json(text: string): unknown {
  try { return parseJson(text); }
  catch { throw new Fault(502); }
}

export function readIssuedToken(text: string, headers: ReadonlyMap<string, string>, now: number): string {
  const token = json(text);
  if (!exact(token, ['access_token', 'token_type', 'expires_in', 'scope']) ||
      typeof token.access_token !== 'string' || token.token_type !== 'Bearer' || token.scope !== SCOPE ||
      typeof token.expires_in !== 'number' || !Number.isSafeInteger(token.expires_in) ||
      token.expires_in < 2 || token.expires_in > 30 ||
      headers.get('cache-control') !== 'no-store' || headers.get('pragma') !== 'no-cache') throw new Fault(502);
  const parsed = parseAccess(token.access_token, now);
  if (!parsed || (parsed.kid !== 'old' && parsed.kid !== 'new') ||
      parsed.claims.scope !== SCOPE || token.expires_in !== parsed.claims.exp - parsed.claims.iat) {
    throw new Fault(502);
  }
  return token.access_token;
}

async function run(signal: AbortSignal): Promise<void> {
  const issuer = new URL(origin(process.env.ISSUER_ORIGIN));
  const resource = new URL(origin(process.env.RESOURCE_ORIGIN));
  if (issuer.origin === resource.origin ||
      Number(issuer.port || (issuer.protocol === 'https:' ? 443 : 80)) ===
      Number(resource.port || (resource.protocol === 'https:' ? 443 : 80))) throw new Error('Expected distinct ports');
  const end = deadline();
  const peer = await outbound(new URL('/issue', issuer), {
    method: 'POST', headers: {'Content-Type': 'application/json;charset=utf-8', 'Content-Length': '2'},
    body: '{}', end, signal, statuses: [200],
  });
  const token = readIssuedToken(peer.text, peer.headers, nowSeconds());
  const result = await outbound(new URL('/value', resource), {
    method: 'GET', headers: {Authorization: 'Bearer ' + token}, end, signal, statuses: [200],
  });
  const value = json(result.text);
  if (!exact(value, ['value']) || value.value !== 'authorized') throw new Fault(502);
  signal.throwIfAborted();
  console.log(JSON.stringify(value));
}

if (import.meta.main) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try { await run(controller.signal); } catch {
    console.error('authorization_failed');
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
