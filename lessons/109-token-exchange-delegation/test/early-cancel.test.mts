import { TextDecoder, inspect } from 'node:util';
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { EventEmitter } from 'node:events';
import http, { ClientRequest, type IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { deadline, Fault, installShutdown, outbound } from '../transport.mts';

// Keep the real Node ClientRequest/Agent lifecycle, but hold socket destruction
// behind a barrier. No listener, dial, wall-clock boundary or fake request is used.
test('unit: immediate outbound cancellation joins a socket before its request socket event', async t => {
  class HeldSocket extends Socket {
    releaseDestroy: (() => void) | undefined;
    override _destroy(_error: Error | null, callback: (error?: Error | null) => void) {
      this.releaseDestroy = () => {
        this.releaseDestroy = undefined;
        callback();
        this.emit('close', false);
      };
    }
  }
  const socket = new HeldSocket();
  let closeObserved = false;
  const closed = new Promise<void>(resolve => socket.once('close', () => { closeObserved = true; resolve(); }));
  const original = http.Agent.prototype.createConnection;
  const controller = new AbortController();
  let pending: Promise<void> | undefined;
  const release = async () => {
    http.Agent.prototype.createConnection = original;
    controller.abort();
    socket.destroy();
    socket.releaseDestroy?.();
    await closed;
    await pending;
  };
  t.after(release);
  http.Agent.prototype.createConnection = function () { return socket; };
  let settled = false;
  pending = outbound(new URL('http://127.0.0.1:3456/value'), {
    method: 'GET', end: deadline(), statuses: [200], signal: controller.signal,
  }).then(() => { settled = true; assert.fail('An aborted request must not succeed'); }, error => {
    settled = true;
    assert.ok(error instanceof Fault && error.status === 502);
  });
  void pending.catch(() => {});
  controller.abort();
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(socket.destroyed, true);
    assert.equal(closeObserved, false);
    assert.equal(settled, false, 'Outbound settled while its early-cancelled socket was still closing');
  } finally {
    await release();
  }
});

class HeldSocket extends Socket {
  releaseDestroy: (() => void) | undefined;
  override _destroy(_error: Error | null, callback: (error?: Error | null) => void) {
    this.releaseDestroy = () => {
      this.releaseDestroy = undefined;
      callback();
      this.emit('close', false);
    };
  }
}

test('unit: fixture scope joins a request cancelled before its socket event', async t => {
  const {cleanupStack, ownedHttpRequest} = await import('./fixture.mts');
  const scope = cleanupStack();
  const socket = new HeldSocket();
  let closeObserved = false;
  socket.once('close', () => { closeObserved = true; });
  const original = http.Agent.prototype.createConnection;
  let closing: Promise<void> | undefined;
  let observed: Promise<void> | undefined;
  t.after(async () => {
    http.Agent.prototype.createConnection = original;
    const done = closing ?? scope.close();
    socket.destroy();
    socket.releaseDestroy?.();
    await Promise.all([done, observed]);
  });
  http.Agent.prototype.createConnection = function () { return socket; };
  const request = ownedHttpRequest(scope.add, 'http://127.0.0.1:3456/value', {
    method: 'GET', headers: {Connection: 'close'},
  });
  let scopeSettled = false;
  let requestSettled = false;
  observed = request.then(() => assert.fail('A cancelled request must reject'), error => {
    requestSettled = true;
    assert.match(String(error), /HTTP fixture released/);
  });
  void observed.catch(() => {});
  closing = scope.close().then(() => {
    scopeSettled = true;
    assert.equal(closeObserved, true, 'Scope resolved before socket close');
    assert.equal(requestSettled, true, 'Scope resolved before the request settled');
  });
  void closing.catch(() => {});
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(socket.destroyed, true);
  assert.equal(closeObserved, false);
  assert.equal(requestSettled, false, 'Request settled while its socket was still closing');
  assert.equal(scopeSettled, false, 'Scope settled while the request was still closing');
  socket.releaseDestroy?.();
  await Promise.all([closing, observed]);
});

