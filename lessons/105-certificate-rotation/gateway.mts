import { credentials, type Credentials, type Leaf } from './certificate.mts';
import { failure, rotation } from './contract.mts';
import { configuredPort, forward, providerOrigin, service, tlsOptions } from './transport.mts';

export interface GatewayConfig {
  readonly credentials: Credentials;
  readonly controls: boolean;
  readonly origin: string;
}

export function createGateway(config: GatewayConfig) {
  const origin = providerOrigin(config.origin);
  const { old, ca, loadNext } = config.credentials;
  let active: Readonly<{ generation: 'old' | 'new'; client: Leaf }> =
    Object.freeze({ generation: 'old', client: old.client });
  let inFlight = 0;

  function status() {
    return { status: 200, body: { generation: active.generation, clientFingerprint: active.client.pin } };
  }

  return service({ controls: config.controls, origin }, async (route, _req, signal, body) => {
    if (route === '/health') return { status: 200, body: { ok: true } };
    if (route === '/status') return status();
    if (route === '/rotate') {
      rotation(body);
      if (active.generation === 'new') return status();
      try {
        const candidate = loadNext();
        if (candidate.client.pin === old.client.pin || candidate.server.pin === old.server.pin) {
          return failure(409, 'invalid_generation');
        }
        candidate.assertCurrent();
        active = Object.freeze({ generation: 'new', client: candidate.client });
        return status();
      } catch {
        return failure(409, 'invalid_generation');
      }
    }

    if (inFlight >= 8) return failure(503, 'busy');
    inFlight++;
    const { cert, key } = active.client;
    try {
      return await forward(origin, tlsOptions(ca, cert, key), signal);
    } finally {
      inFlight--;
    }
  });
}

if (import.meta.main) {
  try {
    const manifest = process.env.PKI_MANIFEST;
    const origin = process.env.PROVIDER_ORIGIN;
    if (!manifest || !origin) throw new Error('Invalid configuration');
    const runtime = createGateway({
      credentials: credentials(manifest), controls: process.env.ROTATION_CONTROL === '1', origin,
    });
    await runtime.listen('gateway', configuredPort(process.env));
  } catch {
    console.error('Gateway startup failed. Check PORT, PKI_MANIFEST and PROVIDER_ORIGIN.');
    process.exitCode = 1;
  }
}
