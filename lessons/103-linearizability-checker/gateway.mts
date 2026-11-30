import type { Value } from './checker.mts';
import { Fault } from './contract.mts';
import { configuredPort, exchange, loopbackOrigin, serve, valueReply } from './transport.mts';

export async function startGateway(onDiscardedDetach?: (method: string) => void): Promise<void> {
  const mode = process.env.MODE ?? 'strong';
  if (mode !== 'strong' && mode !== 'stale') throw new Error('Invalid MODE');
  const peer = loopbackOrigin(process.env.STORE_ORIGIN ?? 'http://127.0.0.1:8103');
  let snapshot: Value | undefined;
  let active = 0;
  await serve('gateway', configuredPort(8203), async (call, signal) => {
    if (mode === 'stale' && call.method === 'GET' && snapshot !== undefined) return valueReply(snapshot);
    if (active >= 8) throw new Fault(503, 'busy');
    active++;
    try {
      const result = await exchange(peer, call, signal);
      if (result.kind !== 'ok') throw new Fault(502, 'upstream_failure');
      if (mode === 'stale' && call.method === 'GET') snapshot ??= result.value;
      return valueReply(result.value);
    } finally {
      active--;
    }
  }, peer, onDiscardedDetach);
}

if (import.meta.main) await startGateway();
