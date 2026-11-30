import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Duplex } from 'node:stream'
import { URL } from 'node:url'
import { Fault, decodeJson, envelope, jsonMedia, matchesError, parseWireValue, wireLimit } from './contract.mts'
import type { Value } from './checker.mts'

const host = '127.0.0.1'
const relevant = new Set([
  'host', 'content-length', 'transfer-encoding', 'content-type', 'content-encoding',
  'trailer', 'expect', 'upgrade', 'connection',
])

export type Call = { method: 'GET' } | { method: 'PUT'; value: Value }
type Reply = { status: number; body: unknown }
export class PeerDisconnect extends Fault {
  constructor() { super(502, 'upstream_failure') }
}

export type PeerResult = { kind: 'ok'; value: Value } | { kind: 'busy' }

function fields(raw: string[]): Map<string, string> {
  const result = new Map<string, string>()
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i]?.toLowerCase()
    const value = raw[i + 1]
    if (!name || value === undefined || !relevant.has(name)) continue
    if (result.has(name)) throw new Fault(400, 'duplicate_header')
    result.set(name, value.replace(/^[ \t]+|[ \t]+$/g, ''))
  }
  return result
}

export function framing(headers: Map<string, string>, version: string): number | undefined {
  const length = headers.get('content-length')
  const transfer = headers.get('transfer-encoding')
  if (headers.has('trailer')
    || (transfer !== undefined && (version === '1.0' || transfer.toLowerCase() !== 'chunked' || length !== undefined))
    || (length !== undefined && !/^[0-9]+$/.test(length))) throw new Fault(400, 'invalid_body')
  return length === undefined ? undefined : Number(length)
}

