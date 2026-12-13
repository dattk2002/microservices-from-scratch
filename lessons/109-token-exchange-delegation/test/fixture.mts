import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Agent, request as httpRequest, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { json as parseJson } from '../contract.mts';

export function protocolJson(text: string): unknown {
  try { return parseJson(text); }
  catch (cause) {
    // Node's parser messages may contain an excerpt of an untrusted credential.
    if (cause instanceof SyntaxError) throw new SyntaxError('Invalid protocol JSON');
    throw new Error('Invalid protocol JSON');
  }
}

// A failed Node assertion retains its operands, even with a custom message.
// Use credential-free context strings and discard the original error.
function checkProtocol(check: () => void, message: string) {
  try {
    check();
  } catch {
    throw new Error(message);
  }
}

export const protocolAssert = {
  equal(actual: unknown, expected: unknown, context = 'Protocol values differ') {
    checkProtocol(() => assert.equal(actual, expected), context);
  },
  deepEqual(actual: unknown, expected: unknown, context = 'Protocol structures differ') {
    checkProtocol(() => assert.deepEqual(actual, expected), context);
  },
  match(actual: string, expected: RegExp, context = 'Protocol text does not match') {
    checkProtocol(() => assert.match(actual, expected), context);
  },
};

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
    close() {
      if (draining) return draining;
      closed = true;
      return draining = Promise.resolve().then(async () => {
        const errors: unknown[] = [];
        for (const release of releases.reverse()) {
          try { await release(); } catch (error) { errors.push(error); }
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw new AggregateError(errors, 'Fixture cleanup failed', {cause: errors[0]});
      });
    },
  };
}

const scopes = new WeakMap<TestContext, ReturnType<typeof cleanupStack>>();

function activeScope(t: TestContext) {
  t.signal.throwIfAborted();
  let scope = scopes.get(t);
  if (!scope) {
    scope = cleanupStack();
    scopes.set(t, scope);
    t.after(scope.close);
  }
  scope.assertOpen();
  return scope;
}

export function cleanup(t: TestContext, release: () => void | Promise<void>) {
  activeScope(t).add(release);
}

export function assertActive(t: TestContext) { activeScope(t); }

