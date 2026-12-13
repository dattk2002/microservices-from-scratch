import { createHash } from 'node:crypto';
export const SUBJECT = 'demo-user';
export const SCOPE = 'read:value';
export const LIMIT = 8192;

export function origin(raw: string | undefined): string {
  const url = new URL(raw ?? '');
  if (url.port === '0' || !['http:', 'https:'].includes(url.protocol) ||
      !(url.hostname === '127.0.0.1') || url.username || url.password ||
      url.pathname !== '/' || url.href !== url.origin + '/') throw new Error('Expected loopback origin');
  return url.origin;
}

export const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return record(value) && Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function utf8(bytes: Buffer): string {
  return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
}

function safeIntegerLiteral(token: string): boolean {
  const [mantissa = '', exponent = '0'] = token.split(/[eE]/);
  const [whole = '', fraction = ''] = mantissa.split('.');
  const digits = (whole.replace(/^-/, '') + fraction).replace(/^0+/, '');
  if (!digits) return true;
  // Only trailing zeros can move to the fractional side without changing integrality.
  const trailingZeros = digits.length - digits.replace(/0+$/, '').length;
  const shift = Number(exponent) - fraction.length;
  return shift >= -trailingZeros && Number.isSafeInteger(Number(token));
}

export function json(input: string): unknown {
  const value: unknown = JSON.parse(input);
  // The native parser validates syntax. The lesson profile also requires unique
  // decoded object keys and exact safe integers for every numeric value.
  const stack: Array<Set<string> | null> = [];
  for (const match of input.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    const token = match[0];
    if (token === '{') stack.push(new Set());
    else if (token === '[') stack.push(null);
    else if (token === '}' || token === ']') stack.pop();
    else if (!token.startsWith('"')) {
      if (!safeIntegerLiteral(token)) throw new Error('Expected exact safe JSON integer');
    } else if (/^\s*:/.test(input.slice(match.index + token.length))) {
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

export const AUDIENCE = 'urn:lesson:108:resource';

export function canonical(value: unknown, size?: number): Buffer | undefined {
  if (typeof value !== 'string' || !value || /[^A-Za-z0-9_-]/.test(value)) return;
  const bytes = Buffer.from(value, 'base64url');
  if ((size === undefined || bytes.length === size) && bytes.toString('base64url') === value) return bytes;
}

export const validClock = (seconds: number): boolean => Number.isSafeInteger(seconds) && seconds >= 0;
export const nowSeconds = () => Math.floor(Date.now() / 1000);

export const CLIENT = 'demo-client';
export const RESOURCE = 'resource-demo';
export const RPC_MS = 200;
export const TTL = 30;
export const tokenHash = (token: string) => createHash('sha256').update(token, 'ascii').digest('hex');
export const validToken = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[^\x00-\x7f]/.test(value);

export function readForm(text: string): string {
  const fields = new Map<string, string>();
  const decode = (value: string) => decodeURIComponent(value.replace(/\+/g, ' '));
  for (const part of text.split('&')) {
    const i = part.indexOf('=');
    if (i < 0) throw new Error('Invalid form pair');
    const name = decode(part.slice(0, i));
    if ((name !== 'token' && name !== 'token_type_hint') || fields.has(name)) throw new Error('Invalid form field');
    fields.set(name, decode(part.slice(i + 1)));
  }
  const token = fields.get('token');
  if (!validToken(token)) throw new Error('Invalid token field');
  return token;
}

export function readIntrospection(text: string): {exp: number} | undefined {
  const data = json(text);
  if (exact(data, ['active']) && data.active === false) return;
  if (!exact(data, ['active', 'client_id', 'sub', 'scope', 'aud', 'exp']) || data.active !== true ||
      data.client_id !== CLIENT || data.sub !== SUBJECT || data.scope !== SCOPE || data.aud !== AUDIENCE ||
      typeof data.exp !== 'number' || !validClock(data.exp)) throw new Error('Invalid introspection reply');
  return {exp: data.exp};
}
