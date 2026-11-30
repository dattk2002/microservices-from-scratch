import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLIENT, SCOPE, SUBJECT, fields, peers } from './contract.mts';
import { initKeys } from './keys.mts';
import { canonical, matches, randomId, Store } from './pkce.mts';
import { signToken } from './token.mts';
import { launch, failure, tokenFault, response, redirect } from './transport.mts';

export function tokenResult(body: string, context: {
  validate: (code: string, redirect: string, verifier: string) => boolean;
  admit: () => boolean;
  issue: () => string | undefined;
}): { status: number; body: unknown } {
  const error = (status: number, code: string) => ({status, body: {error: code}});
  try {
    const form = fields(body, ['grant_type', 'code', 'client_id', 'redirect_uri', 'code_verifier']);
    if (!form) return error(400, 'invalid_request');
    if (form.get('client_id') !== CLIENT) return error(400, 'invalid_client');
    if (form.get('grant_type') !== 'authorization_code') return error(400, 'unsupported_grant_type');
    if (!context.validate(form.get('code') ?? '', form.get('redirect_uri') ?? '', form.get('code_verifier') ?? '')) return error(400, 'invalid_grant');
    if (!context.admit()) return error(503, 'temporarily_unavailable');
    const token = context.issue();
    if (!token) return error(400, 'invalid_grant');
    return {status: 200, body: {access_token: token, token_type: 'Bearer', expires_in: 30, scope: SCOPE}};
  } catch {
    return tokenFault(500);
  }
}

interface ExchangeResponse {
  once(event: 'close' | 'finish', listener: () => void): void;
  off(event: 'close' | 'finish', listener: () => void): void;
}

export class TokenPermits {
  #active = 0;

  claim(res: ExchangeResponse, signal: AbortSignal): boolean {
    if (signal.aborted || this.#active >= 8) return false;
    this.#active++;
    let released = false;
    const release = () => {
      // Closing the response can abort the signal during the same event dispatch.
      if (released) return;
      released = true;
      res.off('close', release);
      res.off('finish', release);
      signal.removeEventListener('abort', release);
      this.#active--;
    };
    res.once('close', release);
    res.once('finish', release);
    signal.addEventListener('abort', release, {once: true});
    return true;
  }
}

interface Code {
  clientId: string;
  redirectUri: string;
  scope: string;
  proof: string;
}

export function validCode(store: Store<Code>, code: string, callback: string, verifier: string): boolean {
  const entry = canonical(code, 32) ? store.get(code) : undefined;
  return !!entry && entry.clientId === CLIENT && entry.scope === SCOPE && entry.redirectUri === callback && matches(verifier, entry.proof);
}

if (import.meta.main) {
  const keyDir = process.env.KEY_DIR;
  if (!keyDir) throw new Error('KEY_DIR required');
  if (process.argv[2] === '--init-keys') {
    initKeys(keyDir);
  } else {
    const config = peers();
    const key = createPrivateKey(readFileSync(join(keyDir, 'private.pem')));
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected Ed25519 private key');
    const callback = config.client + '/callback';
    const codes = new Store<Code>();
    const permits = new TokenPermits();
    launch({
      '/authorize': {method: 'GET', query: true, handle({query, res}) {
        const args = fields(query, ['response_type', 'client_id', 'redirect_uri', 'scope', 'state', 'code_challenge', 'code_challenge_method']);
        const state = args?.get('state') ?? '';
        const proof = args?.get('code_challenge') ?? '';
        if (!args || args.get('response_type') !== 'code' || args.get('client_id') !== CLIENT ||
            args.get('redirect_uri') !== callback || args.get('scope') !== SCOPE ||
            args.get('code_challenge_method') !== 'S256' || !canonical(state, 32) || !canonical(proof, 32)) {
          return failure(res, 400, 'invalid_request');
        }
        const code = codes.put({clientId: CLIENT, redirectUri: callback, scope: SCOPE, proof});
        if (!code) return failure(res, 503, 'busy');
        redirect(res, callback + '?' + new URLSearchParams({code, state}));
      }},
      '/token': {method: 'POST', form: true, async handle({body, res, signal}) {
        if (signal.aborted) return;
        let selected = '';
        const result = tokenResult(body, {
          validate(code, uri, verifier) {
            selected = code;
            return validCode(codes, code, uri, verifier);
          },
          admit: () => permits.claim(res, signal),
          issue() {
            if (!codes.take(selected)) return undefined;
            return signToken({issuer: config.auth, audience: config.resource, subject: SUBJECT,
              clientId: CLIENT, scope: SCOPE, expiresAt: Date.now() + 30_000, tokenId: randomId()}, key);
          },
        });
        response(res, result.status, result.body, true);
      }},
    });
  }
}
