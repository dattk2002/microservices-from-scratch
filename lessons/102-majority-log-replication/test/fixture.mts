import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { addAbortListener, once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createConnection, createServer as netServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { jsonMedia, exact } from '../contract.mts'
import type { Id } from '../core.mts'
import { seedJson } from '../persistence.mts'

const entrypoint = fileURLToPath(new URL('../node.mts', import.meta.url))

export function latch<T>() {
  let release: (value: T) => void = () => { throw new Error('Latch not initialized') }
  const promise = new Promise<T>(resolve => { release = resolve })
  return { promise, release }
}

export async function within<T>(promise: Promise<T>, ms = 3000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Fixture deadline exceeded')), ms)
    })])
  } finally { clearTimeout(timer) }
}

type Cleanup = () => void | Promise<void>

export async function isolated(run: (directory: string, own: (cleanup: Cleanup) => void) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'lesson-102-'))
  const owners: Cleanup[] = []
  const failures: unknown[] = []
  try {
    await run(directory, cleanup => owners.push(cleanup))
  } catch (error) { failures.push(error) }
  finally {
    for (const cleanup of owners.reverse()) {
      try { await cleanup() } catch (error) { failures.push(error) }
    }
    try { rmSync(directory, { recursive: true, force: true }) } catch (error) { failures.push(error) }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, failures.map(String).join('\n'))
}

export type Own = (cleanup: Cleanup) => void

export function launch(own: Own, directory: string, id: Id, options: {
  seed?: number; port?: number; b?: string; c?: string; bootstrap?: string; file?: string; databasePath?: string
} = {}) {
  const path = options.databasePath ?? join(directory, options.file ?? `${id}.sqlite`)
  const child = spawn(process.execPath, [entrypoint], {
    env: {
      NODE_ID: id, PORT: String(options.port ?? 0), DB_PATH: path,
      BOOTSTRAP: options.bootstrap ?? seedJson(options.seed ?? 0),
      PEER_B_ORIGIN: options.b, PEER_C_ORIGIN: options.c,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const failures: Error[] = []
  const recordError = (error: Error) => { failures.push(error) }
  child.on('error', recordError)
  child.stdout?.on('error', recordError)
  child.stderr?.on('error', recordError)
  const done = latch<{ code: number | null; signal: NodeJS.Signals | null }>()
  child.once('close', (code, signal) => done.release({ code, signal }))
  let becameReady = false
  let expectedRejection = false
  let crashed = false
  let stopping: Promise<void> | undefined
  function stop(): Promise<void> {
    stopping ??= (async () => {
      const terminated = child.exitCode === null && child.signalCode === null && child.kill('SIGTERM')
      const { code, signal } = await within(done.promise, 2000).catch(async () => {
        child.kill('SIGKILL')
        await within(done.promise, 2000)
        throw new Error(`Node ${id} needed SIGKILL during cleanup`)
      })
      if (failures.length) throw new AggregateError(failures, `Node ${id} subprocess or pipe failed`)
      if (crashed && signal === 'SIGKILL') return
      if (expectedRejection && code === 1 && !signal && !becameReady) return
      if (terminated && (code === 0 || (!becameReady && signal === 'SIGTERM'))) return
      throw new Error(`Node ${id} exited unexpectedly (code=${code}, signal=${signal}): ${stderr}`)
    })()
    return stopping
  }
  own(stop)
  let output = ''
  let stderr = ''
  const ready = latch<{ port: number; origin: string }>()
  child.stderr?.setEncoding('utf8').on('data', (data: string) => { stderr = (stderr + data).slice(-8192) })
  child.stdout?.setEncoding('utf8').on('data', (data: string) => {
    output = (output + data).slice(-8192)
    for (const line of output.split('\n').slice(0, -1)) {
      try {
        const value: unknown = JSON.parse(line)
        if (exact(value, ['id', 'port']) && value.id === id && typeof value.port === 'number') {
          becameReady = true
          ready.release({ port: value.port, origin: `http://127.0.0.1:${value.port}` })
        }
      } catch { /* Diagnostics are retained for readiness failures. */ }
    }
  })
  return {
    path, stop,
    async crash() {
      if (!child.kill('SIGKILL')) throw new Error('Could not crash fixture subprocess')
      crashed = true
      const { signal } = await within(done.promise)
      if (signal !== 'SIGKILL') throw new Error('Expected fixture subprocess to be killed')
    },
    async ready() {
      return await within(Promise.race([ready.promise, done.promise.then(() => {
        throw failures[0] ?? new Error(`Node ${id} exited before readiness: ${stderr}`)
      })]))
    },
    async rejected() {
      expectedRejection = true
      const { code } = await within(done.promise)
      if (failures.length) throw new AggregateError(failures, `Node ${id} subprocess or pipe failed`)
      return { code, output, stderr }
    },
  }
}

export function ownedCall<T>(
  own: Own, start: (signal: AbortSignal) => Promise<T>, expectedFailure?: (error: unknown) => boolean,
) {
  const controller = new AbortController()
  const result = Promise.resolve().then(() => start(controller.signal))
  const settled = result.then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error }),
  )
  function cancel(): void { controller.abort() }
  own(async () => {
    cancel()
    const outcome = await settled
    if (outcome.ok) return
    const error = outcome.error
    if (error instanceof Error && error.name === 'AbortError' &&
        (error === controller.signal.reason || error.cause === controller.signal.reason)) return
    if (!expectedFailure?.(error)) throw error
  })
  return { result, cancel }
}

