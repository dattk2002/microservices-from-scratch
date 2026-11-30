import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Duplex } from 'node:stream'
import { decodeJson, envelope, Fault, invalid, jsonMedia, timeout, tooLarge, upstream, wireLimit } from './contract.mts'

const host = '127.0.0.1'
const separator = Buffer.from('\r\n\r\n')
const relevant = new Set([
  'host', 'content-length', 'transfer-encoding', 'content-type', 'content-encoding', 'trailer', 'upgrade', 'expect', 'connection',
])

export interface Reply { status: number; body: unknown; allow?: string }
export interface Budget { signal: AbortSignal; check(): void; replyEarly?(reply: Reply): void }

export function budget(caller: AbortSignal) {
  const expires = performance.now() + 500
  const deadline = new AbortController()
  const lifecycle = new AbortController()
  const timer = setTimeout(() => deadline.abort(timeout()), 500)
  const signal = AbortSignal.any([caller, deadline.signal, lifecycle.signal])
  return {
    signal,
    check(): void {
      caller.throwIfAborted()
      if (performance.now() >= expires) throw timeout()
      signal.throwIfAborted()
    },
    close(): void { clearTimeout(timer); lifecycle.abort() },
  }
}

class WireHead {
  #length = 0
  #started = false
  #separatorLength = 0
  complete = false
  oversized = false
  trailing = false

