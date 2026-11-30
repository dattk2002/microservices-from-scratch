import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const randomId = () => randomBytes(32).toString('base64url');
export const challenge = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');
export const validVerifier = (value: string) => /^[A-Za-z0-9._~-]{43,128}$/.test(value);
export function canonical(value: string, length?: number): boolean {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return false;
  const bytes = Buffer.from(value, 'base64url');
  return (length === undefined || bytes.length === length) && bytes.toString('base64url') === value;
}
export function matches(proof: string, expected: string): boolean {
  return validVerifier(proof) && canonical(expected, 32) &&
    timingSafeEqual(Buffer.from(challenge(proof), 'base64url'), Buffer.from(expected, 'base64url'));
}

export class Store<T> {
  private readonly clock: () => number;
  private readonly entries = new Map<string, {value: T; until: number}>();

  constructor(clock: () => number = () => performance.now()) { this.clock = clock; }

  put(value: T): string | undefined {
    const now = this.clock();
    for (const [key, entry] of this.entries) if (entry.until <= now) this.entries.delete(key);
    if (this.entries.size >= 8) return undefined;
    let key = randomId();
    while (this.entries.has(key)) key = randomId();
    this.entries.set(key, {value, until: now + 30_000});
    return key;
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.until <= this.clock()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  take(key: string): T | undefined {
    const value = this.get(key);
    this.entries.delete(key);
    return value;
  }
}
