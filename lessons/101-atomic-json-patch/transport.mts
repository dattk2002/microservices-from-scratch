import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Duplex } from 'node:stream'
import { URL } from 'node:url'
import {
  Fault, etag, exact, hasMedia, jsonMedia, parseMatch, patchMedia, tooLarge, trimOws, validateDocument, version, wireLimit,
} from './contract.mts'
import { decodeJson } from './json.mts'
import { parseOperations } from './patch.mts'
import type { Json } from './patch.mts'
import { PeerBody, WireHead } from './wire.mts'

const host = '127.0.0.1'
const relevant = new Set([
  'host', 'content-length', 'transfer-encoding', 'content-type', 'content-encoding',
  'trailer', 'if-match', 'etag', 'expect', 'upgrade', 'connection',
])

export type Call = { method: 'GET' }
  | { method: 'PATCH', expected: number, operations: unknown, bytes: Buffer }
export type Snapshot = { version: number, document: Json }
type Reply = { status: number, body: unknown, tag?: string }

function fields(raw: string[]): Map<string, string> {
  const result = new Map<string, string>()
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i]?.toLowerCase()
    const value = raw[i + 1]
    if (!name || value === undefined || !relevant.has(name)) continue
    if (result.has(name)) throw new Fault(400, 'duplicate_header')
    result.set(name, trimOws(value))
  }
  return result
}

function framing(headers: Map<string, string>): number | undefined {
  const length = headers.get('content-length')
  const transfer = headers.get('transfer-encoding')
  if (headers.has('trailer') || (transfer !== undefined && (transfer.toLowerCase() !== 'chunked' || length !== undefined))
    || (length !== undefined && !/^[0-9]+$/.test(length))) throw new Fault(400, 'invalid_body')
  return length === undefined ? undefined : Number(length)
}

function requireMedia(headers: Map<string, string>, media: string, requireCharset = false): void {
  const encoding = headers.get('content-encoding')
  if (!hasMedia(headers.get('content-type'), media, requireCharset) || (encoding !== undefined && encoding.toLowerCase() !== 'identity')) {
    throw new Fault(415, 'unsupported_media_type')
  }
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
    if (req.url?.split('?')[0] !== '/document') throw new Fault(404, 'not_found')
    if (req.url !== '/document') throw new Fault(400, 'invalid_query')
  }
  if (req.method !== 'GET' && req.method !== 'PATCH') throw new Fault(405, 'method_not_allowed')
}

async function parseCall(req: IncomingMessage, signal: AbortSignal): Promise<Call> {
  route(req)
  const headers = fields(req.rawHeaders)
  if (headers.has('expect') || headers.has('upgrade') || /(?:^|,)\s*upgrade\s*(?:,|$)/i.test(headers.get('connection') ?? '')) {
    throw new Fault(400, 'invalid_body')
  }
  const length = framing(headers)
  if (req.method === 'GET') {
    if ((length ?? 0) !== 0 || headers.has('transfer-encoding')) throw new Fault(400, 'invalid_body')
    return { method: 'GET' }
  }
  const expected = parseMatch(headers.get('if-match'))
  requireMedia(headers, patchMedia)
  if (length !== undefined && length > wireLimit) tooLarge()
  const bytes = await readBytes(req, signal)
  const operations = decodeJson(bytes)
  parseOperations(operations)
  return { method: 'PATCH', expected, operations, bytes }
}

function envelope(code: string): unknown { return { error: { code, message: code } } }