test('unit: fixture scope reports an unawaited response parse failure', async t => {
  const {cleanupStack, ownedHttpRequest} = await import('./fixture.mts');
  const scope = cleanupStack();
  class ReplySocket extends HeldSocket {
    override _write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      callback();
    }
  }
  const socket = new ReplySocket();
  const original = http.Agent.prototype.createConnection;
  let failure: unknown;
  const closed = new Promise<void>(resolve => socket.once('close', resolve));
  t.after(async () => {
    http.Agent.prototype.createConnection = original;
    const done = scope.close();
    socket.destroy();
    socket.releaseDestroy?.();
    await closed;
    await done.catch(error => { if (error !== failure) throw error; });
  });
  http.Agent.prototype.createConnection = function () { return socket; };
  const request = ownedHttpRequest(scope.add, 'http://127.0.0.1:3456/value', {
    method: 'GET', headers: {Connection: 'close'},
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  socket.push(Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 8\r\nConnection: close\r\n\r\ntestKeyA'));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(socket.destroyed, true, 'The fixture should have started closing the response');
  socket.releaseDestroy?.();
  // Let the operation reject before attaching any caller-side handler.
  await new Promise<void>(resolve => setImmediate(resolve));
  await assert.rejects(scope.close(), error => {
    failure = error;
    assert.ok(!inspect(error, {showHidden: true}).includes('testKeyA'), 'Parser diagnostic disclosed response credentials');
    return error instanceof SyntaxError;
  });
  await assert.rejects(request, error => error === failure);
});

for (const detach of [false, true]) {
  test(`unit: fixture joins a ${detach ? 'detached' : 'native'} 101 close and reports the failure`, async t => {
    const {cleanupStack, ownedHttpRequest} = await import('./fixture.mts');
    const scope = cleanupStack();
    class ReplySocket extends HeldSocket {
      override _write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
        callback();
      }
    }
    const socket = new ReplySocket();
    const original = http.Agent.prototype.createConnection;
    let closing: Promise<void> | undefined;
    let failure: unknown;
    const observedChecks: Promise<void>[] = [];
    const events = channel('http.client.request.start');
    function listen(event: unknown) {
      if (event && typeof event === 'object' && 'request' in event &&
          event.request instanceof ClientRequest && event.request.path === '/value') {
        // Exercise Node's detached-socket branch without taking over cleanup.
        event.request.once('upgrade', () => {});
      }
    }
    t.after(async () => {
      if (detach) events.unsubscribe(listen);
      http.Agent.prototype.createConnection = original;
      socket.destroy();
      socket.releaseDestroy?.();
      await (closing ?? scope.close()).catch(error => { if (error !== failure) throw error; });
      await Promise.all(observedChecks);
    });
    if (detach) events.subscribe(listen);
    http.Agent.prototype.createConnection = function () { return socket; };
    const request = ownedHttpRequest(scope.add, 'http://127.0.0.1:3456/value', {
      method: 'GET', headers: {Connection: 'upgrade', Upgrade: 'lesson'},
    });
    const rejected = assert.rejects(request, error => {
      failure = error;
      return error instanceof Error && /closed before response/.test(error.message);
    });
    void rejected.catch(() => {});
    observedChecks.push(rejected);
    await new Promise<void>(resolve => setImmediate(resolve));
    socket.push(Buffer.from('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: lesson\r\n\r\n'));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(socket.destroyed, true);
    let settled = false;
    closing = scope.close().finally(() => { settled = true; });
    void closing.catch(() => {});
    const reported = assert.rejects(closing, error => error === failure);
    void reported.catch(() => {});
    observedChecks.push(reported);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'Scope settled before the socket finished closing');
    socket.releaseDestroy?.();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(settled, true, 'Scope stayed pending after the request and socket closed');
    await Promise.all([rejected, reported]);
  });
}


