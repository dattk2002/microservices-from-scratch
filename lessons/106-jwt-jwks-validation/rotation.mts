import { validClock } from './contract.mts';

export type RotationAction = 'publish-new' | 'sign-new' | 'retire-old';
export interface RotationState {
  active: 'old' | 'new';
  published: readonly ('old' | 'new')[];
  maxOldExp: number;
}
export function transition(state: RotationState, action: RotationAction, nowSec: number): RotationState {
  if (!validClock(nowSec)) throw new Error('Invalid clock');
  switch (action) {
    case 'publish-new':
      return state.active === 'new' || state.published.includes('new')
        ? state : { ...state, published: ['old', 'new'] };
    case 'sign-new':
      if (!state.published.includes('new')) throw new Error('New key must be published first');
      return state.active === 'new' ? state : { ...state, active: 'new' };
    case 'retire-old':
      if (!state.published.includes('old')) return state;
      if (state.active !== 'new' || nowSec < state.maxOldExp) throw new Error('Old key is still needed');
      return { ...state, published: ['new'] };
  }
}
