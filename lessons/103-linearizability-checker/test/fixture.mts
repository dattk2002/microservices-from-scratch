import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { createConnection } from 'node:net';
import { createInterface, type Interface } from 'node:readline';
import type { Socket } from 'node:net';
import type { Duplex, Readable } from 'node:stream';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { startGateway } from '../gateway.mts';

const cwd = fileURLToPath(new URL('../', import.meta.url));

export function closeReadinessReader(lines: Interface, output: Readable): void {
  lines.close();
  // Closing readline pauses the input even while the bounded stdout collector owns it.
  output.resume();
}

async function within<T>(task: Promise<T>, ms: number): Promise<T> {
  const abort = new AbortController();
  try {
    return await Promise.race([task, delay(ms, undefined, { signal: abort.signal }).then(() => {
      throw new Error('Fixture deadline exceeded');
    })]);
  } finally {
    abort.abort();
  }
}

export function child(t: TestContext, args: string[], env: Record<string, string> = {}) {
  const proc = spawn(process.execPath, args, {
    cwd, env: { ...process.env, PORT: '0', MODE: 'strong', SCENARIO: 'serial', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let failure: Error | undefined;
  const failed = new Promise<never>((_, reject) => {
    proc.on('error', (error: Error) => {
      failure ??= error;
      reject(error);
    });
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    proc.once('close', (code, signal) => resolve({ code, signal }));
  });
  const exited = Promise.race([failed, closed]);
  void exited.catch(() => {});
  let stopping = false;
  let expectedCode = 0;
  let stderr = '';
  t.after(async () => {
    let kill: NodeJS.Timeout | undefined;
    try {
      if (proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null) {
        stopping = proc.kill('SIGTERM');
        kill = setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
        }, 1000);
      }
      const outcome = await within(closed, 2000);
      if (failure) throw failure;
      if (outcome.code !== expectedCode && !(stopping && outcome.signal === 'SIGTERM')) {
        throw new Error(`Unexpected child exit ${JSON.stringify(outcome)}: ${stderr}`);
      }
    } finally {
      clearTimeout(kill);
    }
  });
  const output = proc.stdout;
  const errors = proc.stderr;
  output?.on('error', error => proc.emit('error', error));
  errors?.on('error', error => proc.emit('error', error));
  function unavailable(): never {
    throw new Error('Child output pipes unavailable');
  }
  if (!output || !errors) {
    return { exited, terminate: () => proc.kill('SIGTERM'), expectCode: (code: number) => { expectedCode = code; }, waitForLine: unavailable, result: async () => {
      await within(exited, 2500);
      throw new Error('Child output pipes unavailable');
    }, ready: async () => {
      await within(exited, 2500);
      throw new Error('Child output pipes unavailable');
    } };
  }
  let stdout = '';
  errors.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8192); });
  output.setEncoding('utf8').on('data', (chunk: string) => { stdout = (stdout + chunk).slice(0, 8192); });

  return {
    exited,
    terminate() { return proc.kill('SIGTERM'); },
    expectCode(code: number) { expectedCode = code; },
    async result() {
      const outcome = await within(exited, 10_000);
      return { ...outcome, stdout, stderr };
    },
    async waitForLine(line: string, ms: number) {
      let signal: () => void = () => {};
      const observed = new Promise<void>(resolve => { signal = resolve; });
      function inspect() {
        if (stdout.split('\n').slice(0, -1).includes(line)) signal();
      }
      output.on('data', inspect);
      try {
        inspect();
        await within(Promise.race([
          observed,
          exited.then(outcome => { throw new Error(`Child exited ${JSON.stringify(outcome)}: ${stderr}`); }),
        ]), ms);
      } finally {
        output.off('data', inspect);
      }
    },
    async ready() {
      const abort = new AbortController();
      const lines = createInterface({ input: output });
      try {
        const first: unknown = await within(Promise.race([
          once(lines, 'line', { signal: abort.signal }).then(([line]): unknown => JSON.parse(line)),
          exited.then(outcome => { throw new Error(`Child exited ${JSON.stringify(outcome)}: ${stderr}`); }),
        ]), 2500);
        if (typeof first !== 'object' || first === null || !('port' in first) || typeof first.port !== 'number'
          || !Number.isInteger(first.port) || first.port < 1 || first.port > 65535) throw new Error('Invalid readiness');
        return { port: first.port, origin: `http://127.0.0.1:${first.port}` };
      } finally {
        abort.abort();
        closeReadinessReader(lines, output);
      }
    },
  };
}