function requireMedia(headers: Map<string, string>, requireCharset = false): void {
  const encoding = headers.get('content-encoding')?.toLowerCase()
  const media = headers.get('content-type') ?? ''
  const json = /^application\/json[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8")$/i.test(media)
    || (!requireCharset && /^application\/json$/i.test(media))
  if (!json || (encoding !== undefined && encoding !== 'identity')) throw new Fault(415, 'unsupported_media_type')
}

function ignoreError(): void {}

function readBytes(message: IncomingMessage, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    function detach(): void {
      message.off('data', onData)
      message.off('end', onEnd)
      message.off('close', onClose)
      message.off('error', onError)
      signal.removeEventListener('abort', onAbort)
    }
    function onError(error: unknown): void {
      detach()
      message.pause()
      reject(error)
    }
    function onAbort(): void { onError(signal.reason) }
    function onClose(): void { onError(new Fault(400, 'invalid_body')) }
    function onData(chunk: Buffer): void {
      total += chunk.length
      if (total > wireLimit) onError(new Fault(413, 'too_large'))
      else chunks.push(chunk)
    }
    function onEnd(): void {
      if (!message.complete || message.rawTrailers.length !== 0) return onClose()
      detach()
      resolve(Buffer.concat(chunks, total))
    }
    if (signal.aborted) return onAbort()
    if (message.destroyed) return onClose()
    message.on('data', onData)
    message.once('end', onEnd)
    message.once('close', onClose)
    message.once('error', onError)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function route(req: IncomingMessage): void {
  if (req.method !== 'CONNECT') {
    if (req.url?.split('?')[0] !== '/value') throw new Fault(404, 'not_found')
    if (req.url !== '/value') throw new Fault(400, 'invalid_query')
  }
  if (req.method !== 'GET' && req.method !== 'PUT') throw new Fault(405, 'method_not_allowed')
}

function requestHeaders(req: IncomingMessage): Map<string, string> {
  const headers = fields(req.rawHeaders)
  const authority = headers.get('host')
  if (authority === undefined && req.httpVersion !== '1.1') return headers
  const match = /^(?:127\.0\.0\.1|localhost)(?::([0-9]{1,5}))?$/i.exec(authority ?? '')
  const port = match?.[1]
  if (!match || (port !== undefined && (Number(port) < 1 || Number(port) > 65535))) {
    throw new Fault(400, 'invalid_host')
  }
  return headers
}

async function parseCall(req: IncomingMessage, signal: AbortSignal): Promise<Call> {
  const headers = requestHeaders(req)
  route(req)
  if (headers.has('expect') || headers.has('upgrade') || /(?:^|,)\s*upgrade\s*(?:,|$)/i.test(headers.get('connection') ?? '')) {
    throw new Fault(400, 'invalid_body')
  }
  const length = framing(headers, req.httpVersion)
  if (req.method === 'GET') {
    if ((length ?? 0) !== 0 || headers.has('transfer-encoding')) throw new Fault(400, 'invalid_body')
    return { method: 'GET' }
  }
  if (length !== undefined && length > wireLimit) throw new Fault(413, 'too_large')
  requireMedia(headers)
  const value = parseWireValue(await readBytes(req, signal))
  if (value === undefined) throw new Fault(400, 'invalid_value')
  return { method: 'PUT', value }
}

function send(res: ServerResponse, reply: Reply): void {
  const bytes = Buffer.from(JSON.stringify(reply.body))
  res.setHeader('content-type', jsonMedia)
  res.setHeader('content-length', bytes.length)
  if (reply.status === 405) res.setHeader('allow', 'GET, PUT')
  res.writeHead(reply.status).end(bytes)
}

function errorReply(error: unknown): Reply {
  return error instanceof Fault
    ? { status: error.status, body: envelope(error.message) }
    : { status: 500, body: envelope('internal_error') }
}

function requireWireHead(head: WireHead | undefined): void {
  if (!head?.valid) throw new Fault(431, 'headers_too_large')
}

function detached(req: IncomingMessage, socket: Duplex, head: WireHead | undefined): void {
  const timer = setTimeout(() => socket.destroy(), 500)
  socket.once('close', () => clearTimeout(timer))
  let fault: unknown
  try {
    requireWireHead(head)
    requestHeaders(req)
    route(req)
    fault = new Fault(400, 'invalid_body')
  } catch (error) {
    fault = error
  }
  socket.end(renderDetachedReply(req.method, errorReply(fault)))
}

export function renderDetachedReply(method: string | undefined, { status, body }: Reply): string {
  const text = JSON.stringify(body)
  const allow = status === 405 ? 'Allow: GET, PUT\r\n' : ''
  return `HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n${allow}Content-Type: ${jsonMedia}\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${method === 'HEAD' ? '' : text}`
}

export function configuredPort(fallback: number): number {
  const raw = process.env.PORT ?? String(fallback)
  if (!/^\d+$/.test(raw) || Number(raw) > 65535) throw new Error('Invalid PORT')
  return Number(raw)
}

export function loopbackOrigin(value: string): URL {
  const url = new URL(value)
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.hostname !== host
    || url.port === '0' || url.username || url.password || url.href !== url.origin + '/') throw new Error('Expected a fixed HTTP(S) origin on 127.0.0.1')
  return url
}

function requireDistinct(port: number, peer: URL): void {
  const peerPort = Number(peer.port || (peer.protocol === 'https:' ? 443 : 80))
  if (port === peerPort) throw new Error('Gateway and store ports must differ')
}

export async function serve(service: string, port: number,
  handler: (call: Call, signal: AbortSignal) => Reply | Promise<Reply>, peer?: URL,
  onDiscardedDetach?: (method: string) => void): Promise<void> {
  const shutdown = new AbortController()
  const sockets = new Set<Duplex>()
  const heads = new WeakMap<Duplex, WireHead>()
  const used = new WeakSet<Duplex>()
  let observerFailure: { error: unknown } | undefined
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (used.has(req.socket)) return
    used.add(req.socket)
    res.shouldKeepAlive = false
    res.setHeader('connection', 'close')
    const caller = new AbortController()
    res.once('close', () => caller.abort())
    req.on('error', ignoreError)
    res.on('error', ignoreError)
    const timer = setTimeout(() => caller.abort(new Fault(408, 'body_timeout')), 5000)
    const signal = AbortSignal.any([caller.signal, shutdown.signal])
    try {
      requireWireHead(heads.get(req.socket))
      const call = await parseCall(req, signal)
      clearTimeout(timer)
      signal.throwIfAborted()
      const reply = await handler(call, signal)
      if (!signal.aborted && !res.destroyed) send(res, reply)
    } catch (error) {
      if (!shutdown.signal.aborted && !res.destroyed && !res.headersSent) {
        send(res, errorReply(error))
      }
    } finally {
      clearTimeout(timer)
    }
  }
  const server = createServer({
    maxHeaderSize: wireLimit, connectionsCheckingInterval: 500, requireHostHeader: false,
  }, (req, res) => {
    void handle(req, res).catch(() => res.destroy())
  })
  server.maxHeadersCount = 0
  server.headersTimeout = 5000
  server.requestTimeout = 6000
  server.setTimeout(6000, socket => socket.destroy())
  const rejectExpectation = (req: IncomingMessage, res: ServerResponse) => {
    void handle(req, res).catch(() => res.destroy())
  }
  server.on('checkContinue', rejectExpectation)
  server.on('checkExpectation', rejectExpectation)
  const rejectDetached = (req: IncomingMessage, socket: Duplex) => {
    // Node detaches its parser and socket error handler before emitting these events.
    socket.on('error', ignoreError)
    // The first response still owns this socket and will close it after flushing.
    if (used.has(socket)) {
      try {
        onDiscardedDetach?.(req.method ?? '')
      } catch (error) {
        observerFailure = { error }
        stop()
      }
      return
    }
    detached(req, socket, heads.get(socket))
  }
  server.on('upgrade', rejectDetached)
  server.on('connect', rejectDetached)
  server.on('connection', socket => {
    const head = new WireHead()
    heads.set(socket, head)
    function observe(bytes: Buffer): void {
      head.push(bytes)
      if (head.valid || head.oversized) socket.off('data', observe)
    }
    socket.prependListener('data', observe)
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  function stop(): void {
    shutdown.abort()
    server.close()
    for (const socket of sockets) socket.destroy()
  }

  try {
    if (peer && port !== 0) requireDistinct(port, peer)
    server.listen(port, host)
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected TCP listener')
    if (peer) requireDistinct(address.port, peer)
    const closed = once(server, 'close')
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
    console.log(JSON.stringify({ service, port: address.port }))
    await closed
    if (observerFailure) throw observerFailure.error
  } finally {
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      shutdown.abort()
      for (const socket of sockets) socket.destroy()
    })
  }
}

