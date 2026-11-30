import { spawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { once } from 'node:events'
import { createConnection } from 'node:net'
import { createInterface } from 'node:readline'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const folder = new URL('../', import.meta.url)
type Owner = Pick<TestContext, 'after'>
const scopes = new WeakMap<Owner, (() => Promise<void>)[]>()

export function cleanup(t: Owner, release: () => Promise<void>): void {
  const registered = scopes.get(t)
  if (registered) {
    registered.push(release)
    return
  }
  const stack = [release]
  scopes.set(t, stack)
  t.after(async () => {
    const errors: unknown[] = []
    for (const dispose of stack.reverse()) {
      try { await dispose() } catch (error) { errors.push(error) }
    }
    if (errors.length) throw new AggregateError(errors, 'Fixture cleanup failed: ' + errors.map(String).join(' | '))
  })
}

export async function child(t: Owner, args: string[], env: Record<string, string> = {},
  spawnChild: (command: string, args: string[], options: SpawnOptions) => ChildProcess = spawn) {
  const processChild = spawnChild(process.execPath, args, {
    cwd: fileURLToPath(folder), env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let firstError: Error | undefined
  let observed = false
  const failed = new Promise<never>((_resolve, reject) => {
    processChild.on('error', (error: Error) => {
      firstError ??= error
      reject(error)
    })
  })
  function acknowledge(error: unknown): void {
    if (firstError && error === firstError) observed = true
  }
  type Outcome = { code: number | null, signal: NodeJS.Signals | null }
  const closed = new Promise<Outcome>(resolve => {
    processChild.once('close', (code, signal) => resolve({ code, signal }))
  })
  const exited = Promise.race([closed, failed])
  // Readiness and exit checks may attach after an asynchronous spawn failure.
  void exited.catch(() => {})

  const spawned = processChild.pid !== undefined && (processChild.exitCode === null || processChild.exitCode >= 0)
  let terminated = false
  let forced = false
  let expectedExit: Outcome | undefined
  function acknowledgeExit(outcome: Outcome): void {
    expectedExit = outcome
  }
  async function stop(): Promise<void> {
    if (!spawned) {
      if (firstError && !observed) throw firstError
      return
    }
    let timer: NodeJS.Timeout | undefined
    try {
      const stopped = new Promise<Outcome>((resolve, reject) => {
        if (processChild.exitCode === null && processChild.signalCode === null && processChild.kill('SIGTERM')) {
          terminated = true
          timer = setTimeout(() => {
            if (processChild.exitCode !== null || processChild.signalCode !== null) return
            try { forced = processChild.kill('SIGKILL') || forced } catch (error) { reject(error) }
          }, 1000)
        }
        void closed.then(resolve)
      })
      const outcome = await within(stopped, 2000)
      if (firstError && !observed) throw firstError
      const { code, signal } = outcome
      if (forced || (outcome !== expectedExit && code !== 0 && !(terminated && signal === 'SIGTERM'))) {
        throw new Error(`Unexpected child exit: code=${code}, signal=${signal}${forced ? ' after SIGKILL fallback' : ''}`)
      }
    } finally {
      clearTimeout(timer)
    }
  }
  cleanup(t, stop)
  const { stdout: output, stderr: errors } = processChild
  const reportPipeError = (error: Error) => processChild.emit('error', error)
  output?.on('error', reportPipeError)
  errors?.on('error', reportPipeError)
  if (!output || !errors) {
    if (!spawned) {
      try {
        await within(exited, 2000)
      } catch (error) {
        acknowledge(error)
        throw error
      }
    }
    throw new Error('Child output pipes unavailable')
  }
  let stdout = ''
  let stderr = ''
  const outputLimit = 8192
  output.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk.slice(0, outputLimit - stdout.length) })
  errors.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk.slice(0, outputLimit - stderr.length) })
  return { stream: output, exited, stop, acknowledge, acknowledgeExit, output: () => ({ stdout, stderr }) }
}

export async function start(t: TestContext, entry: string, env: Record<string, string> = {}) {
  const proc = await child(t, [entry], { PORT: '0', ...env })
  const abort = new AbortController()
  let lines: ReturnType<typeof createInterface> | undefined
  let timer: NodeJS.Timeout | undefined
  try {
    timer = setTimeout(() => abort.abort(), 2500)
    lines = createInterface({ input: proc.stream })
    const first = await Promise.race([
      once(lines, 'line', { signal: abort.signal }).then(([line]): unknown => JSON.parse(line)),
      proc.exited.then(code => { throw new Error(`Child exited: ${JSON.stringify(code)} ${proc.output().stderr}`) }),
    ])
    if (typeof first !== 'object' || first === null || !('port' in first) || typeof first.port !== 'number'
      || !Number.isInteger(first.port) || first.port < 1 || first.port > 65535) throw new Error('Invalid readiness')
    return { ...proc, port: first.port, origin: `http://127.0.0.1:${first.port}` }
  } catch (error) {
    proc.acknowledge(error)
    throw error
  } finally {
    clearTimeout(timer)
    abort.abort()
    lines?.close()
  }
}

export async function rawHttp(port: number, request: string | Buffer): Promise<string> {
  const socket = createConnection({ host: '127.0.0.1', port })
  let timeout: NodeJS.Timeout | undefined
  try {
    return await new Promise<string>((resolve, reject) => {
      let response = ''
      socket.on('error', reject)
      timeout = setTimeout(() => socket.destroy(new Error('Raw HTTP deadline exceeded')), 2500)
      socket.setEncoding('utf8')
      socket.once('close', () => resolve(response))
      socket.once('connect', () => {
        try { socket.write(request) } catch (error) { reject(error) }
      })
      socket.on('data', (chunk: string) => { response += chunk })
    })
  } finally {
    clearTimeout(timeout)
    socket.destroy()
  }
}

export async function until(predicate: (signal: AbortSignal) => Promise<boolean>, ms: number): Promise<void> {
  const controller = new AbortController()
  const { signal } = controller
  const deadline = new Error('Condition did not become true before deadline')
  const end = performance.now() + ms
  const timer = setTimeout(() => controller.abort(deadline), ms)
  try {
    while (true) {
      signal.throwIfAborted()
      const matched = await predicate(signal)
      if (performance.now() >= end) throw deadline
      signal.throwIfAborted()
      if (matched) return
      await delay(5, undefined, { signal })
    }
  } catch (error) {
    if (error instanceof Error && error.cause === deadline) throw deadline
    throw error
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

export async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  const abort = new AbortController()
  try {
    return await Promise.race([
      promise,
      delay(ms, undefined, { signal: abort.signal, ref: false }).then(() => {
        throw new Error('Child exit deadline exceeded')
      }),
    ])
  } finally {
    abort.abort()
  }
}
