import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, get } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initKeys } from '../keys.mts';
import { setTimeout as delay } from 'node:timers/promises';
import { launch, response } from '../transport.mts';

const lesson = fileURLToPath(new URL('../', import.meta.url));

function address(server: ReturnType<typeof createServer>): string {
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Missing bound port');
  return 'http://127.0.0.1:' + addr.port;
}

export function fixtureCallbacks() {
  let failure: {error: unknown} | undefined;
  return {
    guard(action: () => void, onFailure: () => void) {
      try {
        action();
      } catch (error) {
        failure ??= {error};
        onFailure();
      }
    },
    async close(cleanup: () => Promise<void>) {
      await cleanup();
      if (failure) throw failure.error;
    },
  };
}

export async function listener(t: TestContext, handle?: (req: IncomingMessage, res: ServerResponse, guard: (action: () => void) => void) => void) {
  const callbacks = fixtureCallbacks();
  const server = createServer((req, res) => {
    const guard = (action: () => void) => callbacks.guard(action, () => res.destroy());
    guard(() => {
      if (handle) handle(req, res, guard);
      else res.writeHead(404).end();
    });
  });
  const abort = new AbortController();
  const startup = once(server, 'listening', {signal: abort.signal});
  // listen() can throw before the startup event is awaited.
  const settled = startup.then(() => {}, () => {});
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= callbacks.close(async () => {
      abort.abort();
      // close() also invalidates a pending host lookup before a handle exists.
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await Promise.all([closed, settled]);
    });
    return closing;
  };
  t.after(close);
  const timer = setTimeout(() => abort.abort(new Error('fixture listener startup deadline')), 2000);
  try {
    server.listen(0, '127.0.0.1');
    await startup;
    return {origin: address(server), close};
  } catch (error) {
    await close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function start(t: TestContext, name: string, env: Record<string, string>, ready = true): Promise<string> {
  return startProcess(t, name, env, ready).output;
}

export function startProcess(t: TestContext, name: string, env: Record<string, string>, ready = true) {
  const child = spawn(process.execPath, [join(lesson, name + '.mts')], {env, stdio: ['ignore', 'pipe', 'pipe']});
  const closed = new Promise<{code: number | null; signal: NodeJS.Signals | null}>(done => {
    child.once('close', (code, signal) => done({code, signal}));
  });
  let stdout = '';
  let stderr = '';
  let failure: Error | undefined;
  let expectedFailure = false;
  let stopping: Promise<void> | undefined;
  let readyTimer: NodeJS.Timeout | undefined;

  function stop(): Promise<void> {
    stopping ??= (async () => {
      const terminated = child.exitCode === null && child.signalCode === null && child.kill('SIGTERM');
      let forced = false;
      const watchdog = setTimeout(() => {
        forced = true;
        child.kill('SIGKILL');
      }, 1500);
      let deadline: NodeJS.Timeout | undefined;
      try {
        const result = await Promise.race([closed, new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(() => {
            child.stdout.destroy();
            child.stderr.destroy();
            reject(new Error(name + ' did not close after shutdown'));
          }, 2000);
        })]);
        if (failure) throw failure;
        if (forced) throw new Error(name + ' required SIGKILL');
        if (expectedFailure || (terminated && (result.signal === 'SIGTERM' || result.code === 0)) ||
            (!ready && result.code === 0)) return;
        throw new Error(name + ' exited unexpectedly: ' + (result.signal ?? result.code) + ' ' + stderr);
      } finally {
        clearTimeout(watchdog);
        clearTimeout(deadline);
        clearTimeout(readyTimer);
      }
    })();
    return stopping;
  }
  t.after(stop);

  const output = new Promise<string>((resolve, reject) => {
    const record = (error: Error) => {
      failure ??= error;
      reject(error);
    };
    readyTimer = setTimeout(() => record(new Error(name + ' deadline')), 3000);
    child.on('error', record);
    child.stdout.on('error', record);
    child.stderr.on('error', record);
    function append(previous: string, data: string): string {
      if (previous.length + data.length <= 8192) return previous + data;
      record(new Error(name + ' exceeded its output limit'));
      return previous;
    }
    child.stdout.setEncoding('utf8').on('data', (data: string) => {
      stdout = append(stdout, data);
      const port = /(?:^|\n)READY (\d+)\n/.exec(stdout)?.[1];
      if (ready && port) {
        clearTimeout(readyTimer);
        resolve('http://127.0.0.1:' + port);
      }
    });
    child.stderr.setEncoding('utf8').on('data', (data: string) => { stderr = append(stderr, data); });
    void closed.then(({code, signal}) => {
      clearTimeout(readyTimer);
      if (!ready && code === 0) resolve(stdout.trim());
      else reject(new Error(name + ' exited: ' + (signal ?? code) + ' ' + stderr));
    });
  });
  return {output, stop, async expectAuthorizationFailure() {
    await assert.rejects(output, /^Error: run exited: 1 authorization_failed\n$/);
    const result = await closed;
    assert.deepEqual(result, {code: 1, signal: null});
    assert.equal(stdout, '');
    assert.equal(stderr, 'authorization_failed\n');
    expectedFailure = true;
  }};
}

