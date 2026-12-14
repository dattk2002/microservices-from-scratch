export const SUBJECT = 'demo-user';
export const SCOPE = 'read:value';
export const LIMIT = 8192;
export const TOKEN_LIMIT = 4096;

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

export const ISSUER = 'urn:lesson:109:sts';
export const AUDIENCE = 'urn:lesson:109:resource';

export function canonical(value: unknown, size?: number): Buffer | undefined {
  if (typeof value !== 'string' || !value || /[^A-Za-z0-9_-]/.test(value)) return;
  const bytes = Buffer.from(value, 'base64url');
  if ((size === undefined || bytes.length === size) && bytes.toString('base64url') === value) return bytes;
}

export const validClock = (seconds: number): boolean => Number.isSafeInteger(seconds) && seconds >= 0;
export const nowSeconds = () => Math.floor(Date.now() / 1000);

export const FRONT = 'urn:lesson:109:front';
export const ACTOR = 'front-service';
export const GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
export const ACCESS_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
export const SUBJECT_SCOPE = 'read:value write:value';
export const ACTOR_SCOPE = 'actor:exchange';

export interface ExchangeRequest {
  audience: string;
  scope: string;
  client_id: string;
}

export interface ExchangeForm extends ExchangeRequest {
  grant_type: string;
  subject_token: string;
  subject_token_type: string;
  actor_token: string;
  actor_token_type: string;
  requested_token_type: string;
}

export function exchangeForm(subject: string, actor: string): ExchangeForm {
  return {
    grant_type: GRANT, subject_token: subject, subject_token_type: ACCESS_TYPE,
    actor_token: actor, actor_token_type: ACCESS_TYPE, requested_token_type: ACCESS_TYPE,
    audience: AUDIENCE, scope: SCOPE, client_id: ACTOR,
  };
}

export function parseForm(body: string): ExchangeForm | undefined {
  const pairs = new Map<string, string>();
  try {
    for (const item of body.split('&')) {
      const split = item.indexOf('=');
      if (split < 1) return;
      const key = decodeURIComponent(item.slice(0, split).replaceAll('+', ' '));
      const value = decodeURIComponent(item.slice(split + 1).replaceAll('+', ' '));
      if (pairs.has(key)) return;
      pairs.set(key, value);
    }
  } catch { return; }
  const grant_type = pairs.get('grant_type');
  const subject_token = pairs.get('subject_token');
  const subject_token_type = pairs.get('subject_token_type');
  const actor_token = pairs.get('actor_token');
  const actor_token_type = pairs.get('actor_token_type');
  const requested_token_type = pairs.get('requested_token_type');
  const audience = pairs.get('audience');
  const scope = pairs.get('scope');
  const client_id = pairs.get('client_id');
  if (pairs.size !== 9 || grant_type === undefined || subject_token === undefined ||
      subject_token_type === undefined || actor_token === undefined || actor_token_type === undefined ||
      requested_token_type === undefined || audience === undefined || scope === undefined || client_id === undefined) return;
  return {grant_type, subject_token, subject_token_type, actor_token, actor_token_type,
    requested_token_type, audience, scope, client_id};
}

export function compactJws(token: string) {
  if (Buffer.byteLength(token) > TOKEN_LIMIT) return;
  const [a, b, c, ...extra] = token.split('.');
  if (!a || !b || !c || extra.length) return;
  const header = canonical(a);
  const payload = canonical(b);
  const signature = canonical(c, 64);
  if (!header || header.length > 512 || !payload || payload.length > 2048 || !signature) return;
  return {header, payload, signature, input: a + '.' + b};
}

export function bearer(value: string | undefined): string | undefined {
  if (!value || value.length > LIMIT) return;
  const token = /^Bearer +([A-Z0-9_-]+\.[A-Z0-9_-]+\.[A-Z0-9_-]+)(?![\s\S])/i.exec(value)?.[1];
  if (token && Buffer.byteLength(token) <= TOKEN_LIMIT && token.split('.').every(part => canonical(part) !== undefined)) return token;
}

export const delegatedValue = {value: 'delegated', sub: SUBJECT, actor: ACTOR};
export function isDelegated(value: unknown): boolean {
  return exact(value, ['value', 'sub', 'actor']) &&
    value.value === 'delegated' && value.sub === SUBJECT && value.actor === ACTOR;
}
