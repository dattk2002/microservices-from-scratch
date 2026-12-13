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

// Node 24 adapter: gate before parserOnIncoming allocates ServerResponse or
// queues an incoming request. cleanParser clears onIncoming when pooling it.
export function installFirstRequestGate(socket: object): boolean {
  const parser: unknown = Reflect.get(socket, 'parser');
  if (typeof parser !== 'object' || parser === null) return false;
  const original: unknown = Reflect.get(parser, 'onIncoming');
  if (typeof original !== 'function') return false;
  let seen = false;
  return Reflect.set(parser, 'onIncoming', function (this: unknown, ...args: unknown[]): unknown {
    if (!seen) {
      seen = true;
      return Reflect.apply(original, this, args);
    }
    const incoming = args[0];
    if (typeof incoming === 'object' && incoming !== null) Reflect.set(incoming, 'upgrade', false);
    return 1; // Native parser skips this body; it never reaches the server queue.
  });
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
const transferEncodingField = Buffer.from('transfer-encoding:');
const headerEnd = Buffer.from('\r\n\r\n');
type Frame = number | 'chunked';

type ChunkState = 'size' | 'size-lf' | 'data' | 'data-cr' | 'data-lf' | 'last-cr' | 'last-lf' | 'done' | 'invalid';

// Track framing independently of Node. For peer responses, retain the decoded
// payload so accepted OWS on chunked coding cannot turn HTTP EOF into TCP EOF.
class WireBody {
  #state: ChunkState = 'size';
  #remaining = 0;
  #size = 0;
  #hasDigit = false;
  #total = 0;
  #over = false;
  #payload: Buffer;
  #written = 0;

  readonly frame: Frame;

  #mode: 'request' | 'response';

  constructor(frame: Frame, mode: 'request' | 'response') {
    this.frame = frame;
    this.#mode = mode;
    this.#payload = Buffer.alloc(frame === 'chunked' ? LIMIT : Math.min(frame, LIMIT));
    if (typeof frame === 'number') {
      this.#remaining = this.#total = frame;
      this.#state = frame === 0 ? 'done' : 'data';
    }
  }

  get invalid(): boolean { return this.#state === 'invalid'; }
  get oversized(): boolean { return this.#over; }
  get done(): boolean { return this.#state === 'done'; }
  complete(count: number): boolean { return this.done && count === this.#total; }
  get payload(): Buffer | undefined {
    if (this.done && this.#total <= LIMIT) return this.#payload.subarray(0, this.#written);
  }

  push(bytes: Buffer): void {
    let index = 0;
    while (index < bytes.length && this.#state !== 'invalid') {
      if (this.#state === 'done' && this.#mode === 'request') return;
      if (this.#state === 'data') {
        const count = Math.min(this.#remaining, bytes.length - index);
        this.#written += bytes.copy(this.#payload, this.#written, index, index + count);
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
            this.#size = this.#size * 16 + digit;
            if (this.#size > LIMIT - this.#total) {
              this.#over = true;
              this.#state = 'invalid';
            }
          } else {
            this.#state = this.#hasDigit && byte === 13 ? 'size-lf' : 'invalid';
          }
          break;
        }
        case 'size-lf':
          if (byte !== 10) {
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

const minimumLengthField = 'content-length:0';
const minimumTransferField = 'transfer-encoding:chunked';
const newFramingLineBytes = minimumLengthField.length + 2;

// The enclosing wire counts bytes before passing them here. Keep a single
// Latin-1 line so extension header bytes need no text decoding or validation.
class ResponseFraming {
  #statusLine = true;
  #line = '';
  #values = new Map<string, string>();

  push(byte: number): boolean {
    this.#line += String.fromCharCode(byte);
    if (!this.#line.endsWith('\r\n')) return true;
    if (!this.#statusLine && this.#line === '\r\n' && !this.#hasFrame()) return false;
    const valid = this.#statusLine || this.#completionBytes(this.#line.slice(0, -2), true) === 0;
    this.#statusLine = false;
    this.#line = '';
    return valid;
  }

  completionBytes(): number {
    const missingFrame = !this.#hasFrame();
    const newFieldBytes = missingFrame ? newFramingLineBytes : 0;
    if (this.#statusLine || this.#line === '') return newFieldBytes;
    if (this.#line === '\r') return missingFrame ? Infinity : 0;

    const ended = this.#line.endsWith('\r');
    const line = ended ? this.#line.slice(0, -1) : this.#line;
    const extra = this.#completionBytes(line, ended, false);
    if (!missingFrame) return extra;

    // Wire already budgets the line ending and the final blank line.
    const colon = line.indexOf(':');
    if (colon >= 0) {
      const name = line.slice(0, colon).toLowerCase();
      return name === 'content-length' || name === 'transfer-encoding' ? extra : extra + newFieldBytes;
    }
    let minimum = extra + newFieldBytes;
    if (!ended) {
      const prefix = line.toLowerCase();
      for (const field of [minimumLengthField, minimumTransferField]) {
        if (field.startsWith(prefix)) minimum = Math.min(minimum, field.length - prefix.length);
      }
    }
    return minimum;
  }

  frame(): Frame | undefined {
    return framing(this.#values);
  }

  #hasFrame(): boolean {
    return this.#values.has('content-length') || this.#values.has('transfer-encoding');
  }

  #completionBytes(line: string, complete: boolean, remember = complete): number {
    const colon = line.indexOf(':');
    const name = (colon < 0 ? line : line.slice(0, colon)).toLowerCase();
    const length = name === 'content-length';
    const transfer = name === 'transfer-encoding';
    const connection = name === 'connection';
    const blocked = this.#values.has(name) || forbiddenFraming.has(name) ||
      (length && this.#values.has('transfer-encoding')) ||
      (transfer && this.#values.has('content-length'));
    if (colon < 0) {
      if (complete) return line === '' ? 0 : Infinity;
      // One extra name byte can turn a reserved name into an extension.
      return blocked || length || transfer || connection ? 2 : 1;
    }
    if (!relevant.has(name)) return 0;
    if (blocked) return Infinity;
    const raw = line.slice(colon + 1);
    const value = trimOws(raw);
    if (!complete) {
      if (connection) {
        if (validConnection(raw, true)) return 0;
        return validConnection(raw, false) ? 1 : Infinity;
      }
      if (length) return value === '' ? 1 : boundedLength(decimalLength(value)) ? 0 : Infinity;
      if (transfer) {
        const coding = value.toLowerCase();
        if (coding === chunkedCoding) return 0;
        if (coding === '' || (!/[ \t]$/.test(raw) && chunkedCoding.startsWith(coding))) {
          return chunkedCoding.length - coding.length;
        }
        return Infinity;
      }
      return 0;
    }
    this.#values.set(name, value);
    try {
      const frame = framing(this.#values);
      return typeof frame !== 'number' || boundedLength(frame) ? 0 : Infinity;
    } catch {
      return Infinity;
    } finally {
      if (!remember) this.#values.delete(name);
    }
  }
}

export class Wire {
  #headSize = 0;
  #matched = 0;
  #transferFieldOffset = -1;
  #headInvalid = false;
  #missingFieldBytes = 0;
  #responseFraming?: ResponseFraming;
  #pending: Buffer | undefined;
  #headEOFAt?: number;
  #bodyEOFAt?: number;
  #faultAt?: number;
  #body?: WireBody;
  onInvalidBody: ((status: number) => void) | undefined;
  onBodyEOF: ((at: number) => void) | undefined;
  #mode: 'request' | 'response';

  #now: () => number;

  constructor(mode: 'request' | 'response' = 'response', now = () => performance.now()) {
    this.#mode = mode;
    this.#now = now;
    if (mode === 'response') this.#responseFraming = new ResponseFraming();
  }

  get headInvalid(): boolean { return this.#headInvalid; }
  get headValid(): boolean { return !this.headInvalid && this.#matched === headerEnd.length; }
  get oversized(): boolean {
    const missingTerminatorBytes = headerEnd.length - this.#matched;
    return this.#headSize + missingTerminatorBytes + this.#missingFieldBytes > LIMIT || this.bodyOversized;
  }
  get bodyComplete(): boolean { return this.headValid && (this.#body?.done ?? false); }
  get headEOFAt(): number | undefined { return this.#headEOFAt; }
  get bodyEOFAt(): number | undefined { return this.#bodyEOFAt; }
  get faultAt(): number | undefined { return this.#faultAt; }
  get payload(): Buffer | undefined { return this.headValid ? this.#body?.payload : undefined; }
  get responsePayload(): Buffer | undefined { return this.payload; }
  get bodyInvalid(): boolean { return this.#body?.invalid ?? false; }
  get bodyOversized(): boolean { return this.#body?.oversized ?? false; }

  push(bytes: Buffer): number {
    const observedAt = this.#now();
    try { this.#push(bytes, observedAt); }
    finally { this.#observeFault(observedAt); }
    return observedAt;
  }

  #push(bytes: Buffer, observedAt: number): void {
    if (this.#body) {
      this.#body.push(bytes);
      this.#observeEOF(observedAt);
      this.#observeFault(observedAt);
      if (this.#body.invalid) this.onInvalidBody?.(this.#body.oversized ? 413 : 400);
      return;
    }
    if (this.headValid || this.headInvalid || this.oversized) return;
    this.#missingFieldBytes = 0;
    for (let i = 0; i < bytes.length; i++) {
      if (++this.#headSize > LIMIT) return;
      const byte = bytes[i];
      if (byte === undefined) return;
      if ((this.#headSize === 1 && (byte === 13 || byte === 10)) ||
          this.#responseFraming?.push(byte) === false) {
        this.#headInvalid = true;
        return;
      }
      const lineEnd = byte === 10 && this.#matched === 1;
      this.#matched = byte === headerEnd[this.#matched] ? this.#matched + 1 : byte === 13 ? 1 : 0;
      if (this.headValid) {
        // Node emits the parsed request/response in this same data event.
        this.#pending = bytes.subarray(i + 1);
        this.#headEOFAt = observedAt;
        // Only the response observer has independently validated framing.
        // Start it before the native response event and compare frames there.
        const frame = this.#responseFraming?.frame();
        if (frame !== undefined) this.begin(frame);
        return;
      }
      if (this.#mode === 'request') {
        // Node 24 can parse the field but reject trailing HTAB as chunk framing.
        // Count the original byte above, then present equivalent OWS to Node.
        if (lineEnd) this.#transferFieldOffset = 0;
        else if (this.#transferFieldOffset === transferEncodingField.length) {
          if (byte === 9) bytes[i] = 32;
        } else if (this.#transferFieldOffset >= 0) {
          const lower = byte >= 65 && byte <= 90 ? byte + 32 : byte;
          this.#transferFieldOffset = lower === transferEncodingField[this.#transferFieldOffset]
            ? this.#transferFieldOffset + 1 : -1;
        }
      }
    }
    const missingFieldBytes = this.#responseFraming?.completionBytes() ?? 0;
    if (missingFieldBytes === Infinity) this.#headInvalid = true;
    else this.#missingFieldBytes = missingFieldBytes;
  }

  begin(frame: Frame): void {
    if (this.#body) {
      if (this.#body.frame !== frame) throw new Fault(502);
      return;
    }
    this.#body = new WireBody(frame, this.#mode);
    if (this.#pending) this.#body.push(this.#pending);
    // The framing is known now, but the buffered bytes arrived in push().
    if (this.#headEOFAt !== undefined) {
      this.#observeFault(this.#headEOFAt);
      this.#observeEOF(this.#headEOFAt);
    }
    this.#pending = undefined;
  }

  #observeFault(at: number): void {
    if (this.headInvalid || this.oversized || this.bodyInvalid) this.#faultAt ??= at;
  }

  #observeEOF(at: number): void {
    if (!this.#body?.done || this.#bodyEOFAt !== undefined) return;
    this.#bodyEOFAt = at;
    this.onBodyEOF?.(at);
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

function localAuthority(value: string | undefined, port: number | undefined): boolean {
  return validHost(value) && Number(value?.split(':')[1] ?? '80') === port;
}

const relevant = new Set([
  'host', 'authorization', 'connection', 'content-length', 'transfer-encoding',
  'content-type', 'content-encoding', 'trailer', 'upgrade', 'expect', 'cache-control', 'pragma',
]);

function headers(message: http.IncomingMessage): Map<string, string> {
  const result = new Map<string, string>();
  for (let i = 0; i < message.rawHeaders.length; i += 2) {
    const name = message.rawHeaders[i]?.toLowerCase();
    const value = message.rawHeaders[i + 1];
    if (!name || value === undefined) throw new Fault(400);
    if (!relevant.has(name)) continue;
    if (result.has(name)) throw new Fault(400);
    result.set(name, value);
  }
  return result;
}

const forbiddenFraming = new Set(['content-encoding', 'trailer', 'upgrade', 'expect']);
const chunkedCoding = 'chunked';
const decimalLength = (size: string) => /^[0-9]+(?![\s\S])/.test(size) ? Number(size) : NaN;
const boundedLength = (size: number) => Number.isSafeInteger(size) && size <= LIMIT;

function validConnection(value: string, complete: boolean): boolean {
  const entries = value.split(',');
  return entries.every((entry, index) => {
    const option = trimOws(entry);
    const pending = !complete && index === entries.length - 1;
    if (!option) return pending;
    if (/[^!#$%&'*+.\-^_`|~0-9A-Za-z]/.test(option)) return false;
    // An unfinished "upgrade" can still grow into an allowed token.
    return option.toLowerCase() !== 'upgrade' || (pending && !/[ \t]$/.test(entry));
  });
}

export function framing(values: Map<string, string>): number | 'chunked' | undefined {
  if ([...forbiddenFraming].some(name => values.has(name))) throw new Fault(400);
  const connection = values.get('connection');
  if (connection !== undefined && !validConnection(connection, true)) throw new Fault(400);
  const size = values.get('content-length');
  const encoding = values.get('transfer-encoding');
  if (encoding !== undefined) {
    if (size !== undefined || encoding.toLowerCase() !== chunkedCoding) throw new Fault(400);
    return chunkedCoding;
  }
  if (size === undefined) return undefined;
  const length = decimalLength(size);
  if (Number.isNaN(length)) throw new Fault(400);
  return length;
}

export function readRequestBody(message: http.IncomingMessage, signal: AbortSignal, end: number, timeoutStatus: number, wire: Wire): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts: Buffer[] = [];
    const cancelTimer = onDeadline(end, () => {
      if ((wire.bodyEOFAt ?? Infinity) >= end) finish(new Fault(timeoutStatus));
    });
    function eof(at: number) {
      if (at >= end) finish(new Fault(timeoutStatus));
      else cancelTimer();
    }
    function finish(result: Fault | Buffer) {
      cancelTimer();
      wire.onInvalidBody = undefined;
      wire.onBodyEOF = undefined;
      signal.removeEventListener('abort', abort);
      message.off('data', data).off('end', done).off('close', close).off('error', close);
      if ((wire.faultAt ?? wire.bodyEOFAt ?? performance.now()) >= end) reject(new Fault(timeoutStatus));
      else if (result instanceof Fault) reject(result);
      else resolve(result);
    }
    function data(bytes: Buffer) {
      size += bytes.length;
      if (size > LIMIT) finish(new Fault(413));
      else parts.push(bytes);
    }
    function done() {
      const bytes = Buffer.concat(parts, size);
      if (message.complete && wire.payload?.equals(bytes)) finish(bytes);
      else finish(new Fault(400));
    }
    function close() { finish(new Fault(400)); }
    function abort() { finish(new Fault(400)); }
    message.once('end', done).once('close', close).once('error', close).on('data', data);
    signal.addEventListener('abort', abort, {once: true});
    wire.onInvalidBody = status => finish(new Fault(status));
    wire.onBodyEOF = eof;
    if (signal.aborted) abort();
    else if (wire.bodyInvalid) wire.onInvalidBody(wire.bodyOversized ? 413 : 400);
    else if (wire.bodyEOFAt !== undefined) eof(wire.bodyEOFAt);
  });
}

function output(res: http.ServerResponse, status: number, bytes: string, head: Record<string, string>): void {
  if (res.destroyed || res.writableEnded || res.socket?.writableEnded) return;
  res.writeHead(status, {...head, 'Connection': 'close', 'Content-Length': String(Buffer.byteLength(bytes))});
  res.end(bytes);
}

export const noStore = {'Cache-Control': 'no-store', Pragma: 'no-cache'};
export function response(res: http.ServerResponse, status: number, body: unknown, token = false, extra = {}): void {
  output(res, status, JSON.stringify(body), {'Content-Type': 'application/json;charset=utf-8', ...(token ? noStore : {}), ...extra});
}
export function empty(res: http.ServerResponse): void {
  output(res, 200, '', noStore);
}
export function oauthFailure(res: http.ServerResponse, status: number, error: string, extra = {}): void {
  response(res, status, {error}, true, extra);
}
export function failure(res: http.ServerResponse, status: number, code: string, extra = {}): void {
  response(res, status, {error: {code, message: code}}, false, extra);
}
interface Call {
  body: string;
  headers: Map<string, string>;
  res: http.ServerResponse;
  signal: AbortSignal;
  end: number;
}
interface Route {
  method: 'GET' | 'POST';
  bodyType?: 'json' | 'form';
  oauth?: boolean;
  secret?: boolean;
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
  const local = !absolute || (absolute[1]?.toLowerCase() === 'http' &&
    localAuthority(absolute[2], localPort));
  const valid = local && (absolute !== null || raw.startsWith('/')) &&
    !/[^a-z0-9._~!$&'()*+,;=:@/?%-]|%(?![0-9a-f]{2})/i.test(raw);
  return {path, query: split < 0 ? undefined : raw.slice(split + 1), valid};
}

export function installShutdown(
  signals: {on(signal: 'SIGINT' | 'SIGTERM', listener: () => void): void},
  cleanup: () => void,
) {
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    cleanup();
  };
  // These listeners do not keep the process alive. Keep them through outbound
  // teardown, which may outlast the HTTP server's close event.
  signals.on('SIGINT', stop);
  signals.on('SIGTERM', stop);
  return stop;
}

export function launch(role: string, routes: Record<string, Route>, peer?: URL, dispose?: () => void): http.Server {
  const rawPort = process.env.PORT ?? '0';
  if (!/^\d+$/.test(rawPort) || Number(rawPort) > 65535) throw new Error('Invalid PORT');
  if (Number(rawPort) !== 0 && peer && Number(peer.port || (peer.protocol === 'https:' ? 443 : 80)) === Number(rawPort)) {
    throw new Error('Peer must use a distinct port');
  }
  interface ConnectionState {
    wire: Wire;
    first?: {request: http.IncomingMessage; response: http.ServerResponse};
    receiveBy: number;
  }
  const sockets = new Map<Duplex, ConnectionState>();
  const shutdown = new AbortController();
  // Let route and method checks run before application Host validation.
  const server = http.createServer({maxHeaderSize: LIMIT, requireHostHeader: false});
  // Keep an outstanding response writable after the peer half-closes its TCP stream.
  // Node 24's HTTP server uses this flag in its socket EOF handler.
  Reflect.set(server, 'httpAllowHalfOpen', true);
  server.maxHeadersCount = 0;
  server.maxRequestsPerSocket = 1;
  // Install after Node's connection handler so its public data hook feeds the raw observer.
  server.on('connection', socket => {
    if (!installFirstRequestGate(socket)) { socket.destroy(); return; }
    const state: ConnectionState = {wire: new Wire('request'), receiveBy: Infinity};
    sockets.set(socket, state);
    const timer = setTimeout(() => { if (!state.first) socket.destroy(); }, 500);
    socket.once('close', () => { clearTimeout(timer); sockets.delete(socket); });
    socket.on('error', () => socket.destroy());
    socket.prependListener('data', (bytes: Buffer) => {
      state.wire.push(bytes);
    });
  });

  function reject(res: http.ServerResponse, path: string, status: number, allow?: string) {
    const extra = allow ? {Allow: allow} : {};
    const route = Object.hasOwn(routes, path) ? routes[path] : undefined;
    if (route?.oauth) {
      return oauthFailure(res, status, status === 500 ? 'server_error' : 'invalid_request', extra);
    }
    if (route?.secret) Object.assign(extra, noStore);
    return failure(res, status, ({
      400: 'invalid_request', 404: 'not_found', 405: 'method_not_allowed', 408: 'timeout',
      413: 'payload_too_large', 415: 'unsupported_media_type',
    })[status] ?? 'internal_error', extra);
  }
  async function incoming(req: http.IncomingMessage, res: http.ServerResponse, forced = false) {
    const state = sockets.get(req.socket);
    const end = deadline(Infinity, state?.wire.headEOFAt);
    req.on('error', () => {});
    const {path, query, valid} = requestTarget(req.url ?? '', req.socket.localPort);
    const route = Object.hasOwn(routes, path) ? routes[path] : undefined;
    if (state?.first) return;
    if (state) {
      state.first = {request: req, response: res};
    }
    if (!valid) return reject(res, path, 400);
    if (!route) return reject(res, path, 404);
    if (req.method !== route.method) return reject(res, path, 405, route.method);
    if (req.httpVersion !== '1.1') return reject(res, path, 400);
    const caller = new AbortController();
    res.once('close', () => caller.abort());
    const signal = AbortSignal.any([shutdown.signal, caller.signal]);
    try {
      if (forced || !state || !state.wire.headValid || query !== undefined) throw new Fault(400);
      const values = headers(req);
      const frame = framing(values);
      if (!localAuthority(values.get('host'), req.socket.localPort)) throw new Fault(400);
      if (typeof frame === 'number' && !boundedLength(frame)) throw new Fault(413);
      if (route.bodyType) {
        if ((route.bodyType === 'json' && values.has('authorization')) || frame === undefined) throw new Fault(400);
        if (!media(values.get('content-type'), route.bodyType === 'json' ? 'application/json' : 'application/x-www-form-urlencoded')) throw new Fault(415);
      }
      state.wire.begin(frame ?? 0);
      const bytes = await readRequestBody(req, signal, end, 408, state.wire);
      if (!state.wire.complete(bytes.length)) throw new Fault(400);
      let body = '';
      if (route.bodyType) {
        try { body = utf8(bytes); } catch { throw new Fault(400); }
      } else if (bytes.length !== 0) {
        throw new Fault(400);
      }
      if (!signal.aborted) await route.handle({body, headers: values, res, signal, end});
    } catch (error) {
      if (!signal.aborted) reject(res, path, error instanceof Fault ? error.status : 500);
    }
  }
  server.on('request', (req, res) => { void incoming(req, res); });
  server.on('checkContinue', (req, res) => { void incoming(req, res, true); });
  server.on('checkExpectation', (req, res) => { void incoming(req, res, true); });
  server.on('clientError', (error, socket) => {
    const code = 'code' in error ? error.code : undefined;
    if (typeof code !== 'string' || !code.startsWith('HPE_')) {
      socket.destroy();
      return;
    }
    if (!socket.writable) return;
    const state = sockets.get(socket);
    const first = state?.first;
    if (state && first) {
      if (first.response.writableEnded || (first.request.complete && state.wire.bodyComplete)) return;
      // Let the body reader apply deadline precedence and the route's error
      // envelope. If the wire observer already rejected, its callback is cleared.
      state.wire.onInvalidBody?.(code === 'HPE_CHUNK_EXTENSIONS_OVERFLOW' ? 413 : 400);
      return;
    }
    const status = code === 'HPE_HEADER_OVERFLOW' ? 431 : code === 'HPE_CHUNK_EXTENSIONS_OVERFLOW' ? 413 : 400;
    socket.end('HTTP/1.1 ' + status + ' ' + http.STATUS_CODES[status] + '\r\nConnection: close\r\n\r\n');
    if (socket instanceof Socket) socket.destroySoon();
  });
  function detached(req: http.IncomingMessage, socket: Duplex) {
    if (!(socket instanceof Socket)) return socket.destroy();
    if (sockets.get(socket)?.first) {
      // Node detached its parser and error handler. The first response still owns the socket.
      socket.resume();
      return;
    }
    guardDetachedSocket(socket);
    const res = new http.ServerResponse(req);
    res.assignSocket(socket);
    res.once('finish', () => socket.end());
    void incoming(req, res, true);
  }
  server.on('connect', detached).on('upgrade', detached);
  const stop = installShutdown(process, () => {
    shutdown.abort();
    server.close();
    for (const socket of sockets.keys()) socket.destroy();
    dispose?.();
  });
  server.once('error', () => {
    stop();
    console.error(role + '_startup_failed');
    process.exitCode = 1;
  });
  server.listen(Number(rawPort), '127.0.0.1', () => {
    const bound = server.address();
    if (bound && typeof bound !== 'string' && peer && Number(peer.port || (peer.protocol === 'https:' ? 443 : 80)) === bound.port) {
      stop();
      process.exitCode = 1;
      return;
    }
    if (bound && typeof bound !== 'string') console.log('READY ' + role + ' ' + bound.port);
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
    // Node24 adapter: agent:false owns a temporary agent before the deferred
    // ClientRequest socket event. Validate the handle; never share or reuse it.
    const candidate: unknown = Reflect.get(request, 'agent');
    const agent = candidate instanceof http.Agent ? candidate : undefined;
    const requestClosed = new Promise<void>(done => request.once('close', done));
    const socketClosures = new Map<Socket, Promise<void>>();
    function ownSocket(socket: Socket) {
      if (!socketClosures.has(socket)) socketClosures.set(socket,
        socket.closed ? Promise.resolve() : new Promise<void>(done => socket.once('close', done)));
    }
    function ownAgentSockets() {
      if (!agent) return;
      for (const group of Object.values(agent.sockets)) for (const socket of group ?? []) ownSocket(socket);
      for (const group of Object.values(agent.freeSockets)) for (const socket of group ?? []) ownSocket(socket);
    }
    ownAgentSockets();
    const wire = new Wire();
    let receiveBody: (() => void) | undefined;
    let settled = false;
    let observedSocket: Socket | undefined;
    let lastBatch: {packet: WeakRef<Buffer>; at: number} | undefined;
    const cancelTimer = onDeadline(end, () => {
      if ((wire.bodyEOFAt ?? Infinity) >= end) finish();
    });
    wire.onBodyEOF = at => { if (at < end) cancelTimer(); };
    function finish(result?: PeerResponse, observedAt = performance.now()) {
      if (settled) return;
      settled = true;
      cancelTimer();
      signal.removeEventListener('abort', abort);
      wire.onBodyEOF = undefined;
      observedSocket?.off('data', observeData);
      const fault = observedAt >= end ? new Fault(504) : undefined;
      ownAgentSockets();
      request.destroy();
      agent?.destroy();
      // Classify at the protocol boundary, then join both local handles.
      void requestClosed.then(async () => {
        await Promise.all(socketClosures.values());
        if (result && !fault) resolve(result);
        else reject(fault ?? new Fault(502));
      });
    }
    function abort() { finish(); }
    function requestError(error: Error) {
      // Node 24 attaches the same data buffer when parser.execute fails.
      // Socket errors and parser errors without a matching packet use event time.
      if (lastBatch && 'code' in error && typeof error.code === 'string' &&
          error.code.startsWith('HPE_') && 'rawPacket' in error && Buffer.isBuffer(error.rawPacket) &&
          error.rawPacket === lastBatch.packet.deref()) {
        finish(undefined, lastBatch.at);
      } else abort();
    }
    signal.addEventListener('abort', abort, {once: true});
    request.maxHeadersCount = 0;
    request.once('error', requestError).once('information', rejectHead);
    request.once('close', abort);
    request.once('upgrade', (_response, socket) => { socket.destroy(); rejectHead(); });
    request.once('socket', socket => {
      ownSocket(socket);
      if (!settled) {
        observedSocket = socket;
        socket.prependListener('data', observeData);
      }
    });
    function observeData(data: Buffer) {
      const at = wire.push(data);
      lastBatch = {packet: new WeakRef(data), at};
      if (wire.headInvalid || wire.oversized || wire.bodyInvalid) finish(undefined, wire.faultAt);
      else receiveBody?.();
    }
    function rejectHead() {
      finish(undefined, wire.faultAt ?? wire.headEOFAt);
    }
    function accept(message: http.IncomingMessage) {
      const status = message.statusCode ?? 0;
      let values: Map<string, string>;
      try {
        values = headers(message);
        const frame = framing(values);
        if (!wire.headValid || frame === undefined ||
            (typeof frame === 'number' && !boundedLength(frame)) ||
            !options.statuses.includes(status) || message.httpVersion !== '1.1' ||
            !media(values.get('content-type'), 'application/json', true)) throw new Fault(502);
        wire.begin(frame);
      } catch {
        rejectHead();
        return;
      }
      if (wire.bodyInvalid) {
        finish(undefined, wire.faultAt);
        return;
      }
      receiveBody = () => {
        const bytes = wire.responsePayload;
        if (!bytes) return;
        const at = wire.faultAt ?? wire.bodyEOFAt;
        // A separate chunk can already be queued when this data event completes the frame.
        if (observedSocket && observedSocket.readableLength > 0) {
          finish(undefined, at);
          return;
        }
        try {
          finish({status, headers: values, text: utf8(bytes)}, at);
        } catch {
          finish(undefined, at);
        }
      };
      try {
        message.resume(); // Drain native decoding, which can disagree on the chunk boundary.
        receiveBody();
      } catch {
        finish();
      }
    }
    request.once('response', message => {
      message.on('error', abort);
      if (!settled) accept(message);
    });
    if (!agent || signal.aborted) abort();
    try { request.end(options.body); } catch { finish(); }
  });
}
