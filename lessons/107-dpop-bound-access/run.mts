import { SCOPE, exact, json, nowSeconds, origin } from './contract.mts';
import { verifyAccess } from './jose.mts';
import { basic, keyDirectory, loadClient } from './keys.mts';
import { makeProof, thumbprint, tokenHash } from './proof.mts';
import { deadline, Fault, installShutdown, outbound } from './transport.mts';

function peerJson(text: string): unknown {
  try {
    return json(text);
  } catch {
    throw new Fault(502);
  }
}

export async function run(authOrigin: string | undefined, resourceOrigin: string | undefined,
  client: ReturnType<typeof loadClient>, signal: AbortSignal, send = outbound) {
  const auth = new URL(origin(authOrigin));
  const resource = new URL(origin(resourceOrigin));
  const port = (url: URL) => Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  if (port(auth) === port(resource)) throw new Error('Expected distinct ports');
  const tokenUrl = new URL('/token', auth);
  const valueUrl = new URL('/value', resource);
  const body = 'grant_type=client_credentials';
  const end = deadline();
  const issued = await send(tokenUrl, {
    method: 'POST', body, end, signal, statuses: [200],
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
      'Content-Length': String(Buffer.byteLength(body)),
      Authorization: basic(client.secret),
      DPoP: makeProof({method: 'POST', url: tokenUrl.href}, client.proof, client.jwk, nowSeconds()),
    },
  });
  const token = peerJson(issued.text);
  if (!exact(token, ['access_token', 'token_type', 'expires_in', 'scope']) ||
      typeof token.access_token !== 'string' || token.token_type !== 'DPoP' || token.expires_in !== 30 ||
      token.scope !== SCOPE || issued.headers.get('cache-control') !== 'no-store' ||
      issued.headers.get('pragma') !== 'no-cache') throw new Fault(502);
  const claims = verifyAccess(token.access_token, client.issuer, nowSeconds());
  if (!claims || claims.scope !== SCOPE || claims.exp - claims.iat !== 30 || claims.jkt !== thumbprint(client.jwk)) {
    throw new Fault(502);
  }
  const valueResponse = await send(valueUrl, {
    method: 'GET', end, signal, statuses: [200],
    headers: {
      Authorization: 'DPoP ' + token.access_token,
      DPoP: makeProof({method: 'GET', url: valueUrl.href, ath: tokenHash(token.access_token)},
        client.proof, client.jwk, nowSeconds()),
    },
  });
  const value = peerJson(valueResponse.text);
  // Outbound checks the cutoff at framed EOF before joining local handles.
  if (!exact(value, ['value']) || value.value !== 'authorized') {
    throw new Fault(502);
  }
  signal.throwIfAborted();
  return value;
}

type ShutdownSignal = 'SIGINT' | 'SIGTERM';

export async function withShutdown(
  signals: {
    on(signal: ShutdownSignal, listener: () => void): void;
    off(signal: ShutdownSignal, listener: () => void): void;
  },
  work: (signal: AbortSignal) => Promise<void>,
) {
  const controller = new AbortController();
  const stop = installShutdown(signals, () => controller.abort());
  try {
    await work(controller.signal);
  } finally {
    signals.off('SIGINT', stop);
    signals.off('SIGTERM', stop);
  }
}

async function main(signal: AbortSignal) {
  const value = await run(process.env.AUTH_ORIGIN, process.env.RESOURCE_ORIGIN,
    loadClient(keyDirectory()), signal);
  console.log(JSON.stringify(value));
}

if (import.meta.main) {
  try { await withShutdown(process, main); } catch {
    console.error('authorization_failed');
    process.exitCode = 1;
  }
}
