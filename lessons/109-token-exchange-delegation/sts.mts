import { ACCESS_TYPE, ACTOR, GRANT, SCOPE, nowSeconds, parseForm } from './contract.mts';
import { initKeys, loadKey } from './keys.mts';
import { liveClaimsAt, signToken, verifyToken } from './jose.mts';
import { delegate } from './policy.mts';
import { launch, response } from './transport.mts';

function main(args: string[]): void {
  if (args.length === 2 && args[0] === '--init' && args[1]) return initKeys(args[1]);
  if (args.length) throw new Error('Unexpected arguments');
  const key = loadKey(process.env.KEY_DIR, 'private');
  launch('sts', {
    '/token': {method: 'POST', form: true, oauth: true, handle: ({res, body}) => {
      const reject = (error: string) => response(res, 400, {error}, true);
      const form = parseForm(body);
      if (!form) return reject('invalid_request');
      if (form.client_id !== ACTOR) return reject('invalid_client');
      if (form.grant_type !== GRANT) return reject('unsupported_grant_type');
      if ([form.subject_token_type, form.actor_token_type, form.requested_token_type].some(type => type !== ACCESS_TYPE)) {
        return reject('invalid_grant');
      }
      const now = nowSeconds();
      const subject = verifyToken(form.subject_token, 'subject+jwt', key, now);
      const actor = verifyToken(form.actor_token, 'actor+jwt', key, now);
      if (!subject || !actor) return reject('invalid_grant');
      let access;
      try {
        access = delegate(subject, actor, form, nowSeconds());
      } catch (error) {
        if (error instanceof Error && ['invalid_grant', 'invalid_scope', 'invalid_target'].includes(error.message)) {
          return reject(error.message);
        }
        throw error;
      }
      const access_token = signToken('at+jwt', access, key);
      const issuedAt = nowSeconds();
      if (![subject, actor, access].every(claims => liveClaimsAt(claims, issuedAt))) {
        return reject('invalid_grant');
      }
      response(res, 200, {
        access_token, issued_token_type: ACCESS_TYPE, token_type: 'Bearer',
        expires_in: access.exp - access.iat, scope: SCOPE,
      }, true);
    }},
  });
}

if (import.meta.main) {
  try { main(process.argv.slice(2)); } catch {
    console.error('sts_startup_failed');
    process.exitCode = 1;
  }
}
