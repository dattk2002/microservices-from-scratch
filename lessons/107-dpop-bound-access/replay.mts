export class ValidationClock {
  #maximum = 0;

  observe(wallSec: number): number {
    this.#maximum = Math.max(this.#maximum, wallSec);
    return this.#maximum;
  }
}

export class ReplayTable {
  #entries = new Map<string, number>();

  // Called synchronously after validation, with a live proof and the same clock.
  claim(thumbprint: string, jti: string, expiresSec: number, nowSec: number): 'replay' | 'full' | 'claimed' {
    for (const [key, expires] of this.#entries) {
      if (expires <= nowSec) this.#entries.delete(key);
    }
    const key = JSON.stringify([thumbprint, jti]);
    if (this.#entries.has(key)) return 'replay';
    if (this.#entries.size >= 16) return 'full';
    this.#entries.set(key, expiresSec);
    return 'claimed';
  }
}
