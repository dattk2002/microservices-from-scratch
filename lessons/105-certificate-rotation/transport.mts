import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { createServer as httpServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as httpsServer, request as httpsRequest } from 'node:https';
import type { ServerOptions } from 'node:https';
import type { Duplex } from 'node:stream';
import { checkServerIdentity, TLSSocket, type ConnectionOptions } from 'node:tls';
import { decodeJSON, failure, Fault, limit, media, providerReply } from './contract.mts';
import type { Reply, Route } from './contract.mts';

const host = '127.0.0.1';
const lifetime = 500;
const relevant = new Set(['host', 'content-length', 'transfer-encoding', 'content-type',
  'content-encoding', 'trailer', 'expect', 'upgrade', 'connection']);
function ignoreError(): void {}

export function configuredPort(env: NodeJS.ProcessEnv): number {
  const raw = env.PORT ?? '0';
  if (!/^\d{1,5}$/.test(raw) || Number(raw) > 65535) throw new Error('Invalid PORT');
  return Number(raw);
}

export function providerOrigin(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.hostname !== host || url.port === '0' || url.href !== url.origin + '/') {
    throw new Error('Invalid PROVIDER_ORIGIN');
  }
  return url.origin;
}

export function distinct(port: number, origin: string): void {
  if (port === Number(new URL(origin).port || 443)) throw new Error('Ports must differ');
}

const connectionOptions = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:[ \t]*,[ \t]*[!#$%&'*+.^_`|~0-9A-Za-z-]+)*$/;

function fields(raw: string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i]?.toLowerCase();
    const value = raw[i + 1];
    if (!name || value === undefined || !relevant.has(name)) continue;
    if (result.has(name)) throw new Fault(400, 'duplicate_header');
    result.set(name, value.replace(/^[ \t]+|[ \t]+$/g, ''));
  }
  const connection = result.get('connection');
  if (connection !== undefined && !connectionOptions.test(connection)) throw new Fault(400, 'invalid_body');
  return result;
}

function requireHttpVersion(version: string): void {
  if (version !== '1.0' && version !== '1.1') throw new Fault(400, 'invalid_body');
}

function framing(headers: Map<string, string>, version: string): number | undefined {
  requireHttpVersion(version);
  const length = headers.get('content-length');
  const transfer = headers.get('transfer-encoding');
  if (headers.has('trailer') ||
      (transfer !== undefined && (version !== '1.1' || transfer.toLowerCase() !== 'chunked' || length !== undefined)) ||
      (length !== undefined && !/^\d+$/.test(length))) throw new Fault(400, 'invalid_body');
  return length === undefined ? undefined : Number(length);
}

function requireMedia(headers: Map<string, string>, peer = false): void {
  const type = headers.get('content-type') ?? '';
  const charset = '[ \\t]*;[ \\t]*charset[ \\t]*=[ \\t]*(?:"utf-8"|utf-8)';
  const rule = new RegExp(`^application/json(?:${charset})${peer ? '' : '?'}$`, 'i');
  const encoding = headers.get('content-encoding');
  if (!rule.test(type) || (encoding !== undefined && encoding.toLowerCase() !== 'identity')) {
    throw new Fault(415, 'unsupported_media_type');
  }
}

function hasUpgrade(headers: Map<string, string>): boolean {
  return headers.has('upgrade') || /(?:^|,)[ \t]*upgrade[ \t]*(?:,|$)/i.test(headers.get('connection') ?? '');
}

export function peerLength(raw: string[], version: string): number | undefined {
  const received = fields(raw);
  if (hasUpgrade(received)) throw new Error('Unexpected upgrade');
  requireMedia(received, true);
  const length = framing(received, version);
  if (length === undefined ? !received.has('transfer-encoding') : length > limit) throw new Error('Invalid framing');
  return length;
}

