import { constants } from 'node:crypto';
import { Server } from 'node:https';
import { TLSSocket } from 'node:tls';
import { credentials, type Credentials } from './certificate.mts';
import { failure, Fault, rotation, type Route } from './contract.mts';
import { authorize, initial, rotate, type Pins } from './policy.mts';
import { configuredPort, service } from './transport.mts';

export interface ProviderConfig {
  readonly credentials: Credentials;
  readonly controls: boolean;
  readonly overlap?: number;
  readonly clock?: () => number;
}

interface PeerIdentity {
  readonly authorized: boolean;
  isSessionReused(): boolean;
  getPeerX509Certificate(): { readonly fingerprint256: string } | undefined;
}

export function admitProviderRequest(pins: Pins, peer: PeerIdentity | undefined, clock: () => number,
  route: Route, body: unknown): void {
  const fingerprint = peer?.authorized && !peer.isSessionReused()
    ? peer.getPeerX509Certificate()?.fingerprint256
    : undefined;
  if (fingerprint === undefined || !authorize(pins, fingerprint, clock)) throw new Fault(403, 'client_pin_denied');
  if (route === '/rotate') rotation(body);
}

export function createProvider(config: ProviderConfig) {
  const { ca, old, loadNext } = config.credentials;
  const clock = config.clock ?? (() => performance.now());
  const overlapMs = config.overlap ?? 1000;
  if (!Number.isInteger(overlapMs) || overlapMs < 100 || overlapMs > 5000) {
    throw new RangeError('Invalid OVERLAP_MS');
  }
  const secureOptions = { ca, minVersion: 'TLSv1.3' as const, secureOptions: constants.SSL_OP_NO_TICKET };
  const oldState = Object.freeze({ pins: initial(old.client.pin), serverPin: old.server.pin });
  let state = oldState;

  function status() {
    const { pins, serverPin } = state;
    const overlap = pins.cutoff === undefined ? 'pending' : clock() < pins.cutoff ? 'open' : 'closed';
    return {
      status: 200,
      body: {
        generation: pins.generation, serverFingerprint: serverPin,
        clientFingerprint: pins.next ?? pins.old, overlap,
      },
    };
  }

  const runtime = service({
    controls: config.controls,
    tls: { ...secureOptions, cert: old.server.cert, key: old.server.key, requestCert: true, rejectUnauthorized: true },
  }, (route, req, _signal, body) => {
    const tls = req.socket;
    admitProviderRequest(state.pins, tls instanceof TLSSocket ? tls : undefined, clock, route, body);
    if (route === '/health') return { status: 200, body: { ok: true } };
    if (route === '/value') return { status: 200, body: { value: 'certificate-rotation' } };
    if (route === '/status' || state.pins.generation === 'new') return status();

    try {
      const candidate = loadNext();
      const { server } = runtime;
      if (candidate.server.pin === oldState.serverPin || candidate.client.pin === oldState.pins.old ||
          !(server instanceof Server)) {
        return failure(409, 'invalid_generation');
      }
      // Install, recheck, and publish synchronously. If the install crosses
      // expiry, restore from the captured old credentials before serving again.
      const pins = rotate(state.pins, candidate.client.pin, clock, overlapMs, {
        assertCurrent: candidate.assertCurrent,
        install() {
          server.setSecureContext({ ...secureOptions, cert: candidate.server.cert, key: candidate.server.key });
          return () => server.setSecureContext({ ...secureOptions, cert: old.server.cert, key: old.server.key });
        },
      });
      state = Object.freeze({ pins, serverPin: candidate.server.pin });
    } catch {
      return failure(409, 'invalid_generation');
    }
    return status();
  });

  return runtime;
}

if (import.meta.main) {
  try {
    const manifest = process.env.PKI_MANIFEST;
    const overlap = process.env.OVERLAP_MS ?? '1000';
    if (!manifest || !/^\d{3,4}$/.test(overlap)) throw new Error('Invalid configuration');
    const runtime = createProvider({
      credentials: credentials(manifest), controls: process.env.ROTATION_CONTROL === '1', overlap: Number(overlap),
    });
    await runtime.listen('provider', configuredPort(process.env));
  } catch {
    console.error('Provider startup failed. Check PORT, PKI_MANIFEST and OVERLAP_MS.');
    process.exitCode = 1;
  }
}
