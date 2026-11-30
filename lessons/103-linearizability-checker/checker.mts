import { parseHistory } from './contract.mts';

export type Value = 0 | 1 | 2 | 3;
export type Operation =
  | { readonly id: string; readonly kind: 'read'; readonly invocation: number; readonly response: null; readonly value: null }
  | { readonly id: string; readonly kind: 'read' | 'write'; readonly invocation: number; readonly response: number; readonly value: Value }
  | { readonly id: string; readonly kind: 'write'; readonly invocation: number; readonly response: null; readonly value: Value };
export type History = readonly Operation[];
export interface CheckOptions {
  now?: () => number;
  deadline?: number;
  maxSteps?: number;
}
export type CheckResult =
  | { verdict: 'linearizable'; witness: string[]; explored: number }
  | { verdict: 'violation' | 'inconclusive'; witness: null; explored: number };

/** Throws TypeError for invalid history before searching. */
export function checkHistory(input: History, options: CheckOptions = {}): CheckResult {
  const now = options.now ?? (() => performance.now());
  const hardDeadline = now() + 500;
  const history = parseHistory(input);
  if (!history) throw new TypeError('Invalid history');
  const requestedDeadline = options.deadline ?? Infinity;
  const expires = Number.isNaN(requestedDeadline) ? hardDeadline : Math.min(hardDeadline, requestedDeadline);
  const requestedSteps = options.maxSteps ?? 50_000;
  const maxSteps = !Number.isNaN(requestedSteps)
    ? Math.max(0, Math.min(50_000, Math.floor(requestedSteps))) : 0;
  const operations = history.filter(op => op.kind === 'write' || op.response !== null);
  let required = 0;
  const entries = operations.map((op, i) => {
    const bit = 1 << i;
    if (op.response !== null) required |= bit;
    const before = operations.reduce((mask, prev, j) => (
      prev.response !== null && prev.response < op.invocation ? mask | (1 << j) : mask
    ), 0);
    return { op, bit, before };
  });
  const failed = new Set<number>();
  const witness: string[] = [];
  let explored = 0;

  function search(used: number, value: Value): 'found' | 'exhausted' | 'limited' {
    if (now() >= expires) return 'limited';
    const key = (used << 2) | value;
    if (failed.has(key)) return 'exhausted';
    if (explored >= maxSteps) return 'limited';
    explored++;
    if ((used & required) === required) return 'found';
    for (const { op, bit, before } of entries) {
      if ((used & bit) || (used & before) !== before) continue;
      if (op.kind === 'read' && op.value !== value) continue;
      witness.push(op.id);
      const outcome = search(used | bit, op.kind === 'write' ? op.value : value);
      if (outcome !== 'exhausted') return outcome;
      witness.pop();
    }
    failed.add(key);
    return 'exhausted';
  }

  const outcome = search(0, 0);
  if (now() >= expires || outcome === 'limited') return { verdict: 'inconclusive', witness: null, explored };
  if (outcome === 'found') return { verdict: 'linearizable', witness, explored };
  return { verdict: 'violation', witness: null, explored };
}