function readBytes(message: IncomingMessage, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    function detach(): void {
      message.off('data', data);
      message.off('end', end);
      message.off('close', closed);
      message.off('error', fail);
      signal.removeEventListener('abort', abort);
    }
    function fail(error: unknown): void {
      detach();
      message.pause();
      reject(error);
    }
    function abort(): void { fail(signal.reason); }
    function closed(): void { fail(new Fault(400, 'invalid_body')); }
    function data(chunk: Buffer): void {
      size += chunk.length;
      if (size > limit) fail(new Fault(413, 'too_large'));
      else chunks.push(chunk);
    }
    function end(): void {
      if (!message.complete || message.rawTrailers.length !== 0) return closed();
      detach();
      resolve(Buffer.concat(chunks, size));
    }
    if (signal.aborted) return abort();
    if (message.destroyed) return closed();
    message.on('data', data);
    message.once('end', end);
    message.once('close', closed);
    message.once('error', fail);
    signal.addEventListener('abort', abort, { once: true });
  });
}

export function tlsOptions(ca: string, cert: string, key: string): ConnectionOptions {
  return {
    ca, cert, key, minVersion: 'TLSv1.3', servername: 'provider.local', rejectUnauthorized: true,
    checkServerIdentity(name, certificate) {
      if (!certificate.subjectaltname) return new Error('Missing provider SAN');
      // Apply the SAN-only X509 check, without Common Name fallback.
      const leaf = new X509Certificate(certificate.raw);
      if (leaf.checkHost(name, { subject: 'never', wildcards: false }) !== name) return new Error('Invalid provider SAN');
      return checkServerIdentity(name, certificate);
    },
  };
}

interface RouteOptions { readonly controls: boolean; readonly tls?: ServerOptions; readonly origin?: string }
type Handler = (route: Route, req: IncomingMessage, signal: AbortSignal, body: unknown) => Reply | Promise<Reply>;

function route(req: IncomingMessage, controls: boolean): Route {
  requireHttpVersion(req.httpVersion);
  if (req.method === 'CONNECT') throw new Fault(405, 'method_not_allowed');
  const path = req.url?.split('?')[0];
  if (path !== '/health' && path !== '/value' &&
      (!controls || (path !== '/status' && path !== '/rotate'))) throw new Fault(404, 'not_found');
  if (path !== req.url) throw new Fault(400, 'invalid_query');
  if (req.method !== (path === '/rotate' ? 'POST' : 'GET')) throw new Fault(405, 'method_not_allowed');
  return path;
}

function allow(req: IncomingMessage): string {
  return req.method === 'CONNECT' ? 'GET' : req.url?.split('?')[0] === '/rotate' ? 'POST' : 'GET';
}

function errorReply(error: unknown): Reply {
  return error instanceof Fault ? failure(error.status, error.message) : failure(500, 'internal_error');
}

function send(req: IncomingMessage, res: ServerResponse, reply: Reply): void {
  const bytes = Buffer.from(JSON.stringify(reply.body));
  res.setHeader('content-type', media);
  res.setHeader('content-length', bytes.length);
  if (reply.status === 405) res.setHeader('allow', allow(req));
  res.writeHead(reply.status).end(bytes);
}

function scheduleLifetime(callback: () => void, ms: number): () => void {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
}

function armDeadline(
  expires: number,
  clock: () => number,
  schedule: typeof scheduleLifetime,
  onTimeout: () => void,
): () => void {
  let cancel: () => void;
  function check(): void {
    const remaining = expires - clock();
    if (remaining <= 0) onTimeout();
    else cancel = schedule(check, Math.ceil(remaining));
  }
  cancel = schedule(check, Math.max(0, Math.ceil(expires - clock())));
  return () => cancel();
}

export function armLifetime(
  closeRaw: () => void,
  clock = () => performance.now(),
  schedule = scheduleLifetime,
) {
  const expires = clock() + lifetime;
  let closeSecure: (() => void) | undefined;
  const release = armDeadline(expires, clock, schedule, () => {
    closeSecure?.();
    closeRaw();
  });
  return {
    expired: () => clock() >= expires,
    attach: (close: () => void) => { closeSecure = close; },
    release,
  };
}

