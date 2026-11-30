export interface Pins {
  readonly generation: 'old' | 'new';
  readonly old: string;
  readonly next?: string;
  readonly cutoff?: number;
}

export const initial = (old: string): Pins => Object.freeze({ generation: 'old', old });

export function rotate(state: Pins, next: string, clock: () => number, overlap = 1000,
  context?: { install: () => () => void; assertCurrent: () => void }): Pins {
  if (!Number.isInteger(overlap) || overlap < 100 || overlap > 5000) throw new RangeError('overlap');
  if (state.generation === 'new' || next === state.old || !next) return state;
  context?.assertCurrent();
  const rollback = context?.install();
  try {
    const cutoff = clock() + overlap;
    context?.assertCurrent();
    return Object.freeze({ generation: 'new', old: state.old, next, cutoff });
  } catch (error) {
    rollback?.();
    throw error;
  }
}

export function authorize(state: Pins, pin: string, clock: () => number): boolean {
  if (state.generation === 'new' && pin === state.next) return true;
  return pin === state.old && (state.cutoff === undefined || clock() < state.cutoff);
}