test('unit: concurrent cleanup callers both join the same in-progress drain', async t => {
  const {cleanupStack} = await import('./fixture.mts');
  const scope = cleanupStack();
  let unblock: () => void = () => {};
  const barrier = new Promise<void>(resolve => { unblock = resolve; });
  scope.add(() => barrier);
  let first: Promise<void> | undefined;
  let second: Promise<void> | undefined;
  let observed: Promise<void> | undefined;
  let secondSettled = false;
  const release = async () => {
    unblock();
    const outcomes = await Promise.allSettled([first, second, observed]);
    const rejected = outcomes.find(outcome => outcome.status === 'rejected');
    if (rejected) throw rejected.reason;
  };
  t.after(release);
  try {
    first = scope.close();
    void first.catch(() => {});
    second = scope.close();
    observed = second.then(() => { secondSettled = true; });
    void observed.catch(() => {});
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(secondSettled, false, 'The second cleanup returned while the first was still draining');
  } finally {
    await release();
  }
});

import {cleanupStack, waitInScope} from './fixture.mts';
test('unit: fixture cleanup aborts and joins a pending wait while the caller stays active', async () => {
  const scope = cleanupStack();
  const caller = new AbortController();
  let settled = false;
  scope.add(() => assert.equal(settled, true, 'Cleanup advanced before the timer settled'));
  const timer = waitInScope(scope, caller.signal, 100);
  const rejected = assert.rejects(timer.catch(error => {
    settled = true;
    throw error;
  }), {name: 'AbortError'});
  await Promise.all([scope.close(), rejected]);
  assert.equal(caller.signal.aborted, false);
});

test('unit: framed reply inspection rejects before teardown and retains its fault after cutoff', async t => {
  class ReplySocket extends HeldSocket {
    override _write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      callback();
    }
  }
  const socket = new ReplySocket();
  const closed = new Promise<void>(resolve => socket.once('close', resolve));
  const original = http.Agent.prototype.createConnection;
  const controller = new AbortController();
  let pending: ReturnType<typeof outbound> | undefined;
  t.after(async () => {
    http.Agent.prototype.createConnection = original;
    controller.abort();
    socket.destroy();
    socket.releaseDestroy?.();
    await closed;
    await pending?.catch(() => {});
  });
  http.Agent.prototype.createConnection = function () { return socket; };
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  let inspected = false;
  const rejected = new Fault(502);
  const options = {
    method: 'GET' as const, end: deadline(), statuses: [200], signal: controller.signal,
    inspect(peer: Awaited<ReturnType<typeof outbound>>) {
      assert.equal(peer.text, '{}');
      assert.equal(socket.destroyed, false);
      inspected = true;
      throw rejected;
    },
  };
  pending = outbound(new URL('http://127.0.0.1:3456/value'), options);
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  socket.push(Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}'));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(inspected, true);
  assert.equal(socket.destroyed, true);
  assert.equal(settled, false);
  now = options.end + 1;
  socket.releaseDestroy?.();
  await assert.rejects(pending, error => error === rejected);
});

test('unit: fixture reports a late response error after joining socket close', async t => {
  const {cleanupStack, ownedHttpRequest} = await import('./fixture.mts');
  const scope = cleanupStack();
  class ReplySocket extends HeldSocket {
    override _write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      callback();
    }
  }
  const socket = new ReplySocket();
  const closed = new Promise<void>(resolve => socket.once('close', resolve));
  const original = http.Agent.prototype.createConnection;
  const failure = new Error('Unexpected response error during socket teardown');
  const events = channel('http.client.request.start');
  let response: IncomingMessage | undefined;
  function listen(event: unknown) {
    if (event && typeof event === 'object' && 'request' in event &&
        event.request instanceof ClientRequest && event.request.path === '/value') {
      event.request.once('response', message => { response = message; });
    }
  }
  t.after(async () => {
    events.unsubscribe(listen);
    http.Agent.prototype.createConnection = original;
    const done = scope.close();
    socket.destroy();
    socket.releaseDestroy?.();
    await closed;
    await done.catch(error => { if (error !== failure) throw error; });
  });
  events.subscribe(listen);
  http.Agent.prototype.createConnection = function () { return socket; };
  const request = ownedHttpRequest(scope.add, 'http://127.0.0.1:3456/value', {
    method: 'GET', headers: {Connection: 'close'},
  });
  let settled = false;
  void request.finally(() => { settled = true; }).catch(() => {});
  await new Promise<void>(resolve => setImmediate(resolve));
  socket.push(Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}'));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(response?.readableEnded, 'The response body has finished');
  assert.ok(socket.releaseDestroy, 'Socket close is held');
  response.emit('error', failure);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(settled, false, 'Fixture settled before socket close');
  socket.releaseDestroy();
  await assert.rejects(request, error => error === failure);
  await assert.rejects(scope.close(), error => error === failure);
});