export interface Result { status: number; body: unknown; text: string }
export async function call(origin: string, path: string, payload?: unknown, signal?: AbortSignal): Promise<Result> {
  const body = payload === undefined ? undefined : JSON.stringify(payload)
  return await exchange(origin, path, body, signal)
}

async function exchange(origin: string, path: string, body: string | undefined, signal?: AbortSignal): Promise<Result> {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(new Error('Test HTTP deadline exceeded')), 2000)
  try {
    const outgoing = request(new URL(path, origin), {
      agent: false, signal: signal ? AbortSignal.any([signal, abort.signal]) : abort.signal,
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? { connection: 'close' } : {
        connection: 'close', 'content-type': jsonMedia, 'content-length': Buffer.byteLength(body),
      },
    })
    const requestClosed = latch<void>()
    let socketClosed: Promise<void> | undefined
    let responseClosed: Promise<void> | undefined
    let response: IncomingMessage | undefined
    outgoing.once('close', () => requestClosed.release())
    outgoing.once('socket', socket => {
      const closed = latch<void>()
      socketClosed = closed.promise
      socket.once('close', () => closed.release())
    })
    try {
      return await new Promise<Result>((resolve, reject) => {
        outgoing.on('error', reject)
        outgoing.once('close', () => reject(new Error('HTTP exchange closed before completion')))
        outgoing.once('response', incoming => {
          response = incoming
          const closed = latch<void>()
          responseClosed = closed.promise
          incoming.on('error', reject)
          incoming.once('close', () => {
            closed.release()
            if (!incoming.complete) reject(new Error('Incomplete fixture response'))
          })
          const chunks: Buffer[] = []
          incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
          incoming.once('end', () => {
            try {
              assert.equal(incoming.headers['content-type'], 'application/json;charset=utf-8')
              const text = Buffer.concat(chunks).toString('utf8')
              const value: unknown = JSON.parse(text)
              resolve({ status: incoming.statusCode ?? 0, body: value, text })
            } catch (error) { reject(error) }
          })
        })
        outgoing.end(body)
      })
    } finally {
      response?.destroy()
      outgoing.destroy()
      await within(requestClosed.promise)
      await within(Promise.all([socketClosed, responseClosed]))
    }
  } finally { clearTimeout(timer); abort.abort() }
}

