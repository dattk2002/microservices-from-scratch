import { Fault } from './contract.mts'
import { configuredPort, forward, serve, storeOrigin } from './transport.mts'

if (import.meta.main) {
  const port = configuredPort(4101)
  const peer = storeOrigin(process.env.STORE_ORIGIN ?? 'http://127.0.0.1:3101')
  let active = 0
  await serve('gateway', port, async (call, signal) => {
    if (active >= 8) throw new Fault(503, 'busy')
    active++
    try {
      return await forward(peer, call, signal)
    } finally {
      active--
    }
  }, peer)
}
