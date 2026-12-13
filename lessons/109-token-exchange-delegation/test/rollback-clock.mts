import crypto from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import {exact, json} from '../contract.mts';

// Roll back after real crypto succeeds, while the caller still holds its earlier clock sample.
function rollBack(input: unknown) {
  if (!Buffer.isBuffer(input)) return;
  const [header, payload] = input.toString('ascii').split('.');
  if (!header || !payload) return;
  const protectedHeader = json(Buffer.from(header, 'base64url').toString('utf8'));
  if (!exact(protectedHeader, ['alg', 'typ', 'kid']) || protectedHeader.typ !== 'at+jwt') return;
  const claims = json(Buffer.from(payload, 'base64url').toString('utf8'));
  if (!exact(claims, ['iss', 'aud', 'sub', 'scope', 'act', 'iat', 'exp', 'jti']) ||
      typeof claims.iat !== 'number') return;
  const beforeIssuedAt = (claims.iat - 1) * 1000;
  Date.now = () => beforeIssuedAt;
}

if (process.env.ROLLBACK_CLOCK === 'sign') {
  crypto.sign = new Proxy(crypto.sign, {
    apply(target, receiver: unknown, args: unknown[]): unknown {
      const result: unknown = Reflect.apply(target, receiver, args);
      if (Buffer.isBuffer(result)) rollBack(args[1]);
      return result;
    },
  });
} else if (process.env.ROLLBACK_CLOCK === 'verify') {
  crypto.verify = new Proxy(crypto.verify, {
    apply(target, receiver: unknown, args: unknown[]): unknown {
      const result: unknown = Reflect.apply(target, receiver, args);
      if (result === true) rollBack(args[1]);
      return result;
    },
  });
}
syncBuiltinESMExports();