export function ownedWait(t: TestContext, ms: number) {
  return waitInScope(activeScope(t), t.signal, ms);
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

async function within<T>(pending: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally {
    clearTimeout(timer);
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

export async function reclaimChild(
  kill: () => boolean,
  destroyOutput: () => void,
  joined: Promise<unknown>,
  closeDeadlineMs = 1000,
  joinGroup?: () => Promise<void>,
) {
  let killed = false;
  const errors: unknown[] = [];
  try {
    killed = kill();
    await within(joined, closeDeadlineMs, 'Child did not close after process group teardown');
  } catch (cause) {
    errors.push(cause);
    try {
      destroyOutput();
      await within(joined, 1000, 'Child did not close after output streams were destroyed');
    } catch (fallback) {
      errors.push(fallback);
    }
  }
  try {
    await joinGroup?.();
  } catch (cause) {
    errors.push(cause);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Child reclaim failed', {cause: errors[0]});
  return killed;
}

export function child(t: TestContext, args: string[], env: NodeJS.ProcessEnv = {}) {
  activeScope(t);
  const proc = spawn(process.execPath, args, {
    cwd: lesson, env: {...process.env, PORT: '0', ...env}, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  let stderr = '';
  let stdout = '';
  let error: Error | undefined;
  let readiness: string | undefined;
  let readyStderr = '';
  let stopped = false;
  let groupReclaimed = false;
  const pid = proc.pid;
  const groupExists = () => {
    if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1) return false;
    try { return process.kill(-pid, 0); }
    catch (cause) {
      if (cause instanceof Error && 'code' in cause && cause.code === 'ESRCH') return false;
      throw cause;
    }
  };
  const signalGroup = (signal: NodeJS.Signals) => {
    if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1 || groupReclaimed) return false;
    try {
      process.kill(-pid, signal);
      if (signal === 'SIGKILL') groupReclaimed = true;
      return true;
    } catch (cause) {
      if (!(cause instanceof Error) || !('code' in cause) || cause.code !== 'ESRCH') throw cause;
      groupReclaimed = true;
      return false;
    }
  };
  const exited = new Promise<void>(resolve => {
    proc.once('error', cause => {
      error ??= cause;
      if (pid === undefined) resolve();
    });
    proc.once('exit', () => {
      // The parent may exit while a descendant still holds its output pipes.
      try { signalGroup('SIGKILL'); } catch (cause) {
        error ??= cause instanceof Error ? cause : new Error('Process group cleanup failed', {cause});
      } finally { resolve(); }
    });
  });
  const closed = new Promise<void>(resolve => proc.once('close', () => resolve()));
  const joined = Promise.all([exited, closed]);
  const didExit = () => proc.exitCode !== null || proc.signalCode !== null;
  function leaderIsAlive() {
    if (pid === undefined || didExit()) return false;
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const end = stat.lastIndexOf(')');
      const state = stat[end + 2];
      if (end < 0 || !state) throw new Error('Missing child process state');
      return state !== 'Z' && state !== 'X' && state !== 'x';
    } catch (cause) {
      if (cause instanceof Error && 'code' in cause && (cause.code === 'ENOENT' || cause.code === 'ESRCH')) {
        return false;
      }
      throw cause;
    }
  }
  function reclaim(closeDeadlineMs = 1000) {
    return reclaimChild(() => signalGroup('SIGKILL'), () => {
      proc.stdout?.destroy();
      proc.stderr?.destroy();
    }, joined, closeDeadlineMs, () => joinGroupExit(groupExists, performance.now() + 1000));
  }
  async function finish(ms: number, message: string) {
    try {
      await within(joined, ms, message);
      await joinGroupExit(groupExists, performance.now() + 1000);
    } catch (cause) {
      try {
        await reclaim();
      } catch (fallback) {
        throw new AggregateError([cause, fallback], 'Child finish and reclaim failed', {cause});
      }
      throw cause;
    }
    if (error) throw error;
  }
  async function release() {
    let requestedTerm = false;
    const cutoff = performance.now() + 1000;
    if (readiness !== undefined && !stopped && !didExit()) {
      try {
        // A group signal can succeed through surviving descendants of a dead leader.
        requestedTerm = leaderIsAlive() && signalGroup('SIGTERM');
      } catch (cause) {
        error ??= cause instanceof Error ? cause : new Error('Process group cleanup failed', {cause});
      }
      if (requestedTerm) {
        // Exit never rejects. Grace expiry leaves the rest of the close budget for reclaim.
        await within(exited, 250, 'Child did not exit after SIGTERM').catch(() => {});
      }
    }
    const remaining = Math.max(0, cutoff - performance.now());
    if (didExit()) await finish(remaining, 'Exited child did not close');
    else await reclaim(remaining);
    if (error) throw error;
    if (readiness !== undefined) {
      assert.ok(stdout === readiness && stderr === readyStderr, 'Ready child emitted unexpected output');
      assert.ok(stopped || (requestedTerm && (proc.signalCode === 'SIGTERM' || proc.exitCode === 0)),
        'Ready child exited unexpectedly');
    }
  }
  let closing: Promise<void> | undefined;
  let closeFailure: {cause: unknown; observed: boolean} | undefined;
  function close() {
    if (!closing) {
      closing = release().catch((cause: unknown) => {
        closeFailure = {cause, observed: false};
        throw cause;
      });
      void closing.catch(() => {}); // The scope joins and reports unacknowledged failures.
    }
    return closing;
  }
  cleanup(t, async () => {
    try { await close(); } catch (cause) {
      if (!closeFailure?.observed) throw cause;
    }
  });
  proc.stdout?.setEncoding('utf8').on('data', (part: string) => { stdout += part; });
  proc.stderr?.setEncoding('utf8').on('data', (part: string) => { stderr += part; });
  return {
    pid,
    close,
    acknowledgeCloseFailure(cause: unknown) {
      assert.ok(closeFailure && closeFailure.cause === cause, 'Expected the observed cleanup failure');
      closeFailure.observed = true;
    },
    stderr: () => stderr,
    signal(signal: NodeJS.Signals) {
      assert.ok(!didExit() && signalGroup(signal), 'Expected a running child');
    },
    async port(role: string) {
      const cutoff = performance.now() + 3000;
      while (performance.now() < cutoff) {
        if (error || didExit()) break;
        if (stdout.includes('\n')) {
          const match = /^READY ([a-z]+) ([1-9][0-9]{0,4})\n(?![\s\S])/.exec(stdout);
          const port = Number(match?.[2]);
          assert.ok(match?.[1] === role && port <= 65535 && stderr === '', 'Invalid readiness output');
          readiness = stdout;
          return port;
        }
        await ownedWait(t, 10);
      }
      throw error ?? new Error('Missing readiness');
    },
    async result(expectedReadyStderr = '') {
      await finish(3000, 'Child exceeded completion deadline');
      assert.equal(proc.signalCode, null, 'Child terminated by signal');
      if (readiness !== undefined) {
        protocolAssert.deepEqual({code: proc.exitCode, stdout, stderr},
          {code: 0, stdout: readiness, stderr: expectedReadyStderr}, 'Unexpected ready child result');
        readyStderr = expectedReadyStderr;
        stopped = true;
      }
      return {code: proc.exitCode, stdout, stderr};
    },
    async stop() {
      assert.ok(leaderIsAlive() && signalGroup('SIGTERM'), 'Expected a running child');
      await finish(2000, 'Child exceeded shutdown deadline');
      assert.deepEqual({code: proc.exitCode, signal: proc.signalCode}, {code: 0, signal: null});
      stopped = true;
    },
  };
}

export const at = (port: number) => 'http://127.0.0.1:' + port;

export function request(t: TestContext, port: number, path: string, options: {body?: string; token?: string; method?: string} = {}) {
  const headers: Record<string, string> = {Connection: 'close'};
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=utf-8';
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
    const sanitized = new WeakMap<Error, Error>();
    function safeFailure(cause: unknown): unknown {
      // llhttp errors retain raw response packets; never keep those bytes in
      // request failures or teardown diagnostics, including nested causes.
      if (!(cause instanceof Error)) return cause;
      const code: unknown = Reflect.get(cause, 'code');
      if (typeof code !== 'string' || !code.startsWith('HPE_')) return cause;
      let safe = sanitized.get(cause);
      if (!safe) {
        safe = new Error('Invalid protocol HTTP response');
        sanitized.set(cause, safe);
      }
      return safe;
    }
    const recordError = (cause: Error) => {
      if (cause !== cancelled) connectionErrors.add(safeFailure(cause));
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
        req.once('error', cause => reject(safeFailure(cause)));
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
      return {status: res.statusCode, headers: new Map(Object.entries(res.headers)), value: text ? protocolJson(text) : undefined};
    } catch (cause) {
      const safe = safeFailure(cause);
      primary = {cause: safe};
      throw safe;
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
  activeScope(t);
  const client = rawSocket(createConnection({host: '127.0.0.1', port, allowHalfOpen: false}), bytes, halfClose);
  cleanup(t, async () => {
    client.cancel();
    await client.done;
  });
  return client;
}

export function rawSocket(socket: Socket, bytes: string | Buffer, halfClose = false) {
  const parts: Buffer[] = [];
  const failure = firstFailure();
  const timers = new Set<NodeJS.Timeout>();
  const cancelTimers = () => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  };
  const cancel = () => {
    cancelTimers();
    socket.destroy(); // Intentional teardown does not inject an error.
  };
  const run = (callback: () => undefined) => {
    try { callback(); } catch (cause) {
      failure.capture(cause);
      cancel();
    }
  };
  const later: Later = (ms, callback) => {
    if (socket.destroyed) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!socket.destroyed) run(callback);
    }, ms);
    timers.add(timer);
  };
  socket.on('error', cause => {
    failure.capture(cause);
    cancel();
  });
  const done = new Promise<string>((resolve, reject) => socket.once('close', () => {
    cancelTimers();
    try {
      failure.rethrow();
      resolve(Buffer.concat(parts).toString('latin1'));
    } catch (cause) {
      reject(cause);
    }
  }));
  void done.catch(() => {}); // Teardown joins and reports errors if the test never awaits done.
  later(2000, () => { throw new Error('Raw request exceeded test deadline'); });
  socket.on('data', (part: Buffer) => parts.push(part));
  socket.once('connect', () => run(() => {
    if (halfClose) socket.end(bytes);
    else socket.write(bytes);
  }));
  return {socket, done, later, cancel};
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

export type Later = (ms: number, callback: () => undefined) => void;

export async function peer(
  t: TestContext,
  reply: (socket: Socket, request: string, later: Later) => undefined,
  {expectCancellationReset = false} = {},
) {
  activeScope(t);
  const sockets = new Set<Socket>();
  const closed = new Map<Socket, Promise<void>>();
  const failure = firstFailure();
  const timers = new Map<NodeJS.Timeout, Socket>();
  let closing: Promise<void> | undefined;
  const cancelTimers = (socket: Socket) => {
    for (const [timer, owner] of timers) {
      if (owner !== socket) continue;
      clearTimeout(timer);
      timers.delete(timer);
    }
  };
  let requests = 0;
  const server = createServer(socket => {
    sockets.add(socket);
    let receivedRequest = false;
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (!(expectCancellationReset && receivedRequest && error.code === 'ECONNRESET')) failure.capture(error);
      socket.destroy();
    });
    closed.set(socket, new Promise(resolve => socket.once('close', () => {
      cancelTimers(socket);
      sockets.delete(socket);
      closed.delete(socket);
      resolve();
    })));
    let input = '';
    const onData = (bytes: Buffer) => {
      input += bytes.toString('latin1');
      const head = input.indexOf('\r\n\r\n');
      if (head < 0) return;
      const length = Number(/\r\ncontent-length: *(\d+)\r\n/i.exec(input.slice(0, head + 2))?.[1] ?? '0');
      if (input.length < head + 4 + length) return;
      socket.off('data', onData);
      receivedRequest = true;
      requests++;
      const run = (callback: () => undefined) => {
        try { callback(); } catch (error) {
          failure.capture(error);
          cancelTimers(socket);
          socket.destroy();
        }
      };
      const later: Later = (ms, callback) => {
        if (socket.destroyed || closing) return;
        const timer = setTimeout(() => {
          timers.delete(timer);
          run(callback);
        }, ms);
        timers.set(timer, socket);
      };
      run(() => reply(socket, input, later));
    };
    socket.on('data', onData);
  });
  server.on('error', error => { failure.capture(error); });
  async function release() {
    const pending = [...closed.values()];
    const serverClosed = new Promise<void>(resolve => server.close(() => resolve()));
    for (const socket of sockets) {
      cancelTimers(socket);
      socket.destroy();
    }
    await Promise.all([serverClosed, ...pending]);
    failure.rethrow();
  }
  const close = () => closing ??= release();
  let explicitlyClosed = false;
  cleanup(t, async () => {
    if (!explicitlyClosed) await close();
  });
  const listening = once(server, 'listening', {signal: t.signal});
  server.listen(0, '127.0.0.1');
  await listening;
  activeScope(t);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    port: address.port, requests: () => requests, open: () => sockets.size, pendingTimers: () => timers.size,
    async close() {
      try { await close(); } finally { explicitlyClosed = true; }
    },
  };
}

export async function until(t: TestContext, predicate: () => boolean, ms = 1500) {
  activeScope(t);
  const end = performance.now() + ms;
  while (!predicate()) {
    assert.ok(performance.now() < end, 'Expected state was not observed');
    await ownedWait(t, 10);
  }
}
