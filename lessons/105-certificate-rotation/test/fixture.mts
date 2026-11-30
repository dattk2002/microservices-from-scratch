import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as httpServer, request as http } from 'node:http';
import { request as https } from 'node:https';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as tls, createServer as tlsServer } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import type { ConnectionOptions } from 'node:tls';
import { credentials } from '../certificate.mts';
import { exact } from '../contract.mts';

type Cleanup = () => void | Promise<void>;
type Own = (fn: Cleanup) => void;

export async function scope(run: (own: Own) => Promise<void>): Promise<void> {
  const cleanup: Cleanup[] = [];
  const errors: unknown[] = [];
  try { await run(fn => cleanup.push(fn)); } catch (error) { errors.push(error); }
  for (const release of cleanup.reverse()) {
    try { await release(); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Test and fixture cleanup failures');
}

export function directory(own: Own): string {
  const path = mkdtempSync(join(tmpdir(), 'lesson-105-'));
  own(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

export async function start(own: Own, name: 'provider' | 'gateway' | 'fixture', env: NodeJS.ProcessEnv) {
  const script = new URL(name === 'fixture' ? './fixture.mts' : `../${name}.mts`, import.meta.url);
  const child = spawn(process.execPath, [script.pathname], {
    env: { ...process.env, PORT: '0', ROTATION_CONTROL: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let spawnError: Error | undefined;
  child.on('error', error => { spawnError = error; });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  let stopping: Promise<void> | undefined;
  let stderr = '';
  let seen = 0;
  let released = 0;
  let partialBodies = 0;
  let completedBodies = 0;
  let sentResponses = 0;
  function stop(): Promise<void> {
    stopping ??= (async () => {
      const alive = () => child.exitCode === null && child.signalCode === null;
      const requested = alive() && child.kill('SIGTERM');
      let forced = false;
      const timer = setTimeout(() => { forced = alive() && child.kill('SIGKILL'); }, 1000);
      try {
        const { code, signal } = await closed;
        if (spawnError) throw spawnError;
        if (forced || (code !== 0 && !(requested && signal === 'SIGTERM'))) {
          throw new Error(`${name} exited with ${signal ?? code}: ${stderr}`);
        }
      } finally { clearTimeout(timer); }
    })();
    return stopping;
  }
  own(stop);

  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8192); });
  let stdout = '';
  let ready: number | undefined;
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    stdout = (stdout + chunk).slice(-8192);
    for (let end = stdout.indexOf('\n'); end >= 0; end = stdout.indexOf('\n')) {
      const line = stdout.slice(0, end);
      stdout = stdout.slice(end + 1);
      if (line === 'fixture received request') { seen++; continue; }
      if (line === 'fixture sent response') { sentResponses++; continue; }
      if (line === 'fixture sent final body') { completedBodies++; continue; }
      if (line === 'fixture sent partial body') { partialBodies++; continue; }
      if (line === 'fixture released request') { released++; continue; }
      try {
        const message: unknown = JSON.parse(line);
        if (exact(message, ['service', 'port']) && message.service === name &&
            typeof message.port === 'number' && Number.isInteger(message.port) && message.port > 0 && message.port <= 65535) {
          ready = message.port;
        }
      } catch {
        // A malformed readiness line is included in the deadline error.
      }
    }
  });
  const expires = performance.now() + 3000;
  while (ready === undefined) {
    if (spawnError) throw spawnError;
    if (child.exitCode !== null || child.signalCode !== null || !child.stdout || !child.stderr ||
        performance.now() >= expires) {
      throw new Error(`${name} startup failed (${child.exitCode}): ${stderr || stdout}`);
    }
    await delay(10);
  }
  return {
    port: ready, stop, exitCode: () => child.exitCode, requests: () => seen, released: () => released,
    sentResponses: () => sentResponses, partialBodies: () => partialBodies, completedBodies: () => completedBodies,
  };
}

export async function call(port: number, path: string, options: {
  tls?: ConnectionOptions; method?: string; body?: string; headers?: Record<string, string>; signal?: AbortSignal;
} = {}) {
  const bytes = options.body === undefined ? undefined : Buffer.from(options.body);
  const send = options.tls ? https : http;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error('HTTP fixture deadline')), 1200);
  try {
    const outgoing = send({
      ...options.tls, host: '127.0.0.1', port, path, agent: false,
      signal: options.signal ? AbortSignal.any([abort.signal, options.signal]) : abort.signal,
      method: options.method ?? 'GET',
      headers: bytes === undefined ? options.headers : {
        'content-type': 'application/json', 'content-length': String(bytes.length), ...options.headers,
      },
    });
    const closed = new Promise<void>(resolve => { outgoing.once('close', () => resolve()); });
    let socketClosed: Promise<void> | undefined;
    let socket: Socket | undefined;
    outgoing.once('socket', assigned => {
      socket = assigned;
      socketClosed = new Promise<void>(resolve => { assigned.once('close', () => resolve()); });
    });
    let problem: { error: unknown } | undefined;
    const fail = (error: unknown) => { problem ??= { error }; };
    outgoing.on('error', fail);
    let reply: { status: number | undefined; body: unknown } | undefined;
    let reading: Promise<void> | undefined;
    try {
      outgoing.once('response', incoming => {
        incoming.on('error', fail);
        async function read(): Promise<void> {
          try {
            assert.equal(incoming.headers['content-type'], 'application/json;charset=utf-8');
            const chunks: Buffer[] = [];
            let size = 0;
            for await (const chunk of incoming) {
              if (!Buffer.isBuffer(chunk) || (size += chunk.length) > 8192) throw new Error('Invalid fixture response');
              chunks.push(chunk);
            }
            const body: unknown = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
            reply = { status: incoming.statusCode, body };
          } catch (error) {
            fail(error);
          } finally {
            incoming.destroy();
          }
        }
        reading = read();
      });
      outgoing.end(bytes);
      await closed;
    } finally {
      outgoing.destroy();
      await closed;
      socket?.destroy();
      await socketClosed;
      await reading;
    }
    if (problem) throw problem.error;
    if (!reply) throw new Error('HTTP fixture closed without a response');
    return reply;
  } finally {
    clearTimeout(timer);
  }
}

