import type { Value } from './checker.mts';
import { configuredPort, serve, valueReply } from './transport.mts';

if (import.meta.main) {
  let value: Value = 0;
  await serve('register', configuredPort(8103), call => {
    if (call.method === 'PUT') value = call.value;
    return valueReply(value);
  });
}
