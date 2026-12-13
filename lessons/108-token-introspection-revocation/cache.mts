import { RPC_MS, nowSeconds } from './contract.mts';

export type CacheEntry = {deadline: number; exp: number};
export function usable(entry: CacheEntry, monoMs: number, wallSec: number): boolean {
  return monoMs < entry.deadline && wallSec < entry.exp;
}

export function createCache(windowMs: 0 | 200, clock = {mono: () => performance.now(), wall: nowSeconds}) {
  const entries = new Map<string, CacheEntry>();
  return {
    get(digest: string, monoMs: number, wallSec: number) {
      const entry = entries.get(digest);
      if (!entry) return;
      entries.delete(digest);
      if (!usable(entry, monoMs, wallSec)) return;
      entries.set(digest, entry);
      return entry;
    },
    publish(digest: string, exp: number, dispatch: number) {
      const entry = {deadline: dispatch + RPC_MS, exp};
      const previous = entries.get(digest);
      const wallSec = clock.wall();
      if (!usable(entry, clock.mono(), wallSec)) return false;
      if (windowMs === 0) return true;
      if (previous && previous.deadline > entry.deadline) return true;
      entries.delete(digest);
      entries.set(digest, entry);
      const oldest = entries.keys().next().value;
      if (entries.size > 8 && oldest !== undefined) entries.delete(oldest);
      return true;
    },
  };
}