export async function heldTLS(own: Own, port: number, options: ConnectionOptions, connect = tls) {
  const socket = connect({ ...options, host: '127.0.0.1', port });
  let problem: Error | undefined;
  let reported: unknown;
  const closed = new Promise<void>(resolve => { socket.once('close', () => resolve()); });
  socket.on('error', error => { problem ??= error; });
  const timer = setTimeout(() => socket.destroy(new Error('TLS fixture deadline')), 900);
  socket.once('close', () => clearTimeout(timer));
  own(async () => {
    socket.destroy();
    await closed;
    clearTimeout(timer);
    if (problem && problem !== reported) throw problem;
  });
  try {
    await Promise.race([
      once(socket, 'secureConnect'),
      closed.then(() => { throw problem ?? new Error('TLS fixture closed'); }),
    ]);
  } catch (error) {
    reported = error;
    throw error;
  }
  return socket;
}

export async function raw(port: number, wire: string, halfClose = false): Promise<string> {
  const socket = new Socket();
  const closed = new Promise<void>(resolve => { socket.once('close', () => resolve()); });
  let problem: Error | undefined;
  socket.on('error', error => { problem ??= error; });
  const timer = setTimeout(() => socket.destroy(new Error('Raw fixture deadline')), 1200);
  try {
    socket.once('connect', () => {
      try {
        if (halfClose) socket.end(wire, 'latin1');
        else socket.write(wire, 'latin1');
      } catch (error) {
        socket.destroy(error instanceof Error ? error : new Error('Raw fixture write failed', { cause: error }));
      }
    });
    let response = '';
    socket.setEncoding('latin1').on('data', (part: string) => {
      response += part;
      if (response.length > 16384) socket.destroy(new Error('Raw fixture response too large'));
    });
    socket.connect(port, '127.0.0.1');
    await closed;
    if (problem) throw problem;
    return response;
  } finally {
    socket.destroy();
    await closed;
    clearTimeout(timer);
  }
}

const payload = '{"value":"certificate-rotation"}';

