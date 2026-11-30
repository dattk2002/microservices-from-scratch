export const CLIENT = 'demo-client';
export const SUBJECT = 'demo-user';
export const SCOPE = 'read:value';
export const LIMIT = 8192;

export function origin(raw: string | undefined): string {
  const url = new URL(raw ?? '');
  if (!['http:', 'https:'].includes(url.protocol) ||
      !['127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password ||
      url.pathname !== '/' || url.href !== url.origin + '/') throw new Error('Expected loopback origin');
  return url.origin;
}

export function peers(): {auth: string; client: string; resource: string} {
  const auth = origin(process.env.AUTH_ORIGIN);
  const client = origin(process.env.CLIENT_ORIGIN);
  const resource = origin(process.env.RESOURCE_ORIGIN);
  if (new Set([auth, client, resource]).size !== 3) throw new Error('Origins must be distinct');
  return {auth, client, resource};
}

export function fields<const K extends string>(raw: string, keys: readonly K[]): Map<string, string> | undefined {
  const values = new Map<string, string>();
  try {
    for (const assignment of raw.split('&')) {
      const split = assignment.indexOf('=');
      if (split < 1) return undefined;
      const key = decodeURIComponent(assignment.slice(0, split).replaceAll('+', ' '));
      const value = decodeURIComponent(assignment.slice(split + 1).replaceAll('+', ' '));
      if (values.has(key)) return undefined;
      values.set(key, value);
    }
  } catch {
    return undefined;
  }
  return keys.length === values.size && keys.every(key => values.has(key)) ? values : undefined;
}

export const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function utf8(bytes: Buffer): string {
  return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
}

export function json(input: string): unknown {
  const value: unknown = JSON.parse(input);
  // The native parser validates syntax. Scan tokens to detect duplicate decoded object keys.
  const stack: Array<Set<string> | null> = [];
  for (const match of input.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g)) {
    const token = match[0];
    if (token === '{') stack.push(new Set());
    else if (token === '[') stack.push(null);
    else if (token === '}' || token === ']') stack.pop();
    else if (/^\s*:/.test(input.slice(match.index + token.length))) {
      const keys = stack.at(-1);
      const key: unknown = JSON.parse(token);
      if (!keys || typeof key !== 'string' || keys.has(key)) throw new Error('duplicate JSON key');
      keys.add(key);
    }
  }
  return value;
}

export const trimOws = (value: string): string => value.replace(/^[ \t]+|[ \t]+$/g, '');

export function media(value: string | undefined, type: string, requireUtf8 = false): boolean {
  if (!value) return false;
  const [kind, charset, ...extra] = value.toLowerCase().split(';');
  return trimOws(kind ?? '') === type && extra.length === 0 &&
    (charset === undefined ? !requireUtf8 : /^charset[ \t]*=[ \t]*(?:utf-8|"utf-8")$/.test(trimOws(charset)));
}
