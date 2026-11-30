import { types } from 'node:util';
import type { History, Operation, Value } from './checker.mts';

export const wireLimit = 8192;
export const jsonMedia = 'application/json;charset=utf-8';

export class Fault extends Error {
  readonly status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

export function exact(raw: unknown, keys: readonly string[]): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !types.isProxy(raw) && !Array.isArray(raw)
    && Reflect.ownKeys(raw).length === keys.length
    && keys.every(key => {
      const descriptor = Object.getOwnPropertyDescriptor(raw, key);
      return descriptor !== undefined && Object.hasOwn(descriptor, 'value');
    });
}

export function isValue(raw: unknown): raw is Value {
  return raw === 0 || raw === 1 || raw === 2 || raw === 3;
}

export function parseWireValue(bytes: Buffer): Value | undefined {
  const raw = decodeJson(bytes);
  if (!exact(raw, ['value']) || !isValue(raw.value)) return;

  // The validated envelope contains one quoted key and one number. Skip the
  // whole key, including escapes, to recover the original numeric lexeme.
  const match = /"(?:[^"\\]|\\.)*"[ \t\r\n]*:[ \t\r\n]*(-?)([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?/u.exec(bytes.toString('utf8'));
  if (!match) return;
  const [, sign, whole = '', fraction = '', exponent = '0'] = match;
  const digits = (whole + fraction).replace(/^0+/, '');
  if (digits === '') return 0;
  if (sign === '-') return;

  const significant = digits.replace(/0+$/, '');
  // A nonzero value in range has one significant digit and scale zero.
  // Even a very long exponent cannot equal the bounded scale adjustment.
  const scale = Number(exponent) - fraction.length + (digits.length - significant.length);
  if (scale === 0 && significant === String(raw.value)) return raw.value;
}

export function envelope(code: string) {
  return { error: { code, message: code } };
}

export function matchesError(raw: unknown, code: string): boolean {
  return exact(raw, ['error']) && exact(raw.error, ['code', 'message'])
    && raw.error.code === code && raw.error.message === code;
}

function sequence(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0;
}

export function parseHistory(raw: unknown): History | undefined {
  if (types.isProxy(raw) || !Array.isArray(raw)) return;
  const length = raw.length;
  if (!Number.isInteger(length) || length < 0 || length > 10) return;
  const history: Operation[] = [];
  const ids = new Set<string>();
  const events = new Set<number>();
  for (let index = 0; index < length; index++) {
    const entry = Object.getOwnPropertyDescriptor(raw, index);
    if (!entry || !Object.hasOwn(entry, 'value')) return;
    const item: unknown = entry.value;
    if (!exact(item, ['id', 'kind', 'invocation', 'response', 'value'])) return;
    const { id, kind, invocation, response, value } = item;
    if (typeof id !== 'string' || id.length === 0 || ids.has(id)
      || (kind !== 'read' && kind !== 'write') || !sequence(invocation) || events.has(invocation)) return;
    ids.add(id);
    events.add(invocation);
    if (response === null) {
      if (kind === 'read' && value === null) history.push({ id, kind, invocation, response, value });
      else if (kind === 'write' && isValue(value)) history.push({ id, kind, invocation, response, value });
      else return;
    } else {
      if (!sequence(response) || response <= invocation || events.has(response) || !isValue(value)) return;
      events.add(response);
      history.push({ id, kind, invocation, response, value });
    }
  }
  return history;
}

export function decodeJson(bytes: Buffer): unknown {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const result: unknown = JSON.parse(text);
    // After syntax validation, inspect decoded property names per object scope.
    const scopes: (Set<string> | null)[] = [];
    for (const [token, quoted, colon] of text.matchAll(/("(?:[^"\\]|\\.)*")([ \t\r\n]*:)?|[{}\[\]]/gu)) {
      if (token === '{') scopes.push(new Set());
      else if (token === '[') scopes.push(null);
      else if (token === '}' || token === ']') scopes.pop();
      else if (quoted !== undefined && colon !== undefined) {
        const key: unknown = JSON.parse(quoted);
        const seen = scopes.at(-1);
        if (typeof key !== 'string' || !seen || seen.has(key)) throw new Error('duplicate member');
        seen.add(key);
      }
    }
    return result;
  } catch {
    throw new Fault(400, 'invalid_json');
  }
}