for (const malformed of [false, true]) {
  test('unit: timely framed reply retains ' + (malformed ? '502 from' : 'success after') + ' inspection past cutoff', async t => {
    class ReplySocket extends HeldSocket {
      override _write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
        callback();
      }
    }
    const socket = new ReplySocket();
    const closed = new Promise<void>(resolve => socket.once('close', resolve));
    const original = http.Agent.prototype.createConnection;
    const controller = new AbortController();
    let pending: ReturnType<typeof outbound> | undefined;
    t.after(async () => {
      http.Agent.prototype.createConnection = original;
      controller.abort();
      socket.destroy();
      socket.releaseDestroy?.();
      await closed;
      await pending?.catch(() => {});
    });
    http.Agent.prototype.createConnection = function () { return socket; };
    let now = 1000;
    t.mock.method(performance, 'now', () => now);
    let inspected = false;
    const rejected = new Fault(502);
    const options = {
      method: 'GET' as const, end: deadline(), statuses: [200], signal: controller.signal,
      inspect(peer: Awaited<ReturnType<typeof outbound>>) {
        assert.equal(peer.text, '{}');
        assert.equal(socket.destroyed, false);
        inspected = true;
        now = options.end + 1;
        if (malformed) throw rejected;
      },
    };
    pending = outbound(new URL('http://127.0.0.1:3456/value'), options);
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    socket.push(Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}'));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(inspected, true);
    assert.equal(socket.destroyed, true);
    assert.equal(settled, false);
    assert.ok(socket.releaseDestroy, 'Socket close is held');
    socket.releaseDestroy();
    if (malformed) await assert.rejects(pending, error => error === rejected);
    else assert.equal((await pending).text, '{}');
  });
}

for (const [phase, arrival, status] of [
  ['headers', 499, 200],
  ['headers', 499, 502],
  ['header-only', 499, 502],
  ['header-only', 500, 504],
  ['framing', 499, 200],
  ['UTF-8', 499, 502],
  ['framing', 500, 504],
  ['head-fault', 499, 502],
  ['framing-fault', 499, 502],
] as const) {
  test('unit: outbound EOF at ' + arrival + ' during ' + phase + ' yields ' + status, async t => {
    class ReplySocket extends HeldSocket {
      override _write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
        callback();
      }
    }
    const socket = new ReplySocket();
    const controller = new AbortController();
    const closed = new Promise<void>(resolve => socket.once('close', resolve));
    let pending: ReturnType<typeof outbound> | undefined;
    t.after(async () => {
      controller.abort();
      socket.destroy();
      socket.releaseDestroy?.();
      await closed;
      await pending?.catch(() => {});
    });
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    t.mock.method(http.Agent.prototype, 'createConnection', () => socket);
    const statuses = [200];
    if (phase === 'headers' || phase === 'header-only') {
      const includes = statuses.includes.bind(statuses);
      statuses.includes = (value: number) => { now = 501; return includes(value); };
    }
    if (phase === 'framing' || phase === 'framing-fault') {
      const copy = Buffer.prototype.copy;
      t.mock.method(Buffer.prototype, 'copy', function (this: Buffer, target: Uint8Array, offset?: number, start?: number, end?: number) {
        if (now === arrival) now = 501;
        return copy.call(this, target, offset, start, end);
      });
    }
    if (phase === 'head-fault') {
      const fromCharCode = String.fromCharCode;
      t.mock.method(String, 'fromCharCode', (...codes: number[]) => { now = 501; return fromCharCode(...codes); });
    }
    if (phase === 'UTF-8') {
      const decode = TextDecoder.prototype.decode;
      t.mock.method(TextDecoder.prototype, 'decode', function (this: TextDecoder, ...args: Parameters<TextDecoder['decode']>) {
        now = 501;
        return decode.apply(this, args);
      });
    }
    pending = outbound(new URL('http://127.0.0.1:3456/value'), {
      method: 'GET', end: 500, statuses, signal: controller.signal,
    });
    void pending.catch(() => {});
    await new Promise<void>(resolve => setImmediate(resolve));
    const replyStatus = (phase === 'headers' && status === 502) || phase === 'header-only' ? 421 : 200;
    const body = phase === 'UTF-8' ? Buffer.from([0xff, 0xff]) : Buffer.from(phase === 'framing-fault' ? '{}X' : '{}');
    const head = Buffer.from('HTTP/1.1 ' + replyStatus + ' Reply\r\nContent-Type: application/json;charset=utf-8\r\nContent-Length: 2\r\n' + (phase === 'head-fault' ? 'Content-Length: 2\r\n' : '') + '\r\n');
    if (phase === 'framing' || phase === 'framing-fault') socket.push(head);
    const final = phase === 'header-only' ? head :
      phase === 'framing' || phase === 'framing-fault' ? body : Buffer.concat([head, body]);
    now = arrival;
    socket.push(final);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(now, 501, 'The clock crossed the cutoff during processing');
    assert.ok(socket.releaseDestroy, 'Socket close is held');
    socket.releaseDestroy();
    if (status === 200) assert.equal((await pending).text, '{}');
    else await assert.rejects(pending, error => error instanceof Fault && error.status === status);
  });
}