export function service(options: RouteOptions, handler: Handler) {
  const shutdown = new AbortController();
  const sockets = new Set<Duplex>();
  const heads = new WeakMap<Duplex, WireHead>();
  const used = new WeakSet<Duplex>();
  const connections = new Map<number, ReturnType<typeof armLifetime>>();

  function observe(socket: Duplex): void {
    const head = new WireHead();
    heads.set(socket, head);
    function data(bytes: Buffer): void {
      head.push(bytes);
      if (head.valid || head.oversized) socket.off('data', data);
    }
    socket.prependListener('data', data);
  }

  function requireHead(socket: Duplex): void {
    if (!heads.get(socket)?.valid) throw new Fault(431, 'headers_too_large');
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (used.has(req.socket)) return;
    used.add(req.socket);
    res.shouldKeepAlive = false;
    res.setHeader('connection', 'close');
    const caller = new AbortController();
    res.once('close', () => caller.abort());
    req.on('error', ignoreError);
    res.on('error', ignoreError);
    const timer = setTimeout(() => caller.abort(new Fault(408, 'body_timeout')), options.tls ? lifetime : 5000);
    const signal = AbortSignal.any([caller.signal, shutdown.signal]);
    const expired = () => options.tls !== undefined &&
      (connections.get(req.socket.remotePort ?? 0)?.expired() ?? true);
    try {
      requireHead(req.socket);
      const path = route(req, options.controls);
      const headers = fields(req.rawHeaders);
      if (headers.has('expect') || hasUpgrade(headers)) {
        throw new Fault(400, 'invalid_body');
      }
      const length = framing(headers, req.httpVersion);
      let body: unknown;
      if (path === '/rotate') {
        requireMedia(headers);
        if (length !== undefined && length > limit) throw new Fault(413, 'too_large');
        body = decodeJSON(await readBytes(req, signal));
      } else if ((length ?? 0) !== 0 || headers.has('transfer-encoding')) {
        throw new Fault(400, 'invalid_body');
      }
      clearTimeout(timer);
      signal.throwIfAborted();
      if (expired()) return void req.socket.destroy();
      const reply = await handler(path, req, signal, body);
      if (expired()) return void req.socket.destroy();
      if (!signal.aborted && !res.destroyed) send(req, res, reply);
    } catch (error) {
      if (expired()) return void req.socket.destroy();
      if (!shutdown.signal.aborted && !res.destroyed && !res.headersSent) send(req, res, errorReply(error));
    } finally {
      clearTimeout(timer);
    }
  }

  const listener = (req: IncomingMessage, res: ServerResponse) => void handle(req, res).catch(() => res.destroy());
  const httpOptions = { maxHeaderSize: limit, connectionsCheckingInterval: 500 };
  const server = options.tls
    ? httpsServer({ ...options.tls, ...httpOptions, handshakeTimeout: lifetime }, listener)
    : httpServer(httpOptions, listener);
  // Node's HTTP parser normally ends the writable side on a client FIN.
  // Preserve it for the first response while still reacting to socket close.
  Object.assign(server, { httpAllowHalfOpen: true });
  server.maxHeadersCount = 0;
  server.headersTimeout = 5000;
  server.requestTimeout = 6000;
  server.setTimeout(6000, socket => socket.destroy());
  server.on('checkContinue', listener);
  server.on('checkExpectation', listener);

  function detached(req: IncomingMessage, socket: Duplex): void {
    // Node has detached its parser and socket error handler. Keep the first
    // response's socket usable and discard any subsequent bytes.
    socket.on('error', ignoreError);
    if (used.has(socket)) {
      socket.resume();
      return;
    }
    const remotePort = req.socket.remotePort ?? 0;
    if (options.tls && (connections.get(remotePort)?.expired() ?? true)) return void socket.destroy();
    used.add(socket);
    const timer = setTimeout(() => socket.destroy(), lifetime);
    socket.once('close', () => clearTimeout(timer));
    let reply: Reply;
    try {
      requireHead(socket);
      route(req, options.controls);
      fields(req.rawHeaders);
      reply = failure(400, 'invalid_body');
    } catch (error) {
      reply = errorReply(error);
    }
    const body = JSON.stringify(reply.body);
    const allowed = reply.status === 405 ? `Allow: ${allow(req)}\r\n` : '';
    const content = req.method === 'HEAD' ? '' : body;
    socket.end(`HTTP/1.1 ${reply.status} Rejected\r\nConnection: close\r\n${allowed}Content-Type: ${media}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${content}`);
  }
  server.on('upgrade', detached);
  server.on('connect', detached);
  server.prependListener('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    if (!options.tls) return;
    const remotePort = socket.remotePort;
    if (remotePort === undefined) return void socket.destroy();
    const connection = armLifetime(() => socket.destroy());
    connections.set(remotePort, connection);
    socket.once('close', () => {
      connection.release();
      if (connections.get(remotePort) === connection) connections.delete(remotePort);
    });
  });
  // Attach after Node installs its parser; prepend the actual data observer so
  // byte accounting runs before the parser's request/upgrade handlers.
  if (options.tls) {
    server.on('secureConnection', (socket: TLSSocket) => {
      const connection = connections.get(socket.remotePort ?? 0);
      if (!connection || connection.expired()) return void socket.destroy();
      connection.attach(() => socket.destroy());
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      observe(socket);
    });
  } else server.on('connection', observe);

  function stop(): void {
    shutdown.abort();
    server.close();
    for (const socket of sockets) socket.destroy();
  }

  async function listen(name: string, port: number): Promise<void> {
    try {
      if (options.origin && port !== 0) distinct(port, options.origin);
      server.listen(port, host);
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
      if (options.origin) distinct(address.port, options.origin);
      const closed = once(server, 'close');
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
      console.log(JSON.stringify({ service: name, port: address.port }));
      await closed;
    } finally {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
      if (server.listening) {
        const closed = once(server, 'close');
        stop();
        await closed;
      } else stop();
    }
  }

  return { server, listen, stop };
}

