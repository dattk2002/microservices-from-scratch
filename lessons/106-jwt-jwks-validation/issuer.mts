import { randomBytes } from 'node:crypto';
import { AUDIENCE, ISSUER, SCOPE, SUBJECT, exact, json, nowSeconds } from './contract.mts';
import { signAccess } from './jose.mts';
import { initKeys, loadKeys } from './keys.mts';
import { transition, type RotationState } from './rotation.mts';
import { Fault, failure, launch, response } from './transport.mts';

function parse(body: string): unknown {
  try { return json(body); } catch { throw new Fault(400); }
}

function main(): void {
  const args = process.argv.slice(2);
  if (args[0] === '--init' && args.length === 2 && args[1]) return initKeys(args[1]);
  if (args.length || !process.env.KEY_DIR) throw new Error('Expected a key directory');
  const raw = process.env.TOKEN_TTL_SECONDS ?? '30';
  const ttl = Number(raw);
  if (!/^[0-9]{1,2}$/.test(raw) || ttl < 2 || ttl > 30) throw new Error('Invalid TTL');
  const keys = loadKeys(process.env.KEY_DIR);
  const control = process.env.DEMO_CONTROL === '1';
  let state: RotationState = {active: 'old', published: ['old'], maxOldExp: 0};

  launch('issuer', {
    '/jwks': {method: 'GET', handle: ({res}) => {
      response(res, 200, {keys: state.published.map(kid => keys[kid].jwk)});
    }},
    '/status': {method: 'GET', handle: ({res}) => {
      response(res, 200, {active: state.active, published: state.published});
    }},
    ...(control ? {
      '/issue': {method: 'POST', json: true, secret: true, handle: ({res, body}) => {
        if (!exact(parse(body), [])) throw new Fault(400);
        const iat = nowSeconds();
        const exp = iat + ttl;
        const accessToken = signAccess({
          iss: ISSUER, aud: AUDIENCE, sub: SUBJECT, scope: SCOPE, iat, exp,
          jti: randomBytes(16).toString('base64url'),
        }, keys[state.active].privateKey, state.active);
        if (state.active === 'old') state = {...state, maxOldExp: Math.max(exp, state.maxOldExp)};
        response(res, 200, {access_token: accessToken, token_type: 'Bearer', expires_in: ttl, scope: SCOPE}, true);
      }},
      '/rotation': {method: 'POST', json: true, handle: ({res, body}) => {
        const value = parse(body);
        if (!exact(value, ['action']) ||
            (value.action !== 'publish-new' && value.action !== 'sign-new' && value.action !== 'retire-old')) throw new Fault(400);
        try {
          state = transition(state, value.action, nowSeconds());
        } catch {
          return failure(res, 409, 'invalid_transition');
        }
        response(res, 200, {active: state.active, published: state.published});
      }},
    } : {}),
  });
}

if (import.meta.main) {
  try { main(); } catch {
    console.error('issuer_startup_failed');
    process.exitCode = 1;
  }
}
