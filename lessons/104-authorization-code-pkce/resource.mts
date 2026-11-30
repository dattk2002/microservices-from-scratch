import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { peers } from './contract.mts';
import { verifyToken } from './token.mts';
import { launch, failure, response } from './transport.mts';

if (import.meta.main) {
  const config = peers();
  const keyDir = process.env.KEY_DIR;
  if (!keyDir) throw new Error('KEY_DIR required');
  const key = createPublicKey(readFileSync(join(keyDir, 'public.pem')));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected Ed25519 public key');
  launch({
    '/value': {method: 'GET', handle({res, headers}) {
      const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(headers.get('authorization') ?? '')?.[1];
      const result = token ? verifyToken(token, key, config.auth, config.resource, Date.now) : 'invalid';
      if (result === 'invalid') return failure(res, 401, 'invalid_token', {'WWW-Authenticate': 'Bearer error="invalid_token"'});
      if (result === 'scope') return failure(res, 403, 'insufficient_scope', {'WWW-Authenticate': 'Bearer error="insufficient_scope"'});
      response(res, 200, {value: 'authorized'});
    }},
  });
}