test('unit: repeated shutdown signals stay handled while cleanup starts only once', () => {
  const signals = new EventEmitter();
  let cleanups = 0;
  const stop = installShutdown(signals, () => { cleanups++; });
  assert.equal(signals.emit('SIGTERM'), true);
  assert.equal(signals.emit('SIGTERM'), true, 'Repeated SIGTERM would take the default action');
  assert.equal(signals.emit('SIGINT'), true, 'SIGINT would take the default action during SIGTERM cleanup');
  stop();
  assert.equal(cleanups, 1);
});

for (const [event, arrival, status] of [
  ['invalid status', 199, 502],
  ['invalid status', 200, 504],
  ['NUL header', 199, 502],
  ['NUL header', 200, 504],
  ['split header', 199, 502],
  ['split header', 200, 504],
  ['connection error', 201, 504],
  ['signal abort', 201, 504],
] as const) {
  test(`unit: outbound ${event} at ${arrival} ms yields ${status}`, async t => {
    class ReplySocket extends HeldSocket {
      override _write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
        callback();
      }
    }
    const socket = new ReplySocket();
    const closed = new Promise<void>(resolve => socket.once('close', resolve));
    const controller = new AbortController();
    let pending: ReturnType<typeof outbound> | undefined;
    t.after(async () => {
      controller.abort();
      socket.destroy();
      socket.releaseDestroy?.();
      await closed;
      await pending?.catch(() => {});
    });

    let now = 0;
    t.mock.method(performance, 'now', () => now);
    t.mock.method(http.Agent.prototype, 'createConnection', () => socket);
    if (event !== 'connection error' && event !== 'signal abort') {
      const fromCharCode = String.fromCharCode;
      t.mock.method(String, 'fromCharCode', (...codes: number[]) => {
        if (now === arrival) now = 201;
        return fromCharCode(...codes);
      });
    }
    pending = outbound(new URL('http://127.0.0.1:3456/value'), {
      method: 'GET', end: 200, statuses: [200], signal: controller.signal,
    });
    void pending.catch(() => {});
    await new Promise<void>(resolve => setImmediate(resolve));

    if (event !== 'connection error' && event !== 'signal abort') {
      if (event === 'split header') {
        socket.push(Buffer.from('HTTP/1.1 200 OK\r\n'));
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      const packet = Buffer.from(event === 'split header' ? 'Content-Length@' :
        event === 'NUL header' ? 'HTTP/1.1 200 OK\r\nX-Extension: \0\r\nContent-Type: application/json;charset=utf-8\r\nContent-Length: 2\r\n\r\n{}' :
        'HTTP/1.1 xxx Reply\r\nContent-Type: application/json;charset=utf-8\r\nContent-Length: 2\r\n\r\n{}');
      now = arrival;
      socket.push(packet);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(now, 201, 'The clock crossed the cutoff during processing');
    } else {
      now = 199;
      socket.push(Buffer.from('HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\nContent-Length: 2\r\n\r\n{'));
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(socket.destroyed, false, 'The prior batch is valid and incomplete');
      now = arrival;
      if (event === 'connection error') socket.emit('error', Object.assign(new Error('reset'), {code: 'ECONNRESET'}));
      else controller.abort();
    }
    assert.ok(socket.releaseDestroy, 'Socket close is held');
    socket.releaseDestroy();
    await assert.rejects(pending, error => error instanceof Fault && error.status === status);
  });
}

