import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { json } from '../contract.mts';

const lesson = fileURLToPath(new URL('../', import.meta.url));

export function child(t: TestContext, args: string[], env: NodeJS.ProcessEnv = {}) {
  const proc = spawn(process.execPath, args, {cwd: lesson, env: {...process.env, PORT: '0', ...env}, stdio: ['ignore', 'pipe', 'pipe']});
  let stderr = '';
  let stdout = '';
  let error: Error | undefined;
  proc.on('error', cause => { error = cause; });
  const closed = new Promise<void>(resolve => proc.once('close', () => resolve()));
  t.after(async () => {
    proc.kill('SIGKILL');
    await closed;
  });
  proc.stdout?.setEncoding('utf8').on('data', (part: string) => { stdout += part; });
  proc.stderr?.setEncoding('utf8').on('data', (part: string) => { stderr += part; });
  return {
    async port(role: string) {
      const cutoff = performance.now() + 3000;
      while (performance.now() < cutoff) {
        const line = stdout.split('\n').find(text => text.startsWith('READY ' + role + ' '));
        if (line) {
          const port = Number(line.split(' ')[2]);
          assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
          return port;
        }
        if (error || proc.exitCode !== null) break;
        await delay(10);
      }
      throw error ?? new Error('Missing readiness: ' + stderr);
    },
    async result() {
      await closed;
      if (error) throw error;
      return {code: proc.exitCode, stdout, stderr};
    },
    async stop() {
      assert.ok(proc.kill('SIGTERM'), 'Expected a running child');
      const timer = setTimeout(() => proc.kill('SIGKILL'), 2000);
      try {
        await closed;
        if (error) throw error;
        assert.deepEqual({code: proc.exitCode, signal: proc.signalCode}, {code: 0, signal: null});
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export const at = (port: number) => 'http://127.0.0.1:' + port;

export async function request(port: number, path: string, options: {body?: string; token?: string; method?: string} = {}) {
  const headers: Record<string, string> = {Connection: 'close'};
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json;charset=utf-8';
    headers['Content-Length'] = String(Buffer.byteLength(options.body));
  }
  if (options.token !== undefined) headers.Authorization = 'Bearer ' + options.token;
  const req = httpRequest(at(port) + path, {
    agent: false, headers,
    method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
  });
  let connectionError: Error | undefined;
  const recordError = (cause: Error) => { connectionError ??= cause; };
  req.on('error', recordError);
  const released = new Promise<void>(resolve => {
    let socketClosed: Promise<void> | undefined;
    req.once('socket', socket => {
      socket.on('error', recordError);
      socketClosed = new Promise(done => socket.once('close', () => done()));
    });
    req.once('close', () => resolve(socketClosed));
  });
  let timer: NodeJS.Timeout | undefined;
  let completed = false;
  try {
    timer = setTimeout(() => req.destroy(new Error('HTTP request exceeded test deadline')), 2000);
    const res = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      req.once('error', reject);
      req.once('response', resolve);
      req.end(options.body);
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
    const result = {status: res.statusCode, headers: new Map(Object.entries(res.headers)), value: text ? json(text) : undefined};
    completed = true;
    return result;
  } finally {
    req.destroy();
    await released;
    clearTimeout(timer);
    if (completed && connectionError) throw connectionError;
  }
}

export function raw(t: TestContext, port: number, bytes: string | Buffer, halfClose = false) {
  const socket = createConnection({host: '127.0.0.1', port, allowHalfOpen: false});
  const parts: Buffer[] = [];
  let error: Error | undefined;
  socket.on('error', cause => { error = cause; });
  const done = new Promise<string>((resolve, reject) => socket.once('close', () => {
    if (error) reject(error);
    else resolve(Buffer.concat(parts).toString('latin1'));
  }));
  void done.catch(() => {}); // Join and report in teardown if the test never awaited done.
  t.after(async () => {
    socket.destroy(); // Intentional teardown does not inject an error.
    await done;
  });
  const timer = setTimeout(() => socket.destroy(new Error('Raw request exceeded test deadline')), 2000);
  socket.once('close', () => clearTimeout(timer));
  socket.on('data', (part: Buffer) => parts.push(part));
  socket.once('connect', () => { if (halfClose) socket.end(bytes); else socket.write(bytes); });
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

export async function peer(
  t: TestContext,
  reply: (socket: Socket, request: string) => void,
  {expectCancellationReset = false} = {},
) {
  const sockets = new Set<Socket>();
  const closed = new Map<Socket, Promise<void>>();
  const failure = firstFailure();
  let requests = 0;
  const server = createServer(socket => {
    sockets.add(socket);
    let receivedRequest = false;
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (!(expectCancellationReset && receivedRequest && error.code === 'ECONNRESET')) failure.capture(error);
      socket.destroy();
    });
    closed.set(socket, new Promise(resolve => socket.once('close', () => {
      sockets.delete(socket);
      closed.delete(socket);
      resolve();
    })));
    let input = '';
    const onData = (bytes: Buffer) => {
      input += bytes.toString('latin1');
      if (!input.includes('\r\n\r\n')) return;
      socket.off('data', onData);
      receivedRequest = true;
      requests++;
      try { reply(socket, input); } catch (error) {
        failure.capture(error);
        socket.destroy();
      }
    };
    socket.on('data', onData);
  });
  server.on('error', error => { failure.capture(error); });
  t.after(async () => {
    const pending = [...closed.values()];
    for (const socket of sockets) socket.destroy();
    await Promise.all([new Promise<void>(resolve => server.close(() => resolve())), ...pending]);
    failure.rethrow();
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {port: address.port, requests: () => requests, open: () => sockets.size};
}

export async function until(predicate: () => boolean, ms = 1500) {
  const end = performance.now() + ms;
  while (!predicate()) {
    assert.ok(performance.now() < end, 'Expected state was not observed');
    await delay(10);
  }
}