function send(res: ServerResponse, reply: Reply): void {
  const bytes = Buffer.from(JSON.stringify(reply.body))
  res.setHeader('content-type', jsonMedia)
  res.setHeader('content-length', bytes.length)
  if (reply.tag !== undefined) res.setHeader('etag', reply.tag)
  if (reply.status === 405) res.setHeader('allow', 'GET, PATCH')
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
  socket.on('error', ignoreError)
  const timer = setTimeout(() => socket.destroy(), 500)
  socket.once('close', () => clearTimeout(timer))
  let fault: unknown
  try {
    requireWireHead(head)
    route(req)
    fields(req.rawHeaders)
    fault = new Fault(400, 'invalid_body')
  } catch (error) {
    fault = error
  }
  const { status, body } = errorReply(fault)
  const text = JSON.stringify(body)
  const allow = status === 405 ? 'Allow: GET, PATCH\r\n' : ''
  socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n${allow}Content-Type: ${jsonMedia}\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`)
}

export function configuredPort(fallback: number): number {
  const raw = process.env.PORT ?? String(fallback)
  if (!/^\d+$/.test(raw) || Number(raw) > 65535) throw new Error('Invalid PORT')
  return Number(raw)
}

export function storeOrigin(value: string): URL {
  const url = new URL(value)
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.hostname !== host
    || url.username || url.password || url.href !== url.origin + '/') throw new Error('Invalid STORE_ORIGIN')
  return url
}

export function requireDistinct(port: number, peer: URL): void {
  const peerPort = Number(peer.port || (peer.protocol === 'https:' ? 443 : 80))
  if (port === peerPort) throw new Error('Gateway and store ports must differ')
}

export async function serve(service: string, port: number,
  handler: (call: Call, signal: AbortSignal) => Reply | Promise<Reply>, peer?: URL): Promise<void> {
  const shutdown = new AbortController()
  const sockets = new Set<Duplex>()
  const heads = new WeakMap<Duplex, WireHead>()
  const used = new WeakSet<Duplex>()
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
  const server = createServer({ maxHeaderSize: wireLimit, connectionsCheckingInterval: 500 }, (req, res) => {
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
    if (used.has(socket)) socket.destroy()
    else detached(req, socket, heads.get(socket))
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

export function snapshotReply(snapshot: Snapshot): Reply {
  return { status: 200, tag: etag(snapshot.version), body: snapshot }
}

function upstreamFailure(): never { throw new Fault(502, 'upstream_failure') }

function peerReply(call: Call, incoming: IncomingMessage, headers: Map<string, string>, body: unknown): Reply {
  const status = incoming.statusCode
  const tag = headers.get('etag')
  if (status === 200) {
    if (!exact(body, ['version', 'document']) || !version(body.version) || tag !== etag(body.version)
      || (call.method === 'PATCH' && body.version !== call.expected + 1)) upstreamFailure()
    validateDocument(body.document)
    return snapshotReply({ version: body.version, document: body.document })
  }
  if (call.method !== 'PATCH' || tag !== undefined) upstreamFailure()
  const code = status === 409 ? 'patch_conflict' : status === 412 ? 'precondition_failed' : status === 413 ? 'too_large' : undefined
  if (code === undefined || status === undefined || !exact(body, ['error']) || !exact(body.error, ['code', 'message'])
    || body.error.code !== code || body.error.message !== code) upstreamFailure()
  return { status, body: envelope(code) }
}

export async function forward(origin: URL, call: Call, caller: AbortSignal): Promise<Reply> {
  const expires = performance.now() + 500
  const deadline = new AbortController()
  const timeout = new Fault(504, 'timeout')
  const timer = setTimeout(() => deadline.abort(timeout), 500)
  const signal = AbortSignal.any([caller, deadline.signal])
  const headers: Record<string, string> = { accept: jsonMedia, 'accept-encoding': 'identity', connection: 'close' }
  if (call.method === 'PATCH') {
    headers['if-match'] = etag(call.expected)
    headers['content-type'] = patchMedia
    headers['content-length'] = String(call.bytes.length)
  }

  try {
    signal.throwIfAborted()
    const request = origin.protocol === 'https:' ? httpsRequest : httpRequest
    const outgoing = request(origin, {
      path: '/document', method: call.method, headers, maxHeaderSize: wireLimit, agent: false, signal,
    })
    try {
      let wireError = false
      const head = new WireHead()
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
            const length = framing(received)
            if (length === undefined ? !received.has('transfer-encoding') : length > wireLimit) upstreamFailure()
            const wireBody = new PeerBody(length)
            bodyObserver = wireBody
            if (firstBodyBytes) wireBody.push(firstBodyBytes)
            firstBodyBytes = undefined
            resolve({ incoming: response, received, length, wireBody })
          } catch (error) {
            reject(error)
          }
        })
        outgoing.end(call.method === 'PATCH' ? call.bytes : undefined)
      })
      try {
        const status = incoming.statusCode
        if (status !== 200 && (call.method !== 'PATCH' || (status !== 409 && status !== 412 && status !== 413))) upstreamFailure()
        requireMedia(received, 'application/json', true)
        const bytes = await readBytes(incoming, signal)
        if (wireError || !wireBody.complete || (length !== undefined && length !== bytes.length)) upstreamFailure()
        const reply = peerReply(call, incoming, received, decodeJson(bytes))
        if (performance.now() >= expires) throw timeout
        signal.throwIfAborted()
        return reply
      } finally {
        incoming.destroy()
      }
    } finally {
      outgoing.destroy()
    }
  } catch {
    if (performance.now() >= expires || deadline.signal.aborted) throw timeout
    upstreamFailure()
  } finally {
    clearTimeout(timer)
  }
}
