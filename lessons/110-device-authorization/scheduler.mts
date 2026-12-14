import { setTimeout as delay } from 'node:timers/promises';

export type Retry = 'pending' | 'slow_down' | 'timeout';

export function nextInterval(previousMs: number, outcome: Retry): number {
  if (outcome === 'slow_down') return previousMs + 5000;
  if (outcome === 'timeout') return previousMs * 2;
  return previousMs;
}

export function initialInterval(seconds = 5): number {
  return seconds * 1000;
}

export interface Clock {
  now(): number;
  wait(ms: number, signal: AbortSignal): Promise<void>;
}

export const monotonic: Clock = {
  now: () => performance.now(),
  wait: (ms, signal) => delay(Math.ceil(ms), undefined, {signal}),
};

export async function schedule<T>(
  interval: number, end: number, signal: AbortSignal,
  attempt: () => Promise<{retry: Retry} | {value: T}>, clock = monotonic,
): Promise<T> {
  for (let count = 0; count < 5; count++) {
    const due = clock.now() + interval;
    while (clock.now() < Math.min(due, end)) {
      signal.throwIfAborted();
      await clock.wait(Math.min(due, end) - clock.now(), signal);
    }
    signal.throwIfAborted();
    if (clock.now() >= end) throw new Error('Device deadline');
    const result = await attempt();
    signal.throwIfAborted();
    if (clock.now() >= end) throw new Error('Device deadline');
    if ('value' in result) return result.value;
    interval = nextInterval(interval, result.retry);
  }
  throw new Error('Poll limit');
}
