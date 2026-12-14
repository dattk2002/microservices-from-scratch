import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { Agent, request as httpRequest, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { json } from '../contract.mts';

const lesson = fileURLToPath(new URL('../', import.meta.url));

export function cleanupStack() {
  const releases: (() => void | Promise<void>)[] = [];
  let closed = false;
  let draining: Promise<void> | undefined;
  function assertOpen() {
    if (closed) throw new Error('Fixture scope is closed');
  }
  return {
    assertOpen,
    add(release: () => void | Promise<void>) {
      assertOpen();
      releases.push(release);
    },
    run() {
      if (draining) return draining;
      closed = true;
      return draining = Promise.resolve().then(async () => {
        const failure = firstFailure();
        for (let release = releases.pop(); release; release = releases.pop()) {
          try { await release(); } catch (cause) { failure.capture(cause); }
        }
        failure.rethrow();
      });
    },
  };
}

const testCleanups = new WeakMap<TestContext, ReturnType<typeof cleanupStack>>();

function cleanupsFor(t: TestContext) {
  t.signal.throwIfAborted();
  const existing = testCleanups.get(t);
  if (existing) { existing.assertOpen(); return existing; }
  const cleanups = cleanupStack();
  t.after(() => cleanups.run());
  testCleanups.set(t, cleanups);
  return cleanups;
}

export function cleanup(t: TestContext, release: () => void | Promise<void>) {
  cleanupsFor(t).add(release);
}

export function ownRejection(t: TestContext, start: (signal: AbortSignal) => Promise<void>) {
  const teardown = new AbortController();
  const signal = AbortSignal.any([t.signal, teardown.signal]);
  let operation: Promise<void> | undefined;
  let observed = false;
  cleanup(t, async () => {
    teardown.abort();
    try {
      await operation;
    } catch (error) {
      if (!observed && error !== signal.reason) throw error;
    }
  });
  const started = operation = start(signal);
  void started.catch(() => {});
  return async (expected: {constructor: ErrorConstructor; message: string}) => {
    await assert.rejects(started, expected);
    observed = true;
  };
}

export function assertActive(t: TestContext) { cleanupsFor(t); }

export function ownedWait(t: TestContext, ms: number) {
  return waitInScope(cleanupsFor(t), t.signal, ms);
}

export function waitInScope(scope: ReturnType<typeof cleanupStack>, signal: AbortSignal, ms: number) {
  scope.assertOpen();
  const teardown = new AbortController();
  const timer = delay(ms, undefined, {signal: AbortSignal.any([signal, teardown.signal])});
  const settled = timer.then(() => {}, () => {});
  scope.add(async () => {
    teardown.abort();
    await settled;
  });
  return timer;
}

async function finishesWithin(done: Promise<void>, ms: number, signal?: AbortSignal) {
  const timer = new AbortController();
  const timerSignal = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal;
  try {
    return await Promise.race([done.then(() => true), delay(ms, false, {signal: timerSignal})]);
  } finally {
    timer.abort();
  }
}

export function requireReaper(name = readFileSync('/proc/1/comm', 'utf8').trim()) {
  if (!new Set(['init', 'systemd', 'docker-init', 'tini', 'dumb-init']).has(name)) {
    throw new Error('Descendant regression requires a reaping PID 1 (SysV init, systemd, docker-init, tini or dumb-init); use Docker --init');
  }
}

export async function joinGroupExit(
  groupExists: () => boolean,
  cutoff: number,
  now = () => performance.now(),
  wait: (ms: number) => Promise<void> = delay,
) {
  while (groupExists()) {
    const remaining = cutoff - now();
    if (remaining <= 0) throw new Error('Child process group cleanup exceeded test deadline after SIGKILL');
    await wait(Math.min(10, remaining));
  }
}

export function expectedChildExit(code: number | null, signal: NodeJS.Signals | null,
  termRequested = false) {
  return code === 0 || (termRequested && signal === 'SIGTERM');
}

export function child(t: TestContext, args: string[], env: NodeJS.ProcessEnv = {}) {
  let release: (() => Promise<void>) | undefined;
  cleanup(t, async () => { await release?.(); });
  const proc = spawn(process.execPath, args, {
    cwd: lesson, env: {...process.env, PORT: '0', ...env},
    detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  let stdout = '';
  let error: Error | undefined;
  proc.on('error', cause => { error = cause; });
  const closed = new Promise<void>(resolve => proc.once('close', () => resolve()));
  function signalGroup(signal: NodeJS.Signals | 0) {
    const pid = proc.pid;
    if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1) return false;
    try {
      return process.kill(-pid, signal);
    } catch (cause) {
      if (cause instanceof Error && 'code' in cause && cause.code === 'ESRCH') return false;
      throw cause;
    }
  }

  let groupSignaled = false;
  let termRequested = false;
  const signalFailure = firstFailure();
  function killGroup() {
    if (groupSignaled) return;
    groupSignaled = true;
    try { signalGroup('SIGKILL'); } catch (cause) { signalFailure.capture(cause); }
  }
  const exited = new Promise<void>(resolve => {
    proc.once('exit', () => {
      // Clean up descendants as soon as the group leader exits, while its group is still ours.
      killGroup();
      resolve();
    });
    if (proc.pid === undefined) proc.once('error', () => resolve());
  });
  const joined = Promise.all([exited, closed]).then(() => {});

  let termination: Promise<void> | undefined;
  function terminate(graceful: boolean) {
    return termination ??= (async () => {
      const cutoff = performance.now() + 1000;
      // A successful group kill may reach only descendants. Give the leader
      // a separate shutdown path and report every leader SIGKILL as a failure.
      if (graceful && !groupSignaled && proc.pid !== undefined) {
        try {
          if (!termRequested) termRequested = proc.kill('SIGTERM');
          await finishesWithin(exited, 500);
        } catch (cause) {
          signalFailure.capture(cause);
        }
      }
      killGroup();
      proc.stdout.destroy();
      proc.stderr.destroy();
      const drain = cleanupStack();
      // Reaping is still attempted when direct close or signalling reports an error.
      drain.add(() => joinGroupExit(() => signalGroup(0), cutoff));
      drain.add(() => signalFailure.rethrow());
      drain.add(async () => {
        if (!await finishesWithin(joined, cutoff - performance.now())) {
          throw new Error('Child cleanup exceeded test deadline after SIGKILL');
        }
      });
      await drain.run();
    })();
  }

  let observed = false;
  function exitFailure() {
    if (observed) return;
    if (error) return error;
    if ((proc.exitCode !== null || proc.signalCode !== null) &&
        !expectedChildExit(proc.exitCode, proc.signalCode, termRequested)) {
      return new Error('Unexpected child exit: ' + (proc.exitCode ?? proc.signalCode) + ': ' + stderr);
    }
  }
  async function joinWithFailure(primary: () => Error | undefined, graceful = false) {
    try { await terminate(graceful); }
    catch (cleanupError) {
      const cause = primary();
      if (cause) throw new AggregateError([cause, cleanupError], cause.message, {cause});
      throw cleanupError;
    }
    const cause = primary();
    if (cause) throw cause;
  }
  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= joinWithFailure(exitFailure, true);
  }
  let closeObserved = false;
  release = async () => { if (!closeObserved) await close(); };
  function signal() {
    cleanupsFor(t);
    if (proc.exitCode !== null || proc.signalCode !== null || !signalGroup('SIGTERM')) return false;
    termRequested = true;
    return true;
  }
  proc.stdout.setEncoding('utf8').on('data', (part: string) => { stdout += part; });
  proc.stderr.setEncoding('utf8').on('data', (part: string) => { stderr += part; });
  return {
    pid: proc.pid,
    async close() {
      try { await close(); } finally { closeObserved = true; }
    },
    signal,
    stderr: () => stderr,
    async waitForOutput(line: string, count = 1) {
      await until(t, () => stdout.split('\n').filter(part => part === line).length >= count);
    },
    async port(role: string) {
      cleanupsFor(t);
      const cutoff = performance.now() + 3000;
      while (performance.now() < cutoff) {
        const line = stdout.split('\n').find(text => text.startsWith('READY ' + role + ' '));
        if (line) {
          const port = Number(line.split(' ')[2]);
          assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
          return port;
        }
        if (error || proc.exitCode !== null || proc.signalCode !== null) break;
        await ownedWait(t, 10);
      }
      const cause = error ?? new Error('Missing readiness: ' + stderr);
      observed = true;
      await joinWithFailure(() => cause);
      throw cause;
    },
    async result(ms = 13000) {
      cleanupsFor(t);
      const finished = await finishesWithin(closed, ms, t.signal);
      observed = true;
      await joinWithFailure(() => error ?? (finished ? undefined : new Error('Child result exceeded test deadline')));
      return {code: proc.exitCode, stdout, stderr};
    },
    async stop() {
      cleanupsFor(t);
      assert.ok(!groupSignaled && signal(), 'Expected a running child');
      const finished = await finishesWithin(closed, 2000, t.signal);
      observed = true;
      await joinWithFailure(() => error ?? (finished ? undefined : new Error('Child stop exceeded test deadline')));
      assert.deepEqual({code: proc.exitCode, signal: proc.signalCode}, {code: 0, signal: null});
    },
  };
}

export const at = (port: number) => 'http://127.0.0.1:' + port;

export async function joinRequests<T>(requests: Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(requests);
  return settled.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

export function request(t: TestContext, port: number, path: string, options: {body?: string; token?: string; method?: string; media?: string} = {}) {
  const headers: Record<string, string> = {Connection: 'close'};
  if (options.body !== undefined) {
    headers['Content-Type'] = options.media ?? 'application/json;charset=utf-8';
    headers['Content-Length'] = String(Buffer.byteLength(options.body));
  }
  if (options.token !== undefined) headers.Authorization = 'Bearer ' + options.token;
  return ownedHttpRequest(release => cleanup(t, release), at(port) + path, {
    headers, path, method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
  }, options.body);
}

export function ownedHttpRequest(register: (release: () => Promise<void>) => void, url: string | URL,
  options: {headers: Record<string, string>; method: string; path?: string}, body?: string) {
  const cancelled = new Error('HTTP fixture released');
  let cancel: (() => void) | undefined;
  let release: Promise<void> | undefined;
  register(() => release ??= (async () => {
    cancel?.();
    try { await operation; } catch (error) { if (error !== cancelled) throw error; }
  })());
  const operation = perform();
  // The scope reports failures even when the caller exits before awaiting.
  void operation.catch(() => {});
  return operation;

  async function perform() {
    const req = httpRequest(url, {...options, agent: false});
    // Node 24 creates the temporary agent and can assign a socket before the
    // ClientRequest emits its deferred socket event.
    const candidate: unknown = Reflect.get(req, 'agent');
    const agent = candidate instanceof Agent ? candidate : undefined;
    const requestClosed = new Promise<void>(resolve => req.once('close', resolve));
    const socketClosures = new Map<Socket, Promise<void>>();
    const connectionErrors = new Set<unknown>();
    const recordError = (cause: Error) => {
      if (cause !== cancelled) connectionErrors.add(cause);
    };
    function ownSocket(socket: Socket) {
      if (socketClosures.has(socket)) return;
      socket.on('error', recordError);
      socketClosures.set(socket, socket.closed ? Promise.resolve() :
        new Promise<void>(resolve => socket.once('close', resolve)));
    }
    function ownAgentSockets() {
      if (!agent) return;
      for (const group of Object.values(agent.sockets)) for (const socket of group ?? []) ownSocket(socket);
      for (const group of Object.values(agent.freeSockets)) for (const socket of group ?? []) ownSocket(socket);
    }
    req.on('error', recordError);
    req.once('socket', ownSocket);
    ownAgentSockets();

    let response: IncomingMessage | undefined;
    cancel = () => {
      response?.destroy(cancelled);
      req.destroy(cancelled);
    };
    let primary: {cause: unknown} | undefined;
    const timer = setTimeout(() => req.destroy(new Error('HTTP request exceeded test deadline')), 2000);
    try {
      const res = await new Promise<IncomingMessage>((resolve, reject) => {
        req.once('error', reject);
        req.once('close', () => {
          if (!response) reject(new Error('HTTP request closed before response'));
        });
        req.once('response', message => {
          response = message;
          message.on('error', recordError);
          resolve(message);
        });
        req.end(body);
      });
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of res.iterator()) {
        if (!Buffer.isBuffer(part)) throw new Error('Expected response bytes');
        size += part.length;
        assert.ok(size <= 8192, 'Oversize test response');
        parts.push(part);
      }
      const text = Buffer.concat(parts).toString('utf8');
      return {status: res.statusCode, headers: new Map(Object.entries(res.headers)), value: text ? json(text) : undefined};
    } catch (cause) {
      primary = {cause};
      throw cause;
    } finally {
      cancel = undefined;
      clearTimeout(timer);
      ownAgentSockets();
      req.destroy();
      agent?.destroy();
      await requestClosed;
      // An upgraded socket may already have left the temporary agent.
      for (const socket of socketClosures.keys()) socket.destroy();
      await Promise.all(socketClosures.values());

      const errors = new Set<unknown>();
      if (primary && primary.cause !== cancelled) errors.add(primary.cause);
      for (const error of connectionErrors) errors.add(error);
      if (errors.size > 1) {
        throw new AggregateError(errors, 'HTTP request and cleanup failures', {
          cause: errors.values().next().value,
        });
      }
      if (errors.size === 1 && (!primary || primary.cause === cancelled)) throw errors.values().next().value;
    }
  }
}

export function raw(t: TestContext, port: number, bytes: string | Buffer, halfClose = false) {
  cleanupsFor(t);
  const cleanups = cleanupsFor(t);
  const socket = createConnection({host: '127.0.0.1', port, allowHalfOpen: false});
  const parts: Buffer[] = [];
  let error: Error | undefined;
  socket.on('error', cause => { error = cause; });
  const done = new Promise<string>((resolve, reject) => socket.once('close', () => {
    if (error) reject(error);
    else resolve(Buffer.concat(parts).toString('latin1'));
  }));
  void done.catch(() => {}); // Join and report in teardown if the test never awaited done.
  cleanups.add(async () => {
    socket.destroy(); // Intentional teardown does not inject an error.
    await done;
  });
  const timer = setTimeout(() => socket.destroy(new Error('Raw request exceeded test deadline')), 2000);
  socket.once('close', () => clearTimeout(timer));
  socket.on('data', (part: Buffer) => parts.push(part));
  socket.once('connect', () => { if (halfClose) socket.end(bytes, 'latin1'); else socket.write(bytes, 'latin1'); });
  return {socket, done};
}

export function firstFailure() {
  let hasFailure = false;
  let failure: unknown;
  return {
    capture(cause: unknown) {
      if (hasFailure) return;
      hasFailure = true;
      failure = cause;
    },
    rethrow() { if (hasFailure) throw failure; },
  };
}

interface PeerControls {
  allowReset(socket: Socket): void;
  later(ms: number, callback: () => undefined): void;
}

export async function peer(
  t: TestContext,
  reply: (socket: Socket, request: string, controls: PeerControls) => undefined,
) {
  cleanupsFor(t);
  const cleanups = cleanupsFor(t);
  const closed = new Map<Socket, Promise<void>>();
  const timers = new Set<NodeJS.Timeout>();
  const failure = firstFailure();
  let requests = 0;
  const server = createServer(socket => {
    let resetAllowed = false;
    const ownedTimers = new Set<NodeJS.Timeout>();
    const clearSocketTimers = () => {
      for (const timer of ownedTimers) {
        clearTimeout(timer);
        timers.delete(timer);
      }
      ownedTimers.clear();
    };
    const run = (callback: () => undefined) => {
      try { callback(); }
      catch (cause) {
        failure.capture(cause);
        clearSocketTimers();
        socket.destroy();
      }
    };
    const controls: PeerControls = {
      allowReset(target) {
        assert.equal(target, socket, 'Expected the socket owned by this peer reply');
        resetAllowed = true;
      },
      later(ms, callback) {
        if (socket.destroyed) return;
        const timer = setTimeout(() => {
          timers.delete(timer);
          ownedTimers.delete(timer);
          if (!socket.destroyed) run(callback);
        }, ms);
        timers.add(timer);
        ownedTimers.add(timer);
      },
    };
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (!(resetAllowed && error.code === 'ECONNRESET')) failure.capture(error);
      socket.destroy();
    });
    closed.set(socket, new Promise(resolve => socket.once('close', () => {
      clearSocketTimers();
      closed.delete(socket);
      resolve();
    })));
    let input = '';
    const onData = (bytes: Buffer) => {
      input += bytes.toString('latin1');
      if (!input.includes('\r\n\r\n')) return;
      socket.off('data', onData);
      requests++;
      run(() => reply(socket, input, controls));
    };
    socket.on('data', onData);
  });
  server.on('error', error => { failure.capture(error); });
  let stopping: Promise<void> | undefined;
  function stop() {
    return stopping ??= (async () => {
      const stopped = new Promise<void>(resolve => server.close(() => resolve()));
      const pending = [...closed.values()];
      for (const socket of closed.keys()) socket.destroy();
      await Promise.all([stopped, ...pending]);
    })();
  }
  let observed = false;
  cleanups.add(async () => {
    await stop();
    if (!observed) failure.rethrow();
  });
  const listening = once(server, 'listening', {signal: t.signal});
  server.listen(0, '127.0.0.1');
  await listening;
  cleanupsFor(t);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    port: address.port,
    requests: () => requests,
    open: () => closed.size,
    pendingTimers: () => timers.size,
    async close() {
      await stop();
      observed = true;
      failure.rethrow();
    },
  };
}

export async function until(t: TestContext, predicate: () => boolean, ms = 1500) {
  cleanupsFor(t);
  const end = performance.now() + ms;
  while (!predicate()) {
    assert.ok(performance.now() < end, 'Expected state was not observed');
    await ownedWait(t, 10);
  }
}

export function workspace(t: TestContext) {
  cleanupsFor(t);
  const cleanups = cleanupsFor(t);
  const directory = mkdtempSync(join(tmpdir(), 'lesson110-'));
  cleanups.add(() => rmSync(directory, {recursive: true, force: true}));
  return {keys: join(directory, 'keys'), db: join(directory, 'grants.sqlite'), otherKeys: join(directory, 'other-keys')};
}

export function replyJson(socket: Socket, status: string, value: unknown, extra = '', keepOpen = false): undefined {
  const body = JSON.stringify(value);
  const bytes = 'HTTP/1.1 ' + status + '\r\nContent-Type: application/json;charset=utf-8\r\n' +
    'Content-Length: ' + Buffer.byteLength(body) + '\r\n' + extra + 'Connection: close\r\n\r\n' + body;
  if (keepOpen) socket.write(bytes);
  else socket.end(bytes);
}
