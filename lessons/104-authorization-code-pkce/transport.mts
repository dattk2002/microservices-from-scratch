import * as http from 'node:http';
import * as https from 'node:https';
import type { Duplex } from 'node:stream';
import { Socket } from 'node:net';
import { LIMIT, media, trimOws, utf8 } from './contract.mts';

export function guardDetachedSocket(socket: Socket): void {
  socket.on('error', () => socket.destroy());
  const timer = setTimeout(() => socket.destroy(), 500);
  socket.once('close', () => clearTimeout(timer));
}

export class Fault extends Error {
  readonly status: number;
  constructor(status: number) {
    super('HTTP contract failure');
    this.status = status;
  }
}
export const deadline = (parentEnd = Infinity, now = performance.now()) => Math.min(parentEnd, now + 500);

function onDeadline(end: number, expire: () => void): () => void {
  let timer: NodeJS.Timeout;
  function arm() {
    timer = setTimeout(() => {
      if (performance.now() >= end) expire();
      else arm();
    }, Math.max(1, Math.ceil(end - performance.now())));
  }
  arm();
  return () => clearTimeout(timer);
}
const headerEnd = Buffer.from('\r\n\r\n');
type Frame = number | 'chunked';

type ChunkState = 'size' | 'size-lf' | 'data' | 'data-cr' | 'data-lf' | 'last-cr' | 'last-lf' | 'done' | 'invalid';

// Node parses HTTP and decodes the payload. Observe the raw boundary independently
// so a terminator, trailers, or surplus peer bytes cannot disappear inside its parser.
class WireBody {
  #state: ChunkState = 'size';
  #remaining = 0;
  #size = 0;
  #hasDigit = false;
  #total = 0;
  #over = false;

  readonly frame: Frame;

  #mode: 'request' | 'response';

  constructor(frame: Frame, mode: 'request' | 'response') {
    this.frame = frame;
    this.#mode = mode;
    if (typeof frame === 'number') {
      this.#remaining = this.#total = frame;
      this.#state = frame === 0 ? 'done' : 'data';
    }
  }