export function chunked(body: string): string {
  const wire: string[] = [];
  for (let i = 0; i < body.length; i += 61) {
    const chunk = body.slice(i, i + 61);
    wire.push(`${Buffer.byteLength(chunk, 'latin1').toString(16)}\r\n${chunk}\r\n`);
  }
  return wire.join('') + '0\r\n\r\n';
}

// Fixtures use ASCII so string length equals the number of bytes on the wire.
export function paddedHead(head: string, size: number): string {
  const field = 'X-Probe:';
  return head + field + ' '.repeat(size - head.length - field.length - 5) + 'x\r\n\r\n';
}

function response(code: number, body: string, extra = '', contentType = 'application/json;charset=utf-8'): string {
  return `HTTP/1.1 ${code} Test\r\nContent-Type: ${contentType}\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body, 'latin1')}\r\n${extra}\r\n${body}`;
}

export function reportPeerError(error: NodeJS.ErrnoException, expectsDisconnect: boolean, writeComplete: boolean,
                                fail: (error: Error) => void): void {
  if (expectsDisconnect && writeComplete && error.code === 'ECONNRESET') return;
  fail(error);
}

// These modes deliberately cause the gateway to abandon the TLS stream.
const disconnectModes = new Set([
  'hold', 'partial-body', 'duplicate', 'oversize-head', 'oversize-body', 'no-charset',
  'utf8', 'extra-response', 'wrong-error', 'wrong-schema', 'encoding', 'misdirected',
  'switch', 'upgrade-200', 'http10-chunked', 'http09-chunked', 'http20-chunked', 'connection-space', 'connection-obs-text', 'head-8193', 'chunked-8193', 'redirect',
  'stalled-oversize-chunk', 'stalled-oversize-head',
]);

function fixtureResponse(mode: string, redirect: string | undefined): string | undefined {
  switch (mode) {
    case 'hold': return undefined;
    case 'stalled-oversize-chunk':
      return 'HTTP/1.1 200 Test\r\nContent-Type: application/json;charset=utf-8\r\nTransfer-Encoding: chunked\r\n\r\n2001\r\n';
    case 'stalled-oversize-head': return `HTTP/1.1 200 Test\r\nX-Probe: ${'x'.repeat(8192)}`;
    case 'fixed': return response(200, payload);
    case 'http10-fixed': return response(200, payload).replace('HTTP/1.1', 'HTTP/1.0');
    case 'connection-space': return response(200, payload).replace('Connection: close', 'Connection: clo se');
    case 'connection-obs-text': return response(200, payload).replace('Connection: close', 'Connection: ÿ');
    case 'http10-chunked':
    case 'http09-chunked':
    case 'http20-chunked':
    case 'chunked':
    case 'chunked-8192':
    case 'chunked-8193': {
      const size = mode.startsWith('chunked-') ? Number(mode.slice(8)) : payload.length;
      const version = mode === 'http10-chunked' ? '1.0' : mode === 'http09-chunked' ? '0.9' :
        mode === 'http20-chunked' ? '2.0' : '1.1';
      return `HTTP/${version} 200 Test\r\nContent-Type: application/json;charset=utf-8\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n` +
        chunked(payload.padEnd(size));
    }
    case 'head-8192':
    case 'head-8193': {
      const head = `HTTP/1.1 200 Test\r\nContent-Type: application/json;charset=utf-8\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n`;
      return paddedHead(head, Number(mode.slice(5))) + payload;
    }
    case 'upgrade-200': return response(200, payload, 'Upgrade: probe\r\n').replace('Connection: close', 'Connection: Upgrade');
    case 'duplicate': return response(200, payload, `Content-Type: application/json;charset=utf-8\r\n`);
    case 'oversize-head': return response(200, payload, `X-Probe:${' '.repeat(8192)}x\r\n`);
    case 'oversize-body': return response(200, ' '.repeat(8192) + payload);
    case 'no-charset': return response(200, payload, '', 'application/json');
    case 'utf8': return response(200, Buffer.concat([Buffer.from('{"value":"'), Buffer.from([255]), Buffer.from('"}')]).toString('latin1'));
    case 'extra-response': return response(200, payload) + response(200, payload);
    case 'denied': return response(403, '{"error":{"code":"client_pin_denied","message":"client_pin_denied"}}');
    case 'wrong-error': return response(403, '{"error":{"code":"internal_error","message":"internal_error"}}');
    case 'wrong-schema': return response(403, '[]');
    case 'encoding': return response(200, payload, 'Content-Encoding: gzip\r\n');
    case 'misdirected': return response(421, payload);
    case 'switch': return 'HTTP/1.1 101 Test\r\nConnection: Upgrade\r\nUpgrade: probe\r\n\r\n';
    case 'redirect': return response(307, payload, `Location: http://127.0.0.1:${redirect}/value\r\n`);
    default: throw new Error(`Unexpected fixture mode ${mode}`);
  }
}

