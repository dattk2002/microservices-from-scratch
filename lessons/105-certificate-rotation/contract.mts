export const limit = 8192;
export const media = 'application/json;charset=utf-8';

export class Fault extends Error {
  readonly status: number;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

export function exact(input: unknown, keys: readonly string[]): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input) &&
    Object.keys(input).length === keys.length && keys.every(key => Object.hasOwn(input, key));
}

export function decodeJSON(bytes: Buffer): unknown {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const result: unknown = JSON.parse(text);
    // Syntax is already checked. Inspect decoded member names per container.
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

export function rotation(input: unknown): void {
  if (!exact(input, ['generation']) || typeof input.generation !== 'string') {
    throw new Fault(400, 'invalid_body');
  }
  if (input.generation !== 'new') throw new Fault(409, 'invalid_generation');
}

export type Route = '/health' | '/value' | '/status' | '/rotate';
export interface Reply { status: number; body: unknown }

export function failure(status: number, code: string): Reply {
  return { status, body: { error: { code, message: code } } };
}

export function providerReply(status: number | undefined, body: unknown): Reply {
  if (status === 200 && exact(body, ['value']) && body.value === 'certificate-rotation') {
    return { status, body: { value: 'certificate-rotation' } };
  }
  if (status === 403 && exact(body, ['error']) && exact(body.error, ['code', 'message']) &&
      body.error.code === 'client_pin_denied' && body.error.message === 'client_pin_denied') {
    return failure(403, 'client_pin_denied');
  }
  throw new Fault(502, 'upstream_failure');
}
