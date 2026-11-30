import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { once } from 'node:events'

export function escapeStrings(text: string): string {
  return text.replace(/"(?:[^"\\]|\\.)*"/gu, token => {
    const decoded: unknown = JSON.parse(token)
    if (typeof decoded !== 'string') throw new Error('Expected string token')
    return '"' + decoded.split('').map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '"'
  })
}

const valid = '{"version":1,"document":{"ok":true,"n":null,"f":0.5}}'
const business = new Map([
  ['conflict', [409, 'patch_conflict']],
  ['stale', [412, 'precondition_failed']],
  ['large', [413, 'too_large']],
])

function responseBytes(status: number, body: string | Buffer, headers: string[], length?: number): Buffer {
  const bytes = typeof body === 'string' ? Buffer.from(body) : body
  return Buffer.concat([
    Buffer.from(`HTTP/1.1 ${status} Fixture\r\nConnection: close\r\nContent-Length: ${length ?? bytes.length}\r\n${headers.join('\r\n')}\r\n\r\n`, 'latin1'),
    bytes,
  ])
}

function raw(res: ServerResponse, status: number, body: string | Buffer, headers: string[], length?: number): void {
  res.socket?.end(responseBytes(status, body, headers, length))
}

if (import.meta.main) {
  let mode = 'good'
  let requests = 0
  let pending = 0
  const failures: string[] = []
  const destination = process.env.REDIRECT_ORIGIN
  const media = 'application/json;charset=utf-8'
  const standard = [`Content-Type: ${media}`, 'ETag: "v1"']
  function safely(res: ServerResponse, callback: () => void): void {
    try {
      callback()
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Non-Error fixture exception'
      if (failures.length < 8) failures.push(detail.slice(0, 512))
      res.destroy()
    }
  }
  function reply(req: IncomingMessage, res: ServerResponse): void {
    if (req.url === '/count') {
      res.end(JSON.stringify({ requests, pending, failures }))
      return
    }
    if (req.url?.startsWith('/mode/')) {
      mode = req.url.slice(6)
      res.end()
      return
    }
    requests++
    const businessKey = mode.replace(/^wrong-|^primitive-|^array-|^extra-|^message-|^bare-/, '')
    const semantic = business.get(businessKey)
    if (semantic) {
      const [status, code] = semantic
      if (typeof status !== 'number' || typeof code !== 'string') throw new Error('Invalid fixture mode')
      const error = mode.startsWith('wrong-') ? 'internal_error' : code
      const body = mode.startsWith('primitive-') ? 'false' : mode.startsWith('array-') ? '[]'
        : JSON.stringify({ error: { code: error, message: mode.startsWith('message-') ? 'mismatch' : error },
          ...(mode.startsWith('extra-') ? { extra: true } : {}) })
      raw(res, status, body, [`Content-Type: ${mode.startsWith('bare-') ? 'application/json' : media}`])
      return
    }
    switch (mode) {
      case 'stall-body':
      case 'hold':
        res.once('close', () => pending--)
        pending++
        if (mode === 'stall-body') {
          res.writeHead(200, { 'Content-Type': media, 'Content-Length': Buffer.byteLength(valid) })
          res.flushHeaders()
        }
        return
      case 'fault': throw new Error('Intentional fixture callback fault')
      case 'fault-after-response': {
        res.socket?.end(responseBytes(200, valid, standard), () => safely(res, () => {
          throw new Error('Intentional fixture fault after response')
        }))
        return
      }
      case 'fault-timer': {
        let timer: NodeJS.Timeout | undefined
        res.once('close', () => clearTimeout(timer))
        timer = setTimeout(() => safely(res, () => { throw new Error('Intentional fixture timer fault') }), 0)
        return
      }
      case 'complete-without-fin': {
        const socket = res.socket
        if (!socket) throw new Error('Missing fixture socket')
        socket.once('close', () => pending--)
        pending++
        socket.write(responseBytes(200, valid, standard))
        return
      }
      case 'slow-eof': {
        let headers: NodeJS.Timeout | undefined
        let eof: NodeJS.Timeout | undefined
        res.once('close', () => {
          clearTimeout(headers)
          clearTimeout(eof)
        })
        headers = setTimeout(() => safely(res, () => {
          res.writeHead(200, { 'Content-Type': media, ETag: '"v1"', Connection: 'close' })
          res.write(valid)
        }), 200)
        eof = setTimeout(() => safely(res, () => res.end()), 650)
        return
      }
      case 'chunked-exact':
      case 'chunked-oversize':
        res.writeHead(200, { 'Content-Type': media, ETag: '"v1"', Connection: 'close' })
        res.write(valid.padEnd(4096))
        res.end(' '.repeat(mode === 'chunked-exact' ? 4096 : 4097))
        return
      case 'nbsp-mime':
        raw(res, 200, valid, ['Content-Type: \u00a0application/json;charset=utf-8', 'ETag: "v1"'])
        return
      case 'drop': res.destroy(); return
      case 'redirect': raw(res, 307, '', [`Location: ${destination}/document`]); return
      case 'misdirected': raw(res, 421, valid, standard); return
      case 'bare':
        raw(res, 200, valid, ['Content-Type: application/json', 'ETag: "v1"'])
        return
      case 'mime': raw(res, 200, valid, ['Content-Type: application/json-patch+json', 'ETag: "v1"']); return
      case 'encoding': raw(res, 200, valid, [...standard, 'Content-Encoding: gzip']); return
      case 'wrong-tag': raw(res, 200, valid, [standard[0] ?? '', 'ETag: "v2"']); return
      case 'wrong-version': raw(res, 200, '{"version":2,"document":null}', [standard[0] ?? '', 'ETag: "v2"']); return
      case 'extra': raw(res, 200, '{"version":1,"document":false,"extra":null}', standard); return
      case 'duplicate-json': raw(res, 200, '{"version":1,"document":{"x":1,"\\u0078":2}}', standard); return
      case 'utf8': raw(res, 200, Buffer.concat([Buffer.from('{"version":1,"document":"'), Buffer.from([0xc3]), Buffer.from('"}')]), standard); return
      case 'incomplete': raw(res, 200, valid, standard, Buffer.byteLength(valid) + 20); return
      case 'two-final': {
        const response = responseBytes(200, valid, standard)
        res.socket?.end(Buffer.concat([response, response]))
        return
      }
      case 'headers-exact':
      case 'headers-oversize':
      case 'headers-many': {
        const base = responseBytes(200, valid, [...standard, 'X:x']).length - Buffer.byteLength(valid)
        const extra = (mode === 'headers-exact' ? 8192 : 8193) - base
        const fields = mode === 'headers-many' ? Array<string>(2100).fill('X:') : ['X:' + ' '.repeat(extra) + 'x']
        raw(res, 200, valid, [...standard, ...fields])
        return
      }
      case 'late-duplicate': raw(res, 200, valid, [...standard, ...Array.from({ length: 2010 }, () => 'X:'), 'ETag: "v1"']); return
      case 'exact':
      case 'oversize': {
        const escaped = escapeStrings(JSON.stringify({ version: 1, document: Array.from({ length: 6 }, () => 'é'.repeat(120)) }))
        raw(res, 200, escaped.padEnd(mode === 'exact' ? 8192 : 8193), standard)
        return
      }
      case 'upgrade':
        res.socket?.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: example\r\n\r\n')
        return
      default: raw(res, 200, valid, standard)
    }
  }

  const server = createServer((req, res) => {
    req.on('error', () => res.destroy())
    req.once('end', () => safely(res, () => reply(req, res)))
    req.resume()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture address')
  console.log(JSON.stringify({ port: address.port }))
}
