import { randomBytes } from 'node:crypto';
import { AUDIENCE, CLIENT, FORM, GRANT_TYPE, ISSUER, SCOPE, SUBJECT, USER_ALPHABET, canonical, exact, form, json, nowSeconds, origin, userCode } from './contract.mts';
import { signAccess } from './jose.mts';
import type { Decision } from './grant.mts';
import { initKeys, loadIssuer } from './keys.mts';
import { ordinaryError, ordinaryErrors, peerJson } from './peer-json.mts';
import { openStore, prepareDatabase } from './store.mts';
import { Fault, deadline, failure, launch, outbound, response } from './transport.mts';

function fields(body: string, keys: readonly string[]): Map<string, string> {
  try {
    const values = form(body);
    if (values.size === keys.length && keys.every(key => values.get(key))) return values;
  } catch {
    // All invalid forms have the same application error.
  }
  throw new Fault(400);
}

function decisionBody(body: string): {code: string; choice: Decision} {
  try {
    const value = json(body);
    if (exact(value, ['user_code', 'decision']) && userCode(value.user_code) &&
        (value.decision === 'approve' || value.decision === 'deny')) {
      return {code: value.user_code, choice: value.decision};
    }
  } catch {
    // JSON syntax and schema share the invalid_request contract.
  }
  throw new Fault(400);
}

const decisionErrors = new Map<number, readonly string[]>([
  ...ordinaryErrors,
  [400, ['invalid_request', 'invalid_user_code']],
  [409, ['invalid_decision']],
  [415, ['unsupported_media_type']],
  [429, ['rate_limited']],
]);

export async function runDecision(
  url: string, code: string, choice: string, signal: AbortSignal, send = outbound, print = console.log,
): Promise<void> {
  const body = JSON.stringify({user_code: code, decision: choice});
  const peer = await send(new URL('/decision', origin(url)), {
    method: 'POST', headers: {'Content-Type': 'application/json;charset=utf-8', 'Content-Length': String(Buffer.byteLength(body))},
    body,
    end: deadline(), statuses: [200, ...decisionErrors.keys()], signal,
  });
  if (peer.status !== 200) {
    signal.throwIfAborted();
    throw ordinaryError(peer, decisionErrors, 'POST');
  }
  const value = peerJson(peer.text);
  if (!exact(value, ['state']) || value.state !== 'recorded') throw new Fault(502);
  signal.throwIfAborted();
  print(JSON.stringify(value));
}

async function main(): Promise<void> {
  const [command, arg, code, choice, ...extra] = process.argv.slice(2);
  if (command === '--init' && arg && code === undefined) return initKeys(arg);
  if (command === '--decision' && arg && userCode(code) && (choice === 'approve' || choice === 'deny') && !extra.length) {
    const abort = new AbortController();
    const stop = () => abort.abort();
    process.on('SIGTERM', stop).on('SIGINT', stop);
    try { await runDecision(arg, code, choice, abort.signal); }
    finally { process.off('SIGTERM', stop).off('SIGINT', stop); }
    return;
  }
  if (command !== undefined || !process.env.KEY_DIR) throw new Error('Invalid configuration');
  const {key, fingerprint} = loadIssuer(process.env.KEY_DIR);
  const path = prepareDatabase(process.env.DB_PATH);
  const {DatabaseSync} = await import('node:sqlite');
  const db = new DatabaseSync(path);
  try {
    const store = openStore(db, fingerprint);
    const control = process.env.DEMO_CONTROL === '1';
    const decisions: number[] = [];
    const server = launch('auth', {
      '/verify': {method: 'GET', handle: ({res}) => {
        response(res, 200, {instruction: 'auth.mts --decision URL CODE approve|deny', demo_control: control});
      }},
      '/device_authorization': {method: 'POST', mediaType: FORM, oauth: true, handle: ({res, body}) => {
        const values = fields(body, ['client_id', 'scope']);
        if (values.get('client_id') !== CLIENT) return response(res, 400, {error: 'invalid_client'}, true);
        if (values.get('scope') !== SCOPE) throw new Fault(400);
        const port = res.socket?.localPort;
        if (!port) throw new Error('Missing bound port');
        let deviceCode = '';
        let code = '';
        const outcome = store.issue(() => {
          deviceCode = randomBytes(32).toString('base64url');
          code = Array.from(randomBytes(8), byte => USER_ALPHABET.charAt(byte & 31)).join('');
          return {deviceCode, userCode: code};
        });
        if (outcome !== 'issued') return response(res, 503, {error: outcome}, true);
        response(res, 200, {
          device_code: deviceCode, user_code: code, verification_uri: 'http://127.0.0.1:' + port + '/verify',
          expires_in: 30, interval: 1,
        }, true);
      }},
      '/token': {method: 'POST', mediaType: FORM, oauth: true, handle: ({res, body}) => {
        const values = fields(body, ['client_id', 'grant_type', 'device_code']);
        if (values.get('client_id') !== CLIENT) return response(res, 400, {error: 'invalid_client'}, true);
        if (values.get('grant_type') !== GRANT_TYPE) return response(res, 400, {error: 'unsupported_grant_type'}, true);
        const device = values.get('device_code');
        if (!device || !canonical(device, 32)) return response(res, 400, {error: 'invalid_grant'}, true);
        const result = store.redeem(device, () => {
          const iat = nowSeconds();
          const exp = iat + 30;
          const token = signAccess({iss: ISSUER, aud: AUDIENCE, sub: SUBJECT, scope: SCOPE,
            iat, exp, jti: randomBytes(16).toString('base64url')}, key);
          return {token, iat, exp};
        });
        if ('token' in result) {
          response(res, 200, {access_token: result.token, token_type: 'Bearer', scope: SCOPE, expires_in: 30}, true);
        } else {
          response(res, 400, {error: result.outcome}, true);
        }
      }},
      ...(control ? {
        '/decision': {method: 'POST', mediaType: 'application/json', handle: ({res, body}) => {
          const {code, choice} = decisionBody(body);
          const now = performance.now();
          while (decisions[0] !== undefined && now - decisions[0] >= 1000) decisions.shift();
          if (decisions.length >= 8) return failure(res, 429, 'rate_limited');
          decisions.push(now);
          const result = store.decision(code, choice);
          if (result !== 'recorded') return failure(res, result === 'invalid_user_code' ? 400 : 409, result);
          response(res, 200, {state: result});
        }},
      } : {}),
    });
    server.once('close', () => db.close());
  } catch (error) {
    db.close();
    throw error;
  }
}

if (import.meta.main) {
  try { await main(); } catch {
    console.error('auth_failed');
    process.exitCode = 1;
  }
}