// Small chunks keep the decoded payload at the intended size while adding framing bytes.
export function chunkWire(body: string): string {
  let wire = '';
  for (let offset = 0; offset < body.length; offset += 32) {
    const chunk = body.slice(offset, offset + 32);
    wire += chunk.length.toString(16) + '\r\n' + chunk + '\r\n';
  }
  return wire + '0\r\n\r\n';
}

type Continuation = (write: (bytes: string) => Promise<void>) => Promise<void>;

export function rawHttp(port: number, bytes: string | Buffer, signal?: AbortSignal, continueWith?: Continuation): Promise<string> {
  const socket = createConnection({ signal, host: '127.0.0.1', port });
  return readSocket(socket, bytes, continueWith);
}

export async function readSocket(socket: Duplex, bytes: string | Buffer, continueWith?: Continuation): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  let continued: Promise<void> | undefined;
  let socketFailure: Error | undefined;
  const closed = new Promise<void>(resolve => socket.once('close', resolve));
  try {
    return await new Promise<string>((resolve, reject) => {
      let text = '';
      socket.on('error', (error: Error) => {
        socketFailure ??= error;
        reject(error);
      });
      socket.once('close', () => resolve(text));
      timer = setTimeout(() => socket.destroy(new Error('Raw HTTP deadline exceeded')), 2200);
      socket.setEncoding('utf8').on('data', (chunk: string) => {
        text += chunk;
        if (text.length > 20_000) socket.destroy(new Error('Fixture response exceeded cap'));
      });
      socket.once('connect', () => {
        async function send(): Promise<void> {
          function write(data: string | Buffer): Promise<void> {
            return new Promise((done, fail) => socket.write(data, error => error ? fail(error) : done()));
          }
          await write(bytes);
          await continueWith?.(write);
        }
        continued = send();
        void continued.catch(reject);
      });
    });
  } finally {
    clearTimeout(timer);
    socket.destroy();
    await closed;
    try {
      await continued;
    } catch (error) {
      if (socketFailure && !Object.is(socketFailure, error)) {
        throw new AggregateError([socketFailure, error], 'Raw socket and continuation failed');
      }
      throw error;
    }
  }
}

