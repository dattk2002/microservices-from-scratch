import { AUDIENCE, CLIENT, RESOURCE, SCOPE, SUBJECT, TTL, exact, json, nowSeconds, readForm, tokenHash } from './contract.mts';
import { basicMatches, databasePath, initKeys, loadCredential } from './keys.mts';
import { openStore } from './store.mts';
import { Fault, empty, failure, launch, noStore, oauthFailure, response } from './transport.mts';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 2 && args[0] === '--init' && args[1]) return initKeys(args[1]);
  if (args.length) throw new Error('Invalid arguments');
  const revokeCredential = loadCredential(process.env.KEY_DIR, CLIENT);
  const inspectCredential = loadCredential(process.env.KEY_DIR, RESOURCE);
  const path = databasePath(process.env.DB_PATH);
  const {DatabaseSync} = await import('node:sqlite');
  const store = openStore(DatabaseSync, path, {clientId: CLIENT, sub: SUBJECT, scope: SCOPE});
  try {
    launch('auth', {
      '/introspect': {
        method: 'POST', bodyType: 'form', oauth: true,
        handle: ({res, body, headers}) => {
          const token = form(body);
          if (!basicMatches(headers.get('authorization'), inspectCredential)) {
            return oauthFailure(res, 401, 'invalid_client', challenge);
          }
          const data = store.introspect(tokenHash(token), nowSeconds());
          response(res, 200, data ? {
            active: true, client_id: data.clientId, sub: data.sub,
            scope: data.scope, aud: AUDIENCE, exp: data.exp,
          } : {active: false}, true);
        },
      },
      '/revoke': {
        method: 'POST', bodyType: 'form', oauth: true,
        handle: ({res, body, headers}) => {
          const token = form(body);
          if (!basicMatches(headers.get('authorization'), revokeCredential)) {
            return oauthFailure(res, 401, 'invalid_client', challenge);
          }
          store.revoke(tokenHash(token), CLIENT);
          empty(res);
        },
      },
      ...(process.env.DEMO_CONTROL === '1' ? {
        '/issue': {
          method: 'POST', bodyType: 'json', secret: true,
          handle: ({res, body}) => {
            try {
              if (!exact(json(body), [])) throw new Fault(400);
            } catch { throw new Fault(400); }
            const issued = store.issue(nowSeconds());
            if (!issued) return failure(res, 503, 'busy', noStore);
            response(res, 200, {
              access_token: issued.token, token_type: 'Bearer', expires_in: TTL, scope: SCOPE,
            }, true);
          },
        },
      } : {}),
    }, undefined, () => store.close());
  } catch (error) {
    store.close();
    throw error;
  }
}

const challenge = {'WWW-Authenticate': 'Basic realm="lesson-108"'};

function form(body: string): string {
  try { return readForm(body); } catch { throw new Fault(400); }
}

if (import.meta.main) {
  try { await main(); } catch {
    console.error('auth_startup_failed');
    process.exitCode = 1;
  }
}