  get oversized(): boolean { return this.#over; }
  complete(count: number): boolean { return this.#state === 'done' && count === this.#total; }

  push(bytes: Buffer): void {
    let index = 0;
    while (index < bytes.length && this.#state !== 'invalid') {
      if (this.#state === 'done' && this.#mode === 'request') return;
      if (this.#state === 'data') {
        const count = Math.min(this.#remaining, bytes.length - index);
        index += count;
        this.#remaining -= count;
        if (this.#remaining === 0) this.#state = this.frame === 'chunked' ? 'data-cr' : 'done';
        continue;
      }
      const byte = bytes[index++];
      switch (this.#state) {
        case 'size': {
          const digit = byte === undefined ? -1 : hexDigit(byte);
          if (digit >= 0) {
            this.#hasDigit = true;
            this.#size = Math.min(LIMIT + 1, this.#size * 16 + digit);
          } else {
            this.#state = this.#hasDigit && byte === 13 ? 'size-lf' : 'invalid';
          }
          break;
        }
        case 'size-lf':
          if (byte !== 10) {
            this.#state = 'invalid';
          } else if (this.#size > LIMIT - this.#total) {
            this.#over = true;
            this.#state = 'invalid';
          } else {
            this.#remaining = this.#size;
            this.#total += this.#size;
            this.#state = this.#size === 0 ? 'last-cr' : 'data';
          }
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

export class Wire {
  #headSize = 0;
  #matched = 0;
  #started = false;
  #pending: Buffer | undefined;
  #body?: WireBody;
  onBodyOverflow: (() => void) | undefined;
  #mode: 'request' | 'response';

  constructor(mode: 'request' | 'response' = 'response') {
    this.#mode = mode;
  }

  get headValid(): boolean { return this.#matched === headerEnd.length; }
  get oversized(): boolean { return this.#headSize > LIMIT || this.bodyOversized; }
  get bodyOversized(): boolean { return this.#body?.oversized ?? false; }

  push(bytes: Buffer): void {
    if (this.#body) {
      this.#body.push(bytes);
      if (this.#body.oversized) this.onBodyOverflow?.();
      return;
    }
    if (this.headValid || this.oversized) return;
    for (let i = 0; i < bytes.length; i++) {
      if (++this.#headSize > LIMIT) return;
      const byte = bytes[i];
      if (!this.#started && (byte === 13 || byte === 10)) continue;
      this.#started = true;
      this.#matched = byte === headerEnd[this.#matched] ? this.#matched + 1 : byte === 13 ? 1 : 0;
      if (this.headValid) {
        // Node emits the parsed request/response in this same data event.
        this.#pending = bytes.subarray(i + 1);
        return;
      }
    }
  }

  begin(frame: Frame): void {
    this.#body = new WireBody(frame, this.#mode);
    if (this.#pending) this.#body.push(this.#pending);
    this.#pending = undefined;
  }

  complete(count: number): boolean {
    return this.headValid && (this.#body?.complete(count) ?? false);
  }
}

export function validHost(value: string | undefined): boolean {
  const match = /^(?:127\.0\.0\.1|localhost)(?::([0-9]{1,5}))?$/i.exec(value ?? '');
  if (!match || match[0] !== value) return false;
  const port = match[1];
  return port === undefined || (Number(port) > 0 && Number(port) <= 65535);
}

function headers(message: http.IncomingMessage): Map<string, string> {
  const result = new Map<string, string>();
  for (let i = 0; i < message.rawHeaders.length; i += 2) {
    const name = message.rawHeaders[i]?.toLowerCase();
    const value = message.rawHeaders[i + 1];
    if (!name || value === undefined || result.has(name)) throw new Fault(400);
    result.set(name, value);
  }
  return result;
}

export function framing(values: Map<string, string>): number | 'chunked' | undefined {
  if (['content-encoding', 'trailer', 'upgrade', 'expect'].some(name => values.has(name))) throw new Fault(400);
  for (const entry of values.get('connection')?.split(',') ?? []) {
    const option = trimOws(entry);
    if (/[^!#$%&'*+.\-^_`|~0-9A-Za-z]/.test(option) || option.toLowerCase() === 'upgrade') throw new Fault(400);
  }
  const size = values.get('content-length');
  const encoding = values.get('transfer-encoding');
  if (encoding !== undefined) {
    if (size !== undefined || encoding.toLowerCase() !== 'chunked') throw new Fault(400);
    return 'chunked';
  }
  if (size === undefined) return undefined;
  if (!/^(0|[1-9][0-9]*)$/.test(size)) throw new Fault(400);
  return Number(size);
}

function read(message: http.IncomingMessage, signal: AbortSignal, end: number, timeoutStatus: number, wire: Wire): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts: Buffer[] = [];
    const expired = () => performance.now() >= end;
    const cancelTimer = onDeadline(end, () => finish(new Fault(timeoutStatus)));
    function finish(error?: Error) {
      cancelTimer();
      wire.onBodyOverflow = undefined;
      signal.removeEventListener('abort', abort);
      message.off('data', data).off('end', done).off('close', close);
      if (expired()) reject(new Fault(timeoutStatus));
      else if (error) reject(error);
      else resolve(Buffer.concat(parts, size));
    }
    function data(bytes: Buffer) {
      size += bytes.length;
      if (size > LIMIT) finish(new Fault(413));
      else parts.push(bytes);
    }
    function done() { finish(message.complete ? undefined : new Fault(400)); }
    function close() { finish(new Fault(400)); }
    function abort() { finish(new Fault(400)); }
    message.once('end', done).once('close', close).on('data', data);
    signal.addEventListener('abort', abort, {once: true});
    wire.onBodyOverflow = () => finish(new Fault(413));
    if (signal.aborted) abort();
    else if (wire.bodyOversized) wire.onBodyOverflow();
  });
}

function output(res: http.ServerResponse, status: number, bytes: string, head: Record<string, string>): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {...head, 'Connection': 'close', 'Content-Length': String(Buffer.byteLength(bytes))});
  res.end(bytes);
}

const cache = {'Cache-Control': 'no-store', Pragma: 'no-cache'};
export function response(res: http.ServerResponse, status: number, body: unknown, token = false, extra = {}): void {
  output(res, status, JSON.stringify(body), {'Content-Type': 'application/json;charset=utf-8', ...(token ? cache : {}), ...extra});
}
export function redirect(res: http.ServerResponse, location: string): void {
  output(res, 302, '', {...cache, Location: location});
}
export function failure(res: http.ServerResponse, status: number, code: string, extra = {}): void {
  response(res, status, {error: {code, message: code}}, false, extra);
}
export function tokenFault(status: number) {
  return {status, body: {error: status === 500 ? 'server_error' : 'invalid_request'}};
}

function tokenFailure(res: http.ServerResponse, status: number, extra = {}): void {
  const result = tokenFault(status);
  response(res, result.status, result.body, true, extra);
}

interface Call {
  query: string;
  body: string;
  headers: Map<string, string>;
  res: http.ServerResponse;
  signal: AbortSignal;
  end: number;
}
interface Route {
  method: 'GET' | 'POST';
  query?: boolean;
  form?: boolean;
  handle: (call: Call) => void | Promise<void>;
}

export function requestTarget(target: string, localPort: number | undefined) {
  if (target.length > LIMIT) return {path: '', query: undefined, valid: false};
  // Extract the literal path even if the authority is invalid, so route-specific
  // method precedence and error envelopes still apply.
  const absolute = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)(.*)$/i.exec(target);
  const raw = absolute ? absolute[3] ?? '' : target;
  const split = raw.indexOf('?');
  const path = (raw.split(/[?#]/, 1)[0] ?? '') || (absolute ? '/' : '');
  const authority = /^127\.0\.0\.1(?::([0-9]{1,5}))?$/.exec(absolute?.[2] ?? '');
  const local = !absolute || (absolute[1]?.toLowerCase() === 'http' &&
    authority !== null && Number(authority[1] ?? '80') === localPort);
  const valid = local && (absolute !== null || raw.startsWith('/')) &&
    !/[^a-z0-9._~!$&'()*+,;=:@/?%-]|%(?![0-9a-f]{2})/i.test(raw);
  return {path, query: split < 0 ? undefined : raw.slice(split + 1), valid};
}

export function launch(routes: Record<string, Route>): http.Server {
  const rawPort = process.env.PORT ?? '0';
  if (!/^\d+$/.test(rawPort) || Number(rawPort) > 65535) throw new Error('Invalid PORT');
  const sockets = new Map<Duplex, {wire: Wire; seen: boolean; receiveBy: number}>();
  const shutdown = new AbortController();
  // Let route and method checks run before application Host validation.
  const server = http.createServer({maxHeaderSize: LIMIT, requireHostHeader: false});
  server.maxHeadersCount = 0;
  server.maxRequestsPerSocket = 1;
  // Install after Node's connection handler so its public data hook feeds the raw observer.
  server.on('connection', socket => {
    const state = {wire: new Wire('request'), seen: false, receiveBy: deadline()};
    sockets.set(socket, state);
    const timer = setTimeout(() => { if (!state.seen) socket.destroy(); }, 500);
    socket.once('close', () => { clearTimeout(timer); sockets.delete(socket); });
    socket.prependListener('data', (bytes: Buffer) => {
      state.wire.push(bytes);
    });
  });

  function reject(res: http.ServerResponse, path: string, status: number, allow?: string) {
    const extra = allow ? {Allow: allow} : {};
    if (path === '/token' && Object.hasOwn(routes, path)) return tokenFailure(res, status, extra);
    return failure(res, status, ({
      400: 'invalid_request', 404: 'not_found', 405: 'method_not_allowed', 408: 'timeout',
      413: 'payload_too_large', 415: 'unsupported_media_type',
    })[status] ?? 'internal_error', extra);
  }
  async function incoming(req: http.IncomingMessage, res: http.ServerResponse, forced = false) {
    const end = deadline();
    req.on('error', () => {});
    const {path, query, valid} = requestTarget(req.url ?? '', req.socket.localPort);
    const route = Object.hasOwn(routes, path) ? routes[path] : undefined;
    const state = sockets.get(req.socket);
    if (state) state.seen = true;
    if (!route) return reject(res, path, 404);
    if (req.method !== route.method) return reject(res, path, 405, route.method);
    const caller = new AbortController();
    res.once('close', () => caller.abort());
    const signal = AbortSignal.any([shutdown.signal, caller.signal]);
    try {
      if (forced || !state || !state.wire.headValid || !valid || (query !== undefined && !route.query)) throw new Fault(400);
      const values = headers(req);
      const frame = framing(values);
      if (req.httpVersion !== '1.1' || !validHost(values.get('host'))) throw new Fault(400);
      let body = '';
      if (route.form) {
        if (values.has('authorization') || frame === undefined) throw new Fault(400);
        if (!media(values.get('content-type'), 'application/x-www-form-urlencoded')) throw new Fault(415);
        if (typeof frame === 'number' && frame > LIMIT) throw new Fault(413);
        state.wire.begin(frame);
        const bytes = await read(req, signal, state.receiveBy, 408, state.wire);
        if (performance.now() >= state.receiveBy) throw new Fault(408);
        if (!state.wire.complete(bytes.length)) throw new Fault(400);
        try { body = utf8(bytes); } catch { throw new Fault(400); }
      } else {
        state.wire.begin(0);
        if ((frame !== undefined && frame !== 0) || !state.wire.complete(0)) throw new Fault(400);
      }
      if (!signal.aborted) await route.handle({query: query ?? '', body, headers: values, res, signal, end});
    } catch (error) {
      if (!signal.aborted) reject(res, path, error instanceof Fault ? error.status : 500);
    }
  }
  server.on('request', (req, res) => { void incoming(req, res); });
  server.on('checkContinue', (req, res) => { void incoming(req, res, true); });
  server.on('checkExpectation', (req, res) => { void incoming(req, res, true); });
  function detached(req: http.IncomingMessage, socket: Duplex) {
    if (!(socket instanceof Socket)) return socket.destroy();
    if (sockets.get(socket)?.seen) {
      // Node detached its parser and error handler. The first response still owns the socket.
      socket.on('error', () => socket.destroy());
      return;
    }
    guardDetachedSocket(socket);
    const res = new http.ServerResponse(req);
    res.assignSocket(socket);
    res.once('finish', () => socket.end());
    void incoming(req, res, true);
  }
  server.on('connect', detached).on('upgrade', detached);
  const stop = () => {
    shutdown.abort();
    server.close();
    for (const socket of sockets.keys()) socket.destroy();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  server.listen(Number(rawPort), '127.0.0.1', () => {
    const bound = server.address();
    if (bound && typeof bound !== 'string') console.log('READY ' + bound.port);
  });
  return server;
}

export interface PeerResponse {
  status: number;
  headers: Map<string, string>;
  text: string;
}

export function outbound(url: URL, options: {
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  end: number;
  signal: AbortSignal;
  statuses: readonly number[];
}): Promise<PeerResponse> {
  return new Promise((resolve, reject) => {
    const {signal} = options;
    const end = deadline(options.end);
    if (performance.now() >= end) return reject(new Fault(504));
    if (signal.aborted) return reject(new Fault(502));
    const protocol = url.protocol === 'https:' ? https : http;
    const request = protocol.request(url, {method: options.method, headers: {...options.headers, Connection: 'close'}, agent: false, maxHeaderSize: LIMIT});
    const wire = new Wire();
    let settled = false;
    const cancelTimer = onDeadline(end, finish);
    function finish(result?: PeerResponse) {
      if (settled) return;
      settled = true;
      cancelTimer();
      signal.removeEventListener('abort', abort);
      request.destroy();
      if (performance.now() >= end) reject(new Fault(504));
      else if (result) resolve(result);
      else reject(new Fault(502));
    }
    function abort() { finish(); }
    signal.addEventListener('abort', abort, {once: true});
    request.maxHeadersCount = 0;
    request.once('error', abort).once('information', abort);
    request.once('close', abort);
    request.once('upgrade', (_response, socket) => { socket.destroy(); finish(); });
    request.once('socket', socket => {
      socket.prependListener('data', (data: Buffer) => {
        if (settled) return;
        wire.push(data);
        if (wire.oversized) finish();
      });
    });
    async function accept(message: http.IncomingMessage) {
      try {
        const status = message.statusCode ?? 0;
        const values = headers(message);
        const frame = framing(values);
        if (!options.statuses.includes(status) || message.httpVersion !== '1.1' ||
            frame === undefined || (typeof frame === 'number' && frame > LIMIT)) throw new Fault(502);
        wire.begin(frame);
        const bytes = await read(message, signal, end, 504, wire);
        if (!wire.complete(bytes.length)) throw new Fault(502);
        finish({status, headers: values, text: utf8(bytes)});
      } catch {
        finish();
      }
    }
    request.once('response', message => {
      message.on('error', abort);
      void accept(message);
    });
    request.end(options.body);
  });
}