function fixture() {
  const mode = process.env.FIXTURE ?? '';
  const sockets = new Set<Socket>();
  let value = 0;
  let calls = 0;
  let reads = 0;
  let closedHolds = 0;
  let held: ServerResponse | undefined;
  let waiting: ServerResponse | undefined;

  function reply(res: ServerResponse, body: unknown, status = 200) {
    const bytes = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json;charset=utf-8', 'content-length': Buffer.byteLength(bytes), connection: 'close',
    }).end(bytes);
  }

  function guard(action: () => void) {
    try { action(); } catch (error) {
      // Exit detail is checked by the parent's awaited subprocess cleanup even after a reply.
      console.error(error);
      process.exitCode = 1;
      stop();
    }
  }

  function hold(res: ServerResponse) {
    const timer = setTimeout(() => guard(() => { throw new Error('Fixture barrier expired'); }), 1500);
    res.once('close', () => clearTimeout(timer));
  }

  const server = createServer((req, res) => guard(() => {
    if (req.url === '/holds') return reply(res, { calls, closedHolds });
    if (mode === 'pipeline' && req.url === '/release') {
      if (!waiting) throw new Error('Release before first GET');
      reply(waiting, { value });
      waiting = undefined;
      return reply(res, { released: true });
    }
    if (req.url === '/count') return reply(res, { calls });
    if (req.url !== '/value') throw new Error('Unexpected fixture path');
    calls++;
    if (req.method === 'GET') {
      reads++;
      if ((mode === 'saturate' && reads <= 8) || (mode === 'shutdown' && reads === 1)) {
        hold(res);
        res.once('close', () => { closedHolds++; });
        return;
      }
      if ((mode === 'hold' || mode === 'pipeline') && reads === 1 && held === undefined) {
        hold(res);
        waiting = res;
        return;
      }
      reply(res, { value });
      if (mode === 'hold' && reads === 2) {
        if (!held) throw new Error('Release before write effect');
        reply(held, { value });
        held = undefined;
      }
      return;
    }
    if (req.method !== 'PUT') throw new Error('Unexpected fixture method');
    const socket = req.socket;
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('error', error => guard(() => { throw error; }));
    req.on('data', (chunk: Buffer) => guard(() => {
      total += chunk.length;
      if (total > 128) throw new Error('Unexpected fixture request size');
      chunks.push(chunk);
    }));
    req.on('end', () => guard(() => {
      if (Buffer.concat(chunks).toString() !== '{"value":1}') throw new Error('Unexpected fixture input');
      if (mode === 'busy' || mode === 'fake-busy') {
        const code = mode === 'busy' ? 'busy' : 'internal_error';
        return reply(res, { error: { code, message: code } }, 503);
      }
      value = 1;
      if (mode === 'hold') {
        hold(res);
        held = res;
        if (waiting) reply(waiting, { value });
        waiting = undefined;
        return;
      }
      if (mode === 'lost') return socket.destroy();
      if (mode === 'echo') return reply(res, { value: 2 });
      if (mode === 'malformed') return reply(res, { value: 1, extra: true });
      if (mode === 'redirect') {
        const location = process.env.TARGET_ORIGIN + '/value';
        return res.writeHead(307, { location, 'content-length': 0, connection: 'close' }).end();
      }
      if (mode === 'status') return reply(res, { value: 1 }, 421);
      const content = 'Content-Type: application/json;charset=utf-8\r\n';
      const good = '{"value":1}';
      const head = 'HTTP/1.1 200 OK\r\nConnection: close\r\n';
      function frame(body: string | Buffer, fields = content) {
        socket.end(Buffer.concat([
          Buffer.from(head + fields + `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n`), Buffer.from(body),
        ]));
      }
      switch (mode) {
        case 'partial-head': return socket.end(head + 'Content-Ty');
        case 'rounded-echo': return frame('{"value":1.00000000000000001}');
        case 'chunk-at-cap':
        case 'chunk-over-cap': return socket.end(head + content + 'Transfer-Encoding: chunked\r\n\r\n'
          + chunkWire(good.padStart(mode === 'chunk-at-cap' ? 8192 : 8193, ' ')));
        case 'wrong-media': return frame(good, 'Content-Type: text/plain\r\n');
        case 'duplicates': return frame(good, content + content);
        case 'json': return frame('{"value":');
        case 'utf8': return frame(Buffer.concat([Buffer.from(good), Buffer.from([0xff])]));
        case 'head-cap': return frame(good, content + 'X-Test:' + ' '.repeat(8170) + 'x\r\n');
        case 'body-cap': return frame(' '.repeat(8192) + good);
        case 'extra-response': return socket.end(head + content + 'Content-Length: 11\r\n\r\n' + good
          + 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
        case 'http10-chunked': return socket.end(head.replace('HTTP/1.1', 'HTTP/1.0') + content
          + 'Transfer-Encoding: chunked\r\n\r\n' + chunkWire(good));
        case 'chunked':
        case 'chunk-extra': return socket.end(head + content + 'Transfer-Encoding: chunked\r\n\r\nb\r\n'
          + good + '\r\n0\r\n\r\n' + (mode === 'chunk-extra' ? 'extra' : ''));
        case 'close-delimited': return socket.end(head + content + '\r\n' + good);
        case 'upgrade': return socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: fixture\r\n\r\n');
        case 'no-fin': return socket.write(head + content + 'Content-Length: 11\r\n\r\n' + good);
        case 'split-deadline': {
          let bodyTimer: NodeJS.Timeout | undefined;
          const headerTimer = setTimeout(() => guard(() => {
            socket.write(head + content + 'Content-Length: 11\r\n\r\n' + good.slice(0, 1));
            bodyTimer = setTimeout(() => guard(() => { socket.end(good.slice(1)); }), 375);
          }), 225);
          socket.once('close', () => {
            clearTimeout(headerTimer);
            clearTimeout(bodyTimer);
          });
          return;
        }
        case 'fragment': {
          socket.write(head + content + 'Content-Length: 11\r\n\r\n' + good.slice(0, 1));
          const timer = setTimeout(() => guard(() => { socket.end(good.slice(1)); }), 800);
          socket.once('close', () => clearTimeout(timer));
          return;
        }
        default: return reply(res, { value });
      }
    }));
  }));
  function stop() {
    server.close();
    for (const socket of sockets) socket.destroy();
  }
  server.on('error', error => guard(() => { throw error; }));
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', error => guard(() => { throw error; }));
    socket.once('close', () => sockets.delete(socket));
  });
  server.setTimeout(2200, socket => socket.destroy());
  process.once('SIGTERM', stop);
  server.listen(0, '127.0.0.1', () => guard(() => {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture expected TCP port');
    console.log(JSON.stringify({ port: address.port }));
  }));
}

if (import.meta.main) {
  if (process.env.FIXTURE === 'pipeline-gateway') {
    await startGateway(method => console.log(JSON.stringify({ discarded: method })));
  } else {
    fixture();
  }
}