export function outboundDeadline(clock = () => performance.now(), schedule = scheduleLifetime) {
  const expires = clock() + lifetime;
  const timeout = new Fault(504, 'timeout');
  const expired = () => clock() >= expires;
  return {
    timeout, expired,
    arm(onTimeout: () => void): () => void {
      return armDeadline(expires, clock, schedule, onTimeout);
    },
    accept(reply: Reply): Reply {
      if (expired()) throw timeout;
      return reply;
    },
  };
}

export async function forward(origin: string, tls: ConnectionOptions, caller: AbortSignal): Promise<Reply> {
  const budget = outboundDeadline();
  const deadline = new AbortController();
  const signal = AbortSignal.any([caller, deadline.signal]);
  const cancel = budget.arm(() => deadline.abort(budget.timeout));
  try {
    signal.throwIfAborted();
    const outgoing = httpsRequest(origin, {
      ...tls, path: '/value', agent: false, maxHeaderSize: limit, signal,
      headers: { accept: media, 'accept-encoding': 'identity', connection: 'close' },
    });
    try {
      const head = new WireHead();
      let bodyObserver: PeerBody | undefined;
      let tail: Buffer | undefined;
      let wireError = false;
      const reply = await new Promise<Reply>((resolve, reject) => {
        function invalidWire(): void {
          wireError = true;
          reject(new Error('Invalid response boundary'));
        }
        outgoing.once('socket', socket => {
          socket.prependListener('data', (bytes: Buffer) => {
            if (wireError) return;
            if (bodyObserver) {
              bodyObserver.push(bytes);
              if (bodyObserver.invalid) invalidWire();
            } else if (!head.valid) {
              const remaining = head.push(bytes);
              if (head.oversized) invalidWire();
              else if (head.valid) tail = remaining;
            }
          });
        });
        outgoing.maxHeadersCount = 0;
        outgoing.on('error', (error: unknown) => {
          wireError = true;
          reject(error);
        });
        outgoing.once('close', () => {
          if (!bodyObserver) reject(new Error('No final response'));
        });
        outgoing.on('information', () => reject(new Error('Unexpected informational response')));
        outgoing.once('upgrade', (_response, socket) => {
          socket.destroy();
          reject(new Error('Unexpected upgrade'));
        });
        outgoing.once('response', incoming => {
          incoming.on('error', ignoreError);
          async function receive(): Promise<Reply> {
            try {
              if (wireError || !head.valid || (incoming.statusCode !== 200 && incoming.statusCode !== 403)) throw new Error('Invalid response');
              const length = peerLength(incoming.rawHeaders, incoming.httpVersion);
              const wireBody = new PeerBody(length);
              bodyObserver = wireBody;
              if (tail) wireBody.push(tail);
              tail = undefined;
              if (wireBody.invalid) throw new Error('Invalid response boundary');
              const bytes = await readBytes(incoming, signal);
              if (wireError || !wireBody.complete || (length !== undefined && length !== bytes.length)) {
                throw new Error('Invalid response boundary');
              }
              return providerReply(incoming.statusCode, decodeJSON(bytes));
            } finally {
              incoming.destroy();
            }
          }
          void receive().then(resolve, reject);
        });
        outgoing.end();
      });
      signal.throwIfAborted();
      return budget.accept(reply);
    } finally {
      outgoing.destroy();
    }
  } catch {
    if (budget.expired() || deadline.signal.aborted) throw budget.timeout;
    caller.throwIfAborted();
    throw new Fault(502, 'upstream_failure');
  } finally {
    cancel();
  }
}