async function runFixture(): Promise<void> {
  const manifest = process.env.PKI_MANIFEST;
  const modes = process.env.FIXTURE_MODES?.split(',') ?? [];
  let requests = 0;
  let callbackFailure: { error: unknown } | undefined;
  const config = manifest ? credentials(manifest) : undefined;
  const sockets = new Set<import('node:net').Socket>();
  const server = config ? tlsServer({
    ca: config.ca, cert: config.old.server.cert, key: config.old.server.key,
    minVersion: 'TLSv1.3', requestCert: true, rejectUnauthorized: true,
  }, socket => {
    let head = '';
    let mode: string | undefined;
    let writeComplete = false;
    socket.on('error', error => reportPeerError(error, mode !== undefined && disconnectModes.has(mode), writeComplete, fail));

    function sent(marker?: string): (error?: Error | null) => void {
      writeComplete = false;
      return error => {
        if (error) return fail(error);
        writeComplete = true;
        if (marker) console.log(marker);
      };
    }
    function request(chunk: Buffer): void {
      try {
        head += chunk.toString('latin1');
        if (head.length > 8192) throw new Error('Fixture request exceeded limit');
        if (!head.includes('\r\n\r\n')) return;
        socket.off('data', request);
        if (!head.startsWith('GET /value HTTP/1.1\r\n')) throw new Error('Gateway used unexpected request');
        mode = modes[requests++] ?? modes.at(-1);
        socket.once('close', () => console.log('fixture released request'));
        console.log('fixture received request');
        if (mode === undefined) throw new Error('No fixture mode configured');
        if (mode === 'partial-body') {
          const wire = response(200, payload);
          const split = wire.length - payload.length + 8;
          socket.once('close', () => {
            clearTimeout(first);
            clearTimeout(last);
          });
          const first = setTimeout(() => {
            try {
              socket.write(wire.slice(0, split), 'latin1', sent('fixture sent partial body'));
            } catch (error) { fail(error); }
          }, 220);
          const last = setTimeout(() => {
            try {
              console.log('fixture sent final body');
              socket.write(wire.slice(split), 'latin1', sent());
              socket.end();
            } catch (error) { fail(error); }
          }, 560);
          return;
        }
        const wire = fixtureResponse(mode, process.env.REDIRECT_PORT);
        // Leave TCP open to exercise the framed body EOF contract.
        if (wire === undefined) writeComplete = true; // hold has no response bytes
        else socket.write(wire, 'latin1', sent('fixture sent response'));
      } catch (error) {
        fail(error);
      }
    }
    socket.on('data', request);
  }) : httpServer((request, res) => {
    try {
      if (request.url !== '/status') requests++;
      res.setHeader('connection', 'close');
      res.setHeader('content-type', 'application/json;charset=utf-8');
      res.end(JSON.stringify({ requests }));
    } catch (error) { fail(error); }
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  function fail(error: unknown): void {
    callbackFailure ??= { error };
    stop();
  }
  function stop() {
    server.close();
    for (const socket of sockets) socket.destroy();
  }
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture port');
    const closing = once(server, 'close');
    process.once('SIGTERM', stop);
    console.log(JSON.stringify({ service: 'fixture', port: address.port }));
    await closing;
    if (callbackFailure) throw new Error('Fixture callback failed', { cause: callbackFailure.error });
  } finally {
    process.off('SIGTERM', stop);
    stop();
  }
}

if (import.meta.main) await runFixture();
