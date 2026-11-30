import { checkHistory } from './checker.mts';
import type { History, Operation } from './checker.mts';
import { Fault, parseHistory } from './contract.mts';
import { armDeadline, exchange, loopbackOrigin, PeerDisconnect } from './transport.mts';
import type { Call } from './transport.mts';

type Scenario = 'serial' | 'overlap' | 'write-read';
type Trace = { id: string; event: 'timeout' | 'disconnect' | 'protocol_error' | 'rejected' };

export async function experiment(origin: URL, scenario: Scenario, {
  now = () => performance.now(),
  send = exchange,
} = {}) {
  const expires = now() + 8000;
  const stop = new AbortController();
  const cancelDeadline = armDeadline(expires, () => stop.abort(), now);
  let sequence = 0;
  const recorded: Operation[] = [];
  const trace: Trace[] = [];

  async function observe(id: string, call: Call): Promise<void> {
    if (stop.signal.aborted || now() >= expires) return;
    const invocation = ++sequence;
    try {
      const result = await send(origin, call, stop.signal, 'gateway', expires);
      if (stop.signal.aborted || now() >= expires) throw new Fault(504, 'timeout');
      const response = ++sequence;
      if (result.kind === 'busy') {
        trace.push({ id, event: 'rejected' });
        return;
      }
      recorded.push({
        id, invocation, response, kind: call.method === 'GET' ? 'read' : 'write', value: result.value,
      });
      return;
    } catch (error) {
      trace.push({ id, event: stop.signal.aborted || now() >= expires
        || (error instanceof Fault && error.status === 504) ? 'timeout' : error instanceof PeerDisconnect ? 'disconnect' : 'protocol_error' });
    }
    recorded.push(call.method === 'PUT'
      ? { id, kind: 'write', invocation, response: null, value: call.value }
      : { id, kind: 'read', invocation, response: null, value: null });
  }

  try {
    const put: Call = { method: 'PUT', value: 1 };
    if (scenario === 'overlap') {
      // The fixture uses the first GET as an effect barrier and the second to release the PUT reply.
      await Promise.allSettled([
        observe('write', put),
        (async () => {
          await observe('read', { method: 'GET' });
          await observe('release', { method: 'GET' });
        })(),
      ]);
    } else {
      if (scenario === 'serial') await observe('prime', { method: 'GET' });
      await observe('write', put);
      await observe('read', { method: 'GET' });
    }
    recorded.sort((a, b) => a.invocation - b.invocation);
    const history: History | undefined = parseHistory(recorded);
    if (!history) throw new Error('Invalid recorded history');
    return { history, trace, ...checkHistory(history, { now, deadline: expires }) };
  } finally {
    cancelDeadline();
    stop.abort();
  }
}

if (import.meta.main) {
  const origin = loopbackOrigin(process.env.GATEWAY_ORIGIN ?? 'http://127.0.0.1:8203');
  const scenario = process.env.SCENARIO ?? 'serial';
  if (scenario !== 'serial' && scenario !== 'overlap' && scenario !== 'write-read') throw new Error('Invalid SCENARIO');
  console.log(JSON.stringify(await experiment(origin, scenario)));
}