export function valueReply(value: Value): Reply {
  return { status: 200, body: { value } }
}

function upstreamFailure(): never { throw new Fault(502, 'upstream_failure') }

export function armDeadline(expires: number, expire: () => void,
  now = () => performance.now(),
  schedule = (callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms)
    return () => clearTimeout(timer)
  }): () => void {
  let cancel = schedule(check, delay())
  function delay(): number { return Math.max(0, Math.ceil(expires - now())) }
  function check(): void {
    const remaining = delay()
    if (remaining > 0) cancel = schedule(check, remaining)
    else expire()
  }
  return () => cancel()
}

export async function exchange(origin: URL, call: Call, caller: AbortSignal,
  peerContract: 'register' | 'gateway' = 'register', callerDeadline = Infinity): Promise<PeerResult> {
  const expires = Math.min(performance.now() + 500, callerDeadline)
  const headers: Record<string, string> = { accept: jsonMedia, 'accept-encoding': 'identity', connection: 'close' }
  const bytes = call.method === 'PUT' ? Buffer.from(JSON.stringify({ value: call.value })) : undefined
  if (bytes) {
    headers['content-type'] = jsonMedia
    headers['content-length'] = String(bytes.length)
  }

  const deadline = new AbortController()
  const timeout = new Fault(504, 'timeout')
  const head = new WireHead()
  const cancelDeadline = armDeadline(expires, () => deadline.abort(timeout))
  try {
    if (performance.now() >= expires) throw timeout
    const signal = AbortSignal.any([caller, deadline.signal])
    signal.throwIfAborted()
    const request = origin.protocol === 'https:' ? httpsRequest : httpRequest
    const outgoing = request(origin, {
      path: '/value', method: call.method, headers, maxHeaderSize: wireLimit, agent: false, signal,
    })
    try {
      let wireError = false
      let firstBodyBytes: Buffer | undefined
      let bodyObserver: PeerBody | undefined
      outgoing.once('socket', socket => {
        socket.prependListener('data', (bytes: Buffer) => {
          if (bodyObserver) bodyObserver.push(bytes)
          else if (!head.valid && !head.oversized) {
            const tail = head.push(bytes)
            if (head.valid) firstBodyBytes = tail
          }
        })
      })
      const { incoming, received, length, wireBody } = await new Promise<{
        incoming: IncomingMessage, received: Map<string, string>, length: number | undefined, wireBody: PeerBody,
      }>((resolve, reject) => {
        outgoing.maxHeadersCount = 0
        outgoing.on('error', error => {
          wireError = true
          reject(error)
        })
        outgoing.once('close', () => reject(new Error('Peer closed before response')))
        outgoing.once('upgrade', (_response, socket) => {
          socket.on('error', ignoreError)
          socket.destroy()
          reject(new Error('Unexpected upgrade'))
        })
        outgoing.on('information', () => {
          outgoing.destroy()
          reject(new Error('Unexpected informational response'))
        })
        outgoing.once('response', response => {
          response.on('error', ignoreError)
          try {
            if (!head.valid) upstreamFailure()
            const received = fields(response.rawHeaders)
            const length = framing(received, response.httpVersion)
            if (length === undefined ? !received.has('transfer-encoding') : length > wireLimit) upstreamFailure()
            const wireBody = new PeerBody(length)
            bodyObserver = wireBody
            if (firstBodyBytes) wireBody.push(firstBodyBytes)
            firstBodyBytes = undefined
            resolve({ incoming: response, received, length, wireBody })
          } catch (error) {
            response.destroy()
            reject(error)
          }
        })
        outgoing.end(bytes)
      })
      try {
        const status = incoming.statusCode
        if (status !== 200 && !(peerContract === 'gateway' && (status === 503 || status === 504))) upstreamFailure()
        requireMedia(received, true)
        if (received.has('upgrade') || received.has('expect')
          || /(?:^|,)\s*upgrade\s*(?:,|$)/i.test(received.get('connection') ?? '')) upstreamFailure()
        const body = await readBytes(incoming, signal)
        if (wireError || !wireBody.complete || (length !== undefined && length !== body.length)) upstreamFailure()
        const decoded = status === 200 ? undefined : decodeJson(body)
        if (status === 504 && matchesError(decoded, 'timeout')) throw timeout
        let result: PeerResult
        if (status === 503 && matchesError(decoded, 'busy')) result = { kind: 'busy' }
        else {
          const value = status === 200 ? parseWireValue(body) : undefined
          if (status !== 200 || value === undefined || (call.method === 'PUT' && call.value !== value)) upstreamFailure()
          result = { kind: 'ok', value }
        }
        if (performance.now() >= expires) throw timeout
        signal.throwIfAborted()
        return result
      } finally {
        incoming.destroy()
      }
    } finally {
      outgoing.destroy()
    }
  } catch (error) {
    if (error === timeout || performance.now() >= expires || deadline.signal.aborted) throw timeout
    if (!head.receivedBytes && !(error instanceof Error && 'code' in error
      && typeof error.code === 'string' && error.code.startsWith('HPE_'))) throw new PeerDisconnect()
    upstreamFailure()
  } finally {
    cancelDeadline()
  }
}