// Count the start line, every field byte (including OWS), and the final CRLF.
const separator = Buffer.from('\r\n\r\n');

class WireHead {
  #size = 0;
  #matched = 0;
  #started = false;

  get valid(): boolean { return this.#matched === separator.length; }
  get oversized(): boolean { return this.#size > limit; }

  push(bytes: Buffer): Buffer {
    if (this.valid) return bytes;
    if (this.oversized) return bytes.subarray(bytes.length);
    for (let i = 0; i < bytes.length; i++) {
      if (++this.#size > limit) break;
      const byte = bytes[i];
      if (!this.#started && (byte === 13 || byte === 10)) continue;
      this.#started = true;
      this.#matched = byte === separator[this.#matched] ? this.#matched + 1 : byte === 13 ? 1 : 0;
      if (this.valid) return bytes.subarray(i + 1);
    }
    return bytes.subarray(bytes.length);
  }
}

type ChunkState = 'size' | 'extension' | 'size-lf' | 'data' | 'data-cr' | 'data-lf' | 'last-cr' | 'last-lf' | 'done' | 'invalid';

// Node validates HTTP syntax and decodes the body. This observer locates its
// wire boundary so surplus bytes cannot disappear inside Node's parser.
export class PeerBody {
  #state: ChunkState = 'size';
  #remaining = 0;
  #size = 0;
  #hasDigit = false;
  #total = 0;
  readonly #fixed: boolean;

  constructor(length?: number) {
    if (length !== undefined) {
      this.#remaining = length;
      this.#state = length === 0 ? 'done' : 'data';
    }
    this.#fixed = length !== undefined;
  }

  get complete(): boolean { return this.#state === 'done'; }
  get invalid(): boolean { return this.#state === 'invalid'; }

  push(bytes: Buffer): void {
    let index = 0;
    while (index < bytes.length && this.#state !== 'invalid') {
      if (this.#state === 'data') {
        const count = Math.min(this.#remaining, bytes.length - index);
        index += count;
        this.#remaining -= count;
        if (this.#remaining === 0) this.#state = this.#fixed ? 'done' : 'data-cr';
        continue;
      }

      const byte = bytes[index++];
      switch (this.#state) {
        case 'size': {
          const digit = byte === undefined ? -1 : hexDigit(byte);
          if (digit >= 0) {
            this.#hasDigit = true;
            this.#size = this.#size * 16 + digit;
            if (this.#size > limit - this.#total) this.#state = 'invalid';
          } else if (this.#hasDigit && byte === 13) this.#state = 'size-lf';
          else if (this.#hasDigit && (byte === 59 || byte === 32 || byte === 9)) this.#state = 'extension';
          else this.#state = 'invalid';
          break;
        }
        case 'extension':
          if (byte === 13) this.#state = 'size-lf';
          break;
        case 'size-lf':
          this.#remaining = this.#size;
          this.#total += this.#size;
          this.#state = byte !== 10 ? 'invalid' : this.#size === 0 ? 'last-cr' : 'data';
          break;
        case 'data-cr': this.#state = byte === 13 ? 'data-lf' : 'invalid'; break;
        case 'data-lf':
          this.#size = 0;
          this.#hasDigit = false;
          this.#state = byte === 10 ? 'size' : 'invalid';
          break;
        case 'last-cr': this.#state = byte === 13 ? 'last-lf' : 'invalid'; break;
        case 'last-lf': this.#state = byte === 10 ? 'done' : 'invalid'; break;
        case 'done': this.#state = 'invalid'; break;
      }
    }
  }
}

function hexDigit(byte: number): number {
  if (byte >= 48 && byte <= 57) return byte - 48;
  const lower = byte | 32;
  return lower >= 97 && lower <= 102 ? lower - 87 : -1;
}
