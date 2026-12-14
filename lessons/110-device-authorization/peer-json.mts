import { exact, json } from './contract.mts';
import { Fault, type PeerResponse } from './transport.mts';

export function peerJson(text: string): unknown {
  try {
    return json(text);
  } catch {
    throw new Fault(502);
  }
}


export const ordinaryErrors = new Map<number, readonly string[]>([
  [400, ['invalid_request']],
  [404, ['not_found']],
  [405, ['method_not_allowed']],
  [408, ['timeout']],
  [413, ['payload_too_large']],
  [500, ['internal_error']],
]);

export function ordinaryError(
  peer: PeerResponse, errors: ReadonlyMap<number, readonly string[]>, method: 'GET' | 'POST',
): Error {
  const value = peerJson(peer.text);
  if (!exact(value, ['error']) || !exact(value.error, ['code', 'message']) ||
      typeof value.error.code !== 'string' || value.error.message !== value.error.code ||
      !errors.get(peer.status)?.includes(value.error.code)) throw new Fault(502);
  const {code} = value.error;
  if (peer.status === 405 && peer.headers.get('allow') !== method) throw new Fault(502);
  if ((peer.status === 401 || peer.status === 403) &&
      peer.headers.get('www-authenticate') !== 'Bearer error="' + code + '"') throw new Fault(502);
  return new Error(code);
}