export function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': jsonMedia, 'content-length': Buffer.byteLength(payload), connection: 'close' }).end(payload)
}

export async function fixture(own: Own, handle: (body: unknown, response: ServerResponse, disconnected: Promise<void>) => Promise<void> | void) {
  const failures: unknown[] = []
  const jobs = new Set<Promise<void>>()
  let count = 0
  const server = createServer((req, res) => {
    count++
    const closed = latch<void>()
    res.once('close', () => closed.release())
    const job = (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      await handle(body, res, closed.promise)
    })()
    jobs.add(job)
    void job.catch(error => { failures.push(error); res.destroy() }).finally(() => jobs.delete(job))
  })
  own(async () => {
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    await within(Promise.allSettled(jobs))
    if (failures.length) throw new AggregateError(failures, failures.map(String).join('\n'))
  })
  server.listen(0, '127.0.0.1')
  await within(once(server, 'listening'))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture port')
  return { port: address.port, origin: `http://127.0.0.1:${address.port}`, get count() { return count } }
}

export async function rawPeer(own: Own, reply: (socket: import('node:net').Socket) => void) {
  const sockets = new Set<import('node:net').Socket>()
  const failures: unknown[] = []
  let count = 0
  const server = netServer(socket => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.once('close', () => sockets.delete(socket))
    let data = Buffer.alloc(0)
    socket.on('data', chunk => {
      data = Buffer.concat([data, chunk])
      const end = data.indexOf('\r\n\r\n')
      if (end < 0) return
      const length = Number(/content-length: (\d+)/i.exec(data.toString('latin1', 0, end))?.[1])
      if (data.length < end + 4 + length) return
      socket.removeAllListeners('data')
      count++
      try { reply(socket) } catch (error) { failures.push(error); socket.destroy() }
    })
  })
  own(async () => {
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      for (const socket of sockets) socket.destroy()
    })
    if (failures.length) throw new AggregateError(failures, failures.map(String).join('\n'))
  })
  server.listen(0, '127.0.0.1')
  await within(once(server, 'listening'))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing raw peer port')
  return { origin: `http://127.0.0.1:${address.port}`, get count() { return count } }
}

export async function rawCall(
  port: number, wire: string | Buffer, tail?: { body: string; afterMs: number }, signal?: AbortSignal,
): Promise<string> {
  const timer = new AbortController()
  signal?.throwIfAborted()
  const socket = createConnection({ port, host: '127.0.0.1' })
  const closed = latch<void>()
  socket.once('close', () => closed.release())
  let cancellation: Disposable | undefined
  let tailTask: Promise<{ error: unknown } | undefined> | undefined
  let resultFailure: { error: unknown } | undefined
  try {
    return await within(new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = []
      socket.on('error', reject)
      socket.on('data', chunk => chunks.push(chunk))
      socket.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      if (signal) cancellation = addAbortListener(signal, () => {
        reject(signal.reason)
        socket.destroy()
      })
      socket.once('connect', () => {
        try {
          socket.write(wire)
          if (tail) {
            tailTask = delay(tail.afterMs, undefined, { signal: timer.signal })
              .then(() => { socket.write(tail.body); return undefined })
              .catch((error: unknown) => {
                if (error instanceof Error && error.name === 'AbortError' && error.cause === timer.signal.reason) return
                reject(error)
                return { error }
              })
          }
        } catch (error) { reject(error) }
      })
    }))
  } catch (error) {
    resultFailure = { error }
    throw error
  } finally {
    cancellation?.[Symbol.dispose]()
    timer.abort()
    socket.destroy()
    const [, tailFailure] = await Promise.all([closed.promise, tailTask])
    if (tailFailure && (!resultFailure || !Object.is(resultFailure.error, tailFailure.error))) {
      if (resultFailure) throw new AggregateError([resultFailure.error, tailFailure.error], 'Raw result and tail both failed')
      throw tailFailure.error
    }
  }
}