  push(bytes: Buffer): Buffer {
    if (this.complete) return bytes
    if (!this.oversized) {
      for (let offset = 0; offset < bytes.length; offset++) {
        if (++this.#length > wireLimit) {
          this.oversized = true
          break
        }
        const byte = bytes[offset]
        // Leading blank lines count even if the parser ignores them.
        if (!this.#started && (byte === 13 || byte === 10)) continue
        this.#started = true
        if (byte === separator[this.#separatorLength]) this.#separatorLength++
        else this.#separatorLength = byte === 13 ? 1 : 0
        if (this.#separatorLength === separator.length) {
          this.complete = true
          const tail = bytes.subarray(offset + 1)
          this.trailing = tail.length !== 0
          return tail
        }
      }
    }
    return bytes.subarray(bytes.length)
  }
}

function fields(message: IncomingMessage): Map<string, string> {
  const headers = new Map<string, string>()
  for (let offset = 0; offset < message.rawHeaders.length; offset += 2) {
    const name = message.rawHeaders[offset]?.toLowerCase()
    const value = message.rawHeaders[offset + 1]
    if (!name || value === undefined || !relevant.has(name)) continue
    if (headers.has(name)) throw new Fault(400, 'duplicate_header')
    headers.set(name, value.replace(/^[ \t]+|[ \t]+$/g, ''))
  }
  return headers
}

export function framing(headers: Map<string, string>, httpVersion: string): number | 'chunked' | undefined {
  const length = headers.get('content-length')
  const transfer = headers.get('transfer-encoding')
  if (headers.has('trailer') || (transfer !== undefined && (httpVersion !== '1.1' || transfer.toLowerCase() !== 'chunked' || length !== undefined))
    || (length !== undefined && !/^\d+$/.test(length))) throw invalid()
  return transfer !== undefined ? 'chunked' : length === undefined ? undefined : Number(length)
}

function requireMedia(headers: Map<string, string>, peer: boolean): void {
  const media = headers.get('content-type') ?? ''
  const valid = peer ? /^application\/json[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8")$/i
    : /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i
  if (!valid.test(media) || (headers.get('content-encoding')?.toLowerCase() ?? 'identity') !== 'identity') {
    throw new Fault(415, 'unsupported_media_type')
  }
}

function upgrade(headers: Map<string, string>): boolean {
  return headers.has('upgrade') || headers.has('expect')
    || /(?:^|,)\s*upgrade\s*(?:,|$)/i.test(headers.get('connection') ?? '')
}

function ignoreError(): void {}

export function readBytes(message: IncomingMessage, scope: Budget): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    function detach(): void {
      message.off('data', data)
      message.off('end', end)
      message.off('close', closed)
      message.off('error', failedEvent)
      scope.signal.removeEventListener('abort', abort)
    }
    function fail(error: unknown): void {
      detach()
      message.pause()
      reject(error)
    }
    function failedEvent(error: unknown): void {
      try { scope.check() } catch (priorityError) { error = priorityError }
      fail(error)
    }
    function abort(): void { failedEvent(scope.signal.reason) }
    function closed(): void { failedEvent(invalid()) }
    function data(chunk: Buffer): void {
      try {
        scope.check()
        total += chunk.length
        if (total > wireLimit) throw tooLarge()
        chunks.push(chunk)
      } catch (error) { fail(error) }
    }
    function end(): void {
      try {
        scope.check()
        if (!message.complete || message.rawTrailers.length !== 0) throw invalid()
        detach()
        resolve(Buffer.concat(chunks, total))
      } catch (error) { fail(error) }
    }
    scope.check()
    if (message.destroyed) return closed()
    message.on('data', data)
    message.once('end', end)
    message.once('close', closed)
    message.once('error', failedEvent)
    scope.signal.addEventListener('abort', abort, { once: true })
  })
}

export function peerOrigin(raw: string): URL {
  const url = new URL(raw)
  if (url.hostname !== host || (url.protocol !== 'http:' && url.protocol !== 'https:')
    || url.username || url.password || url.href !== url.origin + '/') throw new Error('Invalid peer origin')
  return url
}

export function configuredPort(raw: string): number {
  if (!/^\d+$/.test(raw) || Number(raw) > 65535) throw new Error('Invalid PORT')
  return Number(raw)
}

function faultReply(error: unknown, allow?: string): Reply {
  if (error instanceof Fault) return { status: error.status, body: envelope(error.message), allow: error.status === 405 ? allow : undefined }
  return { status: 500, body: envelope('internal_error') }
}

function send(res: ServerResponse, reply: Reply): void {
  const bytes = Buffer.from(JSON.stringify(reply.body))
  res.setHeader('content-type', jsonMedia)
  res.setHeader('content-length', bytes.length)
  if (reply.allow) res.setHeader('allow', reply.allow)
  res.writeHead(reply.status).end(bytes)
}

export type Route = '/state' | '/entries' | '/replicate' | '/append-entries'

export async function serve(id: string, port: number, routes: ReadonlyMap<string, Route>,
  handler: (route: Route, read: () => Promise<unknown>, caller: AbortSignal, scope: Budget) => Promise<Reply>,
  checkPort: (port: number) => void): Promise<void> {
  const shutdown = new AbortController()
  const sockets = new Set<Duplex>()
  const requests = new Set<Promise<void>>()
  const heads = new WeakMap<Duplex, WireHead>()
  const used = new WeakSet<Duplex>()
  function route(req: IncomingMessage): Route {
    if (!heads.get(req.socket)?.complete) throw new Fault(431, 'headers_too_large')
    const path = req.url?.split('?')[0]
    if (req.method === 'CONNECT') throw new Fault(405, 'method_not_allowed')
    const match = path && routes.get(path)
    if (!match) throw new Fault(404, 'not_found')
    if (req.url !== path) throw new Fault(400, 'invalid_query')
    if (req.method !== (match === '/state' ? 'GET' : 'POST')) throw new Fault(405, 'method_not_allowed')
    return match
  }
  function allow(req: IncomingMessage): string {
    return req.method === 'CONNECT' ? 'GET, POST' : req.url === '/state' ? 'GET' : 'POST'
  }
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (used.has(req.socket)) return
    used.add(req.socket)
    res.shouldKeepAlive = false
    res.setHeader('connection', 'close')
    const disconnected = new AbortController()
    const caller = AbortSignal.any([shutdown.signal, disconnected.signal])
    res.once('close', () => { if (!res.writableFinished) disconnected.abort() })
    req.on('error', ignoreError)
    res.on('error', ignoreError)
    try {
      const path = route(req)
      const headers = fields(req)
      const frame = framing(headers, req.httpVersion)
      if (upgrade(headers)) throw invalid()
      if (path === '/state') {
        if ((frame ?? 0) !== 0 || heads.get(req.socket)?.trailing) throw invalid()
      } else {
        requireMedia(headers, false)
        if (typeof frame === 'number' && frame > wireLimit) throw tooLarge()
        if (frame === undefined) throw invalid()
      }
      const scope = budget(caller)
      try {
        function respond(response: Reply): void {
          if (!caller.aborted && !res.destroyed && !res.headersSent) send(res, response)
        }
        const response = await handler(path, async () => decodeJson(await readBytes(req, scope)), caller, {
          ...scope, replyEarly: respond,
        })
        respond(response)
      } finally { scope.close() }
    } catch (error) {
      if (!caller.aborted && !res.destroyed && !res.headersSent) send(res, faultReply(error, allow(req)))
    }
  }
  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    const task = handle(req, res).catch(() => { res.destroy() })
    requests.add(task)
    void task.then(() => requests.delete(task))
  }
  const server = createServer({ maxHeaderSize: wireLimit, connectionsCheckingInterval: 500 }, onRequest)
  server.maxHeadersCount = 0
  server.headersTimeout = 3000
  server.requestTimeout = 4000
  server.setTimeout(4000, socket => socket.destroy())
  server.on('checkContinue', onRequest)
  server.on('checkExpectation', onRequest)
  const detached = (req: IncomingMessage, socket: Duplex): void => {
    if (used.has(socket)) { socket.destroy(); return }
    socket.on('error', ignoreError)
    const timer = setTimeout(() => socket.destroy(), 500)
    socket.once('close', () => clearTimeout(timer))
    let reply: Reply
    try {
      route(req)
      fields(req)
      reply = faultReply(invalid())
    } catch (error) { reply = faultReply(error, allow(req)) }
    const body = JSON.stringify(reply.body)
    const methods = reply.allow ? `Allow: ${reply.allow}\r\n` : ''
    socket.end(`HTTP/1.1 ${reply.status} Rejected\r\nConnection: close\r\n${methods}Content-Type: ${jsonMedia}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  }
  server.on('connect', detached)
  server.on('upgrade', detached)
  server.on('connection', socket => {
    const head = new WireHead()
    heads.set(socket, head)
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    function observe(bytes: Buffer): void {
      head.push(bytes)
      if (head.complete || head.oversized) socket.off('data', observe)
    }
    socket.prependListener('data', observe)
  })
  function stop(): void {
    shutdown.abort()
    server.close()
    for (const socket of sockets) socket.destroy()
  }
  try {
    checkPort(port)
    server.listen(port, host)
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing listener port')
    checkPort(address.port)
    const closed = once(server, 'close')
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    console.log(JSON.stringify({ id, port: address.port }))
    await closed
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      shutdown.abort()
      for (const socket of sockets) socket.destroy()
    })
    await Promise.all(requests)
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

  constructor(length: number | 'chunked') {
    if (typeof length === 'number') {
      this.#total = this.#remaining = length
      this.#state = length === 0 ? 'done' : 'data'
    }
    this.#fixed = length !== 'chunked'
  }

  complete(decodedLength: number): boolean { return this.#state === 'done' && this.#total === decodedLength }

  push(bytes: Buffer): 'invalid' | 'pending' | 'done' {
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
    return this.#state === 'invalid' || this.#state === 'done' ? this.#state : 'pending'
  }
}

function hexDigit(byte: number): number {
  if (byte >= 48 && byte <= 57) return byte - 48
  const lower = byte | 32
  return lower >= 97 && lower <= 102 ? lower - 87 : -1
}

export function firstResponse<T>(resolve: (result: Promise<T>) => void, reject: (error: unknown) => void) {
  // Node can emit informational and final headers during the same socket read.
  let claimed = false
  return {
    fail(error: unknown): void {
      if (claimed) return
      claimed = true
      reject(error)
    },
    receive(parse: () => Promise<T>, discard: () => void): void {
      if (claimed) {
        discard()
        return
      }
      claimed = true
      resolve(parse())
    },
  }
}

export async function forward(origin: URL, payload: unknown, scope: Budget, signal: AbortSignal): Promise<Reply> {
  const bytes = Buffer.from(JSON.stringify(payload))
  const head = new WireHead()
  let wire: PeerBody | undefined
  let firstBodyBytes: Buffer | undefined
  let invalidWire = false
  const terminal = new AbortController()
  const bodySignal = AbortSignal.any([signal, terminal.signal])
  const wireFailure = upstream()
  try {
    scope.check()
    signal.throwIfAborted()
    const request = origin.protocol === 'https:' ? httpsRequest : httpRequest
    const outgoing = request(origin, {
      path: '/append-entries', method: 'POST', agent: false, maxHeaderSize: wireLimit, signal,
      headers: { connection: 'close', 'content-type': jsonMedia, 'content-length': bytes.length, 'accept-encoding': 'identity' },
    })
    outgoing.maxHeadersCount = 0
    try {
      function observeBody(observer: PeerBody, part: Buffer): void {
        if (observer.push(part) !== 'invalid' || terminal.signal.aborted) return
        try {
          scope.check()
          signal.throwIfAborted()
          terminal.abort(wireFailure)
        } catch (error) {
          terminal.abort(error)
        }
        outgoing.destroy()
      }

      async function receive(incoming: IncomingMessage): Promise<Reply> {
        try {
          if (!head.complete || (incoming.statusCode !== 200 && incoming.statusCode !== 409)) throw upstream()
          const headers = fields(incoming)
          if (upgrade(headers)) throw upstream()
          requireMedia(headers, true)
          const frame = framing(headers, incoming.httpVersion)
          if (frame === undefined || (typeof frame === 'number' && frame > wireLimit)) throw upstream()
          // The response event follows the raw observer on the same socket read.
          // Feed its body tail before awaiting further data.
          wire = new PeerBody(frame)
          if (firstBodyBytes) observeBody(wire, firstBodyBytes)
          firstBodyBytes = undefined
          bodySignal.throwIfAborted()
          const body = await readBytes(incoming, { ...scope, signal: bodySignal })
          if (invalidWire || !wire.complete(body.length)) throw upstream()
          const reply = { status: incoming.statusCode, body: decodeJson(body) }
          scope.check()
          signal.throwIfAborted()
          return reply
        } finally { incoming.destroy() }
      }
      return await new Promise<Reply>((resolve, reject) => {
        const events = firstResponse<Reply>(resolve, reject)
        outgoing.once('socket', socket => socket.prependListener('data', (chunk: Buffer) => {
          const part = head.push(chunk)
          if (wire) observeBody(wire, part)
          else if (head.complete) firstBodyBytes = part
          if (head.oversized) outgoing.destroy(upstream())
        }))
        outgoing.on('error', error => { invalidWire = true; events.fail(error) })
        outgoing.once('close', () => events.fail(upstream()))
        outgoing.once('information', () => {
          invalidWire = true
          events.fail(upstream())
          outgoing.destroy()
        })
        outgoing.once('upgrade', (_, socket) => { socket.destroy(); events.fail(upstream()) })
        outgoing.once('response', response => {
          response.on('error', ignoreError)
          events.receive(() => receive(response), () => response.destroy())
        })
        outgoing.end(bytes)
      })
    } finally { outgoing.destroy() }
  } catch {
    if (terminal.signal.reason === wireFailure) throw wireFailure
    scope.check()
    signal.throwIfAborted()
    throw upstream()
  }
}
