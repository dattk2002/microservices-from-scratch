import assert from 'node:assert/strict';
import { once } from 'node:events';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { deadline, Fault, readRequestBody, Wire } from '../transport.mts';
import { child, raw, ownedWait, cleanup } from './fixture.mts';

const head = Buffer.from('POST /form HTTP/1.1\r\nContent-Length: 3\r\n\r\n');

test('unit: request wire EOF keeps the first completion timestamp', () => {
  let now = 450;
  const wire = new Wire('request', () => now);
  wire.push(head);
  wire.begin(3);
  wire.push(Buffer.from('ab'));
  assert.equal(wire.bodyEOFAt, undefined);
  now = 499;
  wire.push(Buffer.from('c'));
  now = 500;
  wire.push(Buffer.from('GET /next HTTP/1.1\r\n\r\n'));
  assert.equal(wire.bodyEOFAt, 499);
});

test('unit: starting chunk framing later preserves the timestamp of buffered wire EOF', () => {
  let now = 499;
  const wire = new Wire('request', () => now);
  wire.push(Buffer.from('GET /value HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n'));
  now = 501;
  wire.begin('chunked');
  assert.equal(wire.bodyEOFAt, 499);
});

for (const at of [499, 500]) {
  test('unit: request EOF at ' + at + ' ms with native end after cutoff', async t => {
    let now = 475;
    t.mock.method(performance, 'now', () => now);
    const controller = new AbortController();
    let result: Promise<Buffer> | undefined;
    let message: IncomingMessage | undefined;
    let messageClosed: Promise<void> | undefined;
    const socket = new Socket();
    const closed = new Promise<void>(resolve => socket.once('close', resolve));
    t.after(async () => {
      controller.abort();
      message?.destroy();
      socket.destroy();
      await Promise.all([closed, messageClosed, result?.catch(() => {})]);
    });
    message = new IncomingMessage(socket);
    messageClosed = new Promise<void>(resolve => message?.once('close', resolve));
    const wire = new Wire('request');
    wire.push(head);
    wire.begin(3);
    result = readRequestBody(message, AbortSignal.any([t.signal, controller.signal]), 500, 408, wire);
    let settled = false;
    void result.finally(() => { settled = true; }).catch(() => {});
    now = at;
    wire.push(Buffer.from('abc'));
    now = 501;
    // Give the real receive timer its dispatch opportunity before native end.
    await ownedWait(t, 35);
    assert.equal(settled, at === 500);
    message.complete = true;
    message.push(Buffer.from('abc'));
    message.push(null);
    if (at === 499) assert.deepEqual(await result, Buffer.from('abc'));
    else await assert.rejects(result, error => error instanceof Fault && error.status === 408);
  });
}

for (const phase of ['before-end', 'after-end']) {
  test('integration: receive deadline uses framed EOF when the clock advances ' + phase, async t => {
    const preload = `
      import { IncomingMessage } from 'node:http';
      const emit = IncomingMessage.prototype.emit;
      const now = performance.now.bind(performance);
      let offset = 0;
      Object.defineProperty(performance, 'now', {value: () => now() + offset});
      IncomingMessage.prototype.emit = function (event, ...args) {
        const probe = event === 'end' && (this.url === '/form' || this.url === '/value');
        if (probe && ${JSON.stringify(phase)} === 'before-end') offset += 500;
        const result = emit.call(this, event, ...args);
        if (probe && ${JSON.stringify(phase)} === 'after-end') offset += 500;
        return result;
      };
    `;
    const server = child(t, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
      '--input-type=module', '--eval', `
        import { launch, response } from './transport.mts';
        launch('probe', {
          '/form': {method: 'POST', form: true, handle: ({body, res}) => response(res, 200, {body})},
          '/value': {method: 'GET', handle: ({res}) => response(res, 200, {value: 'ok'})},
        });
      `]);
    const port = await server.port('probe');
    const host = ' HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nConnection: close\r\n';
    const form = await raw(t, port, 'POST /form' + host +
      'Content-Type: application/x-www-form-urlencoded\r\nContent-Length: 3\r\n\r\na=b').done;
    assert.match(form, /^HTTP\/1\.1 200 /);
    assert.ok(form.endsWith('{"body":"a=b"}'));
    const empty = await raw(t, port, 'GET /value' + host + 'Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n').done;
    assert.match(empty, /^HTTP\/1\.1 200 /);
    assert.ok(empty.endsWith('{"value":"ok"}'));
  });
}

test('unit: native end must agree with wire payload bytes even at the same length', async t => {
  const socket = new Socket();
  const closed = new Promise<void>(resolve => socket.once('close', resolve));
  t.after(async () => { socket.destroy(); await closed; });
  const message = new IncomingMessage(socket);
  const messageClosed = new Promise<void>(resolve => message.once('close', resolve));
  t.after(async () => { message.destroy(); await messageClosed; });
  const wire = new Wire('request');
  wire.push(Buffer.concat([head, Buffer.from('abc')]));
  wire.begin(3);
  const result = readRequestBody(message, t.signal, performance.now() + 500, 408, wire);
  message.complete = true;
  message.push(Buffer.from('xyz'));
  message.push(null);
  await assert.rejects(result, error => error instanceof Fault && error.status === 400);
});

test('unit: request body arriving 550 ms after the first complete head misses its receive deadline', () => {
  let now = 0;
  const wire = new Wire('request', () => now);
  wire.push(head.subarray(0, -1));
  assert.equal(wire.headEOFAt, undefined);
  wire.push(head.subarray(-1));
  now = 100;
  wire.begin(3);
  now = 550;
  wire.push(Buffer.from('abc'));
  assert.equal(wire.headEOFAt, 0);
  assert.ok(wire.bodyEOFAt !== undefined);
  assert.equal(deadline(Infinity, wire.headEOFAt), 500);
  assert.ok(wire.bodyEOFAt >= deadline(Infinity, wire.headEOFAt));
});

test('integration: receive budget starts at the wire head before the native request callback', async t => {
  const server = child(t, ['--input-type=module', '--eval', `
    import {launch, response} from './transport.mts';
    let now = 0;
    Object.defineProperty(performance, 'now', {value: () => now});
    const probe = launch('probe', {
      '/form': {method: 'POST', form: true, handle: ({res}) => response(res, 200, {})},
    });
    probe.prependListener('request', req => {
      now = 100;
      req.socket.prependOnceListener('data', () => { now = 550; });
      req.socket.write('HTTP/1.1 100 Continue\\r\\n\\r\\n');
    });
  `]);
  const port = await server.port('probe');
  const client = raw(t, port, 'POST /form HTTP/1.1\r\nHost: 127.0.0.1:' + port +
    '\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 3\r\n\r\n');
  const stop = new AbortController();
  let ready: ReturnType<typeof once> | undefined;
  cleanup(t, async () => { stop.abort(); await ready?.catch(() => {}); });
  ready = once(client.socket, 'data', {signal: AbortSignal.any([t.signal, stop.signal])});
  await ready;
  client.socket.write('a=b');
  assert.match(await client.done, /\r\n\r\nHTTP\/1\.1 408 /);
});
