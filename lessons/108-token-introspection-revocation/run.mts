import { RPC_MS, SCOPE, TTL, canonical, exact, json as parseJson, origin } from './contract.mts';
import { Fault, outbound } from './transport.mts';

function json(text: string): unknown {
  try { return parseJson(text); }
  catch { throw new Fault(502); }
}

export function readIssuedToken(text: string, headers: ReadonlyMap<string, string>): string {
  const reply = json(text);
  if (!exact(reply, ['access_token', 'token_type', 'expires_in', 'scope']) ||
      typeof reply.access_token !== 'string' || !canonical(reply.access_token, 32) ||
      reply.token_type !== 'Bearer' || reply.scope !== SCOPE || reply.expires_in !== TTL ||
      headers.get('cache-control') !== 'no-store' || headers.get('pragma') !== 'no-cache') {
    throw new Fault(502);
  }
  return reply.access_token;
}

export function authorizedOutput(text: string, signal: AbortSignal): string {
  const value = json(text);
  if (!exact(value, ['value']) || value.value !== 'authorized') throw new Fault(502);
  signal.throwIfAborted();
  return JSON.stringify(value);
}

async function run(signal: AbortSignal): Promise<void> {
  const auth = new URL(origin(process.env.AUTH_ORIGIN));
  const resource = new URL(origin(process.env.RESOURCE_ORIGIN));
  const port = (url: URL) => Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  if (port(auth) === port(resource)) throw new Error('Expected distinct ports');
  const end = performance.now() + RPC_MS;
  const issued = await outbound(new URL('/issue', auth), {
    method: 'POST', body: '{}', headers: {'Content-Type': 'application/json;charset=utf-8', 'Content-Length': '2'},
    signal, end, statuses: [200],
  });
  const token = readIssuedToken(issued.text, issued.headers);
  const result = await outbound(new URL('/value', resource), {
    method: 'GET', headers: {Authorization: 'Bearer ' + token}, end, signal, statuses: [200],
  });
  console.log(authorizedOutput(result.text, signal));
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