for (const [framing, body, surplus, at, status] of [
  ['Content-Length: 2', '{}', 'X', 199, 502],
  ['Transfer-Encoding: chunked', '2\r\n{}\r\n0\r\n\r\n', 'X', 199, 502],
  ['Content-Length: 2', '{}', 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n', 199, 502],
  ['Content-Length: 2', '{}', 'X', 200, 504],
] as const) {
  test(`unit: outbound rejects queued ${surplus === 'X' ? 'surplus' : 'second reply'} with ${framing} at ${at} ms`, async t => {
    class ReplySocket extends HeldSocket {
      override _write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
        callback();
      }
    }
    const socket = new ReplySocket();
    const closed = new Promise<void>(resolve => socket.once('close', resolve));
    const controller = new AbortController();
    let pending: ReturnType<typeof outbound> | undefined;
    t.after(async () => {
      controller.abort();
      socket.destroy();
      socket.releaseDestroy?.();
      await closed;
      await pending?.catch(() => {});
    });
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    t.mock.method(http.Agent.prototype, 'createConnection', () => socket);
    pending = outbound(new URL('http://127.0.0.1:3456/value'), {
      method: 'GET', end: 200, statuses: [200], signal: controller.signal,
    });
    void pending.catch(() => {});
    await new Promise<void>(resolve => setImmediate(resolve));
    socket.pause();
    socket.push(Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: application/json;charset=utf-8\r\n${framing}\r\n\r\n${body}`));
    socket.push(Buffer.from(surplus));
    now = at;
    socket.resume();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(socket.releaseDestroy, 'Framed EOF starts teardown without waiting for FIN');
    now = 201;
    socket.releaseDestroy();
    await assert.rejects(pending, error => error instanceof Fault && error.status === status);
  });
}


test('unit: fixture native HTTP parser diagnostics omit packet bytes in request and cleanup', async t => {
  const {cleanupStack, ownedHttpRequest} = await import('./fixture.mts');
  const scope = cleanupStack();
  class ReplySocket extends HeldSocket {
    override _write(_chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      callback();
    }
  }
  const socket = new ReplySocket();
  const closed = new Promise<void>(resolve => socket.once('close', resolve));
  let failure: unknown;
  let pending: Promise<unknown> | undefined;
  t.after(async () => {
    socket.destroy();
    socket.releaseDestroy?.();
    await closed;
    await pending?.catch(error => { if (error !== failure) throw error; });
    await scope.close().catch(error => { if (error !== failure) throw error; });
  });
  t.mock.method(http.Agent.prototype, 'createConnection', () => socket);
  pending = ownedHttpRequest(scope.add, 'http://127.0.0.1:3456/value', {
    method: 'GET', headers: {Connection: 'close'},
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  socket.push(Buffer.from('HTTP/1.1 200 OK\r\nX-Debug: testKeyA\0\r\n\r\n'));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(socket.destroyed, true);
  socket.releaseDestroy?.();
  await pending.catch(error => { failure = error; });
  assert.ok(failure instanceof Error, 'Malformed headers must reject');
  await assert.rejects(scope.close(), error => error === failure);
  const diagnostics = inspect(failure, {showHidden: true}) + JSON.stringify(failure);
  assert.ok(!diagnostics.includes('rawPacket'), 'Native parser packet retained in diagnostics');
  assert.ok(!diagnostics.includes('testKeyA'), 'Native parser credential retained in diagnostics');
  assert.ok(!diagnostics.includes('74 65 73 74 4b 65 79 41'), 'Native parser credential retained as hex');
});