export async function laboratory(t: TestContext) {
  const parent = mkdtempSync(join(tmpdir(), 'pkce-'));
  t.after(() => rmSync(parent, {recursive: true, force: true}));
  const KEY_DIR = join(parent, 'keys');
  initKeys(KEY_DIR);
  const a = await listener(t);
  const c = await listener(t);
  const r = await listener(t);
  const env = {KEY_DIR, AUTH_ORIGIN: a.origin, CLIENT_ORIGIN: c.origin, RESOURCE_ORIGIN: r.origin};
  const port = (origin: string) => new URL(origin).port;
  // Reserve three distinct ephemeral ports before starting fixed-origin processes.
  await a.close();
  await c.close();
  await r.close();
  const auth = await start(t, 'auth', {...env, PORT: port(a.origin)});
  const resource = await start(t, 'resource', {...env, PORT: port(r.origin)});
  const client = await start(t, 'client', {...env, PORT: port(c.origin)});
  return {auth, client, resource, env};
}

function clientOperation<T>(t: TestContext, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  const result = Promise.resolve().then(() => {
    abort.signal.throwIfAborted();
    return run(abort.signal);
  });
  const settled = result.then(() => {}, () => {}).finally(() => {
    t.signal.removeEventListener('abort', cancel);
  });
  t.after(async () => {
    cancel();
    await settled;
  });
  t.signal.addEventListener('abort', cancel, {once: true});
  if (t.signal.aborted) cancel();
  return result;
}

export function exchange(t: TestContext, url: string, init: RequestInit = {}) {
  return clientOperation(t, async owner => {
    const watchdog = new AbortController();
    const timer = setTimeout(() => watchdog.abort(new Error('fixture fetch deadline')), 2000);
    const signal = AbortSignal.any([owner, watchdog.signal, ...(init.signal ? [init.signal] : [])]);
    try {
      const response = await fetch(url, {...init, signal, redirect: 'manual'});
      try {
        return {status: response.status, headers: response.headers, text: await response.text()};
      } finally {
        if (!response.bodyUsed) await response.body?.cancel();
      }
    } finally {
      clearTimeout(timer);
    }
  });
}

// Exercise the same native response parser limit without the lesson's Wire observer.
export function nativeStatus(t: TestContext, url: string): Promise<number | undefined> {
  return clientOperation(t, owner => new Promise((resolve, reject) => {
    const watchdog = new AbortController();
    const signal = AbortSignal.any([owner, watchdog.signal]);
    const request = get(url, {agent: false, maxHeaderSize: 8192, signal});
    const timer = setTimeout(() => watchdog.abort(new Error('native parser probe deadline')), 2000);
    let failure: Error | undefined;
    let status: number | undefined;
    const record = (error: Error) => { failure ??= error; };
    request.on('error', record);
    request.once('response', response => {
      response.on('error', record);
      response.once('end', () => {
        if (response.complete) status = response.statusCode;
      });
      response.resume();
    });
    request.once('close', () => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else resolve(status);
    });
  }));
}

export function raw(t: TestContext, origin: string, request: string | Buffer, reset = false): Promise<string> {
  return clientOperation(t, signal => {
    const port = Number(new URL(origin).port);
    const socket = new Socket();
    return socketRequest(socket, request, () => { socket.connect({host: '127.0.0.1', port}); }, signal, reset);
  });
}

export function rawRequest(socket: Socket, request: string | Buffer, connect: () => void, t: TestContext): Promise<string> {
  return clientOperation(t, signal => socketRequest(socket, request, connect, signal));
}

function socketRequest(socket: Socket, request: string | Buffer, connect: () => void,
  signal: AbortSignal, reset = false): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    let failure: {error: unknown} | undefined;
    const record = (error: unknown) => { failure ??= {error}; };
    const stop = (error: unknown) => {
      record(error);
      socket.destroy();
    };
    const guard = (action: () => void) => {
      try {
        action();
      } catch (error) {
        stop(error);
      }
    };
    const cancel = () => stop(signal.reason);
    const timer = setTimeout(() => stop(new Error('fixture socket deadline')), 2000);
    socket.on('error', record);
    socket.once('close', () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      socket.off('error', record);
      if (failure) reject(failure.error);
      else resolve(text);
    });
    socket.on('data', bytes => { text += bytes.toString(); });
    socket.once('connect', () => guard(() => {
      if (!reset) socket.write(request);
      else socket.write(request, error => {
        if (error) stop(error);
        else if (!socket.destroyed) guard(() => socket.resetAndDestroy());
      });
    }));
    signal.addEventListener('abort', cancel, {once: true});
    if (signal.aborted) cancel();
    else guard(connect);
  });
}

if (import.meta.main) {
  let handled = 0;
  const detached = {connect: 0, upgrade: 0};
  const server = launch({
    '/value': {method: 'GET', async handle({res, signal}) {
      handled++;
      await delay(150, undefined, {signal});
      response(res, 200, {value: 'authorized'});
    }},
    '/observed': {method: 'GET', handle({res}) {
      response(res, 200, {handled, ...detached});
    }},
  });
  // These listeners run after the transport's handlers and report actual detachment.
  server.on('connect', () => { detached.connect++; });
  server.on('upgrade', () => { detached.upgrade++; });
}
