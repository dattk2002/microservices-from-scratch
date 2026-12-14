export interface Grant {
  state: 'pending' | 'approved' | 'denied' | 'consumed';
  expiresAt: number;
  nextPoll: number;
  interval: number;
}
export type Decision = 'approve' | 'deny';
export type DecisionResult = 'recorded' | 'invalid_decision' | 'invalid_user_code';
export type PollResult =
  | {outcome: 'invalid_grant' | 'expired_token' | 'access_denied' | 'mint'}
  | {outcome: 'slow_down' | 'authorization_pending'; interval: number; nextPoll: number};

export function decide(record: Grant | undefined, decision: 'approve' | 'deny', wallMs: number): DecisionResult {
  if (!record) return 'invalid_user_code';
  const desired = decision === 'approve' ? 'approved' : 'denied';
  if (wallMs >= record.expiresAt || (record.state !== 'pending' && record.state !== desired)) {
    return 'invalid_decision';
  }
  return 'recorded';
}

export function poll(record: Grant | undefined, wallMs: number): PollResult {
  if (!record || record.state === 'consumed') return {outcome: 'invalid_grant'};
  if (wallMs >= record.expiresAt) return {outcome: 'expired_token'};
  if (record.state === 'denied') return {outcome: 'access_denied'};
  if (wallMs < record.nextPoll) {
    const interval = record.interval + 5000;
    return {outcome: 'slow_down', interval, nextPoll: wallMs + interval};
  }
  if (record.state === 'approved') return {outcome: 'mint'};
  return {outcome: 'authorization_pending', interval: record.interval, nextPoll: wallMs + record.interval};
}