// Count the start line, every field byte (including OWS), and the final CRLF.
const separator = Buffer.from('\r\n\r\n')

export class WireHead {
  #size = 0
  #matched = 0
  #started = false

  get receivedBytes(): boolean { return this.#size > 0 }
  get valid(): boolean { return this.#matched === separator.length }
  get oversized(): boolean { return this.#size > wireLimit }

  push(bytes: Buffer): Buffer {
    if (this.valid) return bytes
    if (this.oversized) return bytes.subarray(bytes.length)
    for (let i = 0; i < bytes.length; i++) {
      if (++this.#size > wireLimit) break
      const byte = bytes[i]
      if (!this.#started && (byte === 13 || byte === 10)) continue
      this.#started = true
      this.#matched = byte === separator[this.#matched] ? this.#matched + 1 : byte === 13 ? 1 : 0
      if (this.valid) return bytes.subarray(i + 1)
    }
    return bytes.subarray(bytes.length)
  }
}

type ChunkState = 'size' | 'extension' | 'size-lf' | 'data' | 'data-cr' | 'data-lf' | 'last-cr' | 'last-lf' | 'done' | 'invalid'

// Node validates HTTP syntax and decodes the body. This observer locates its
// wire boundary so surplus bytes cannot disappear inside Node's parser.
export class PeerBody {
  #state: ChunkState = 'size'
  #remaining = 0
  #size = 0
  #hasDigit = false
  #total = 0
  readonly #fixed: boolean

  constructor(length?: number) {
    if (length !== undefined) {
      this.#remaining = length
      this.#state = length === 0 ? 'done' : 'data'
    }
    this.#fixed = length !== undefined
  }

  get complete(): boolean { return this.#state === 'done' }

  push(bytes: Buffer): void {
    let index = 0
    while (index < bytes.length && this.#state !== 'invalid') {
      if (this.#state === 'data') {
        const count = Math.min(this.#remaining, bytes.length - index)
        index += count
        this.#remaining -= count
        if (this.#remaining === 0) this.#state = this.#fixed ? 'done' : 'data-cr'
        continue
      }

      const byte = bytes[index++]
      switch (this.#state) {
        case 'size': {
          const digit = byte === undefined ? -1 : hexDigit(byte)
          if (digit >= 0) {
            this.#hasDigit = true
            this.#size = this.#size * 16 + digit
            if (this.#size > wireLimit - this.#total) this.#state = 'invalid'
          } else if (this.#hasDigit && byte === 13) this.#state = 'size-lf'
          else if (this.#hasDigit && (byte === 59 || byte === 32 || byte === 9)) this.#state = 'extension'
          else this.#state = 'invalid'
          break
        }
        case 'extension':
          if (byte === 13) this.#state = 'size-lf'
          break
        case 'size-lf':
          this.#remaining = this.#size
          this.#total += this.#size
          this.#state = byte !== 10 ? 'invalid' : this.#size === 0 ? 'last-cr' : 'data'
          break
        case 'data-cr': this.#state = byte === 13 ? 'data-lf' : 'invalid'; break
        case 'data-lf':
          this.#size = 0
          this.#hasDigit = false
          this.#state = byte === 10 ? 'size' : 'invalid'
          break
        case 'last-cr': this.#state = byte === 13 ? 'last-lf' : 'invalid'; break
        case 'last-lf': this.#state = byte === 10 ? 'done' : 'invalid'; break
        case 'done': this.#state = 'invalid'; break
      }
    }
  }
}

function hexDigit(byte: number): number {
  if (byte >= 48 && byte <= 57) return byte - 48
  const lower = byte | 32
  return lower >= 97 && lower <= 102 ? lower - 87 : -1
}
