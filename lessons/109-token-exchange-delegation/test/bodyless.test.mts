import assert from 'node:assert/strict';
import { test } from 'node:test';
import { child, raw } from './fixture.mts';

test('integration: bodyless routes receive payload under the deadline and decoded cap before rejecting it', async t => {
  const server = child(t, ['--input-type=module', '--eval', `
    import {launch, response} from './transport.mts';
    launch('probe', {'/value': {method: 'GET', handle: ({res}) => response(res, 200, {unexpected: true})}});
  `]);
  const port = await server.port('probe');
  const head = 'GET /value HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\n';
  assert.match(await raw(t, port, head + 'Content-Length: 8193\r\n\r\n').done, /^HTTP\/1\.1 413 /);
  for (const [size, body, status] of [[0, '', 200], [1, 'x', 400], [1, '', 408], [8192, 'x'.repeat(8192), 400]] as const) {
    const reply = await raw(t, port, head + 'Content-Length: ' + size + '\r\n\r\n' + body).done;
    assert.match(reply, new RegExp('^HTTP/1\\.1 ' + status + ' '), 'Fixed length: ' + size + ', bytes sent: ' + body.length);
  }
  const partial = await raw(t, port, head + 'Transfer-Encoding: chunked\r\n\r\n1\r\nx\r\n').done;
  assert.match(partial, /^HTTP\/1\.1 408 /);
  for (const [size, status] of [[0, 200], [8192, 400], [8193, 413]] as const) {
    const body = '1\r\nx\r\n'.repeat(size) + '0\r\n\r\n';
    const reply = await raw(t, port, head + 'Transfer-Encoding: chunked\r\n\r\n' + body).done;
    assert.match(reply, new RegExp('^HTTP/1\\.1 ' + status + ' '), 'Decoded payload bytes: ' + size);
  }
});

test('integration: empty frames reach the bodyless route only after native request completion', async t => {
  const server = child(t, ['--input-type=module', '--eval', `
    import {launch, response} from './transport.mts';
    launch('probe', {'/value': {method: 'GET', handle: ({res}) => response(res, 200, {complete: res.req.complete})}});
  `]);
  const port = await server.port('probe');
  const head = 'GET /value HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\n';
  for (const frame of ['\r\n', 'Content-Length: 0\r\n\r\n', 'Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n']) {
    const reply = await raw(t, port, head + frame).done;
    assert.match(reply, /^HTTP\/1\.1 200 /);
    assert.ok(reply.endsWith('{"complete":true}'), reply);
  }
});


test('integration: route and method selection precede HTTP version validation', async t => {
  const server = child(t, ['--input-type=module', '--eval', `
    import {launch, response} from './transport.mts';
    launch('probe', {'/value': {method: 'GET', handle: ({res}) => response(res, 200, {})}});
  `]);
  const port = await server.port('probe');
  for (const [target, status, allow] of [
    ['HEAD /value', 405, 'GET'], ['GET /missing', 404, undefined], ['GET /value', 400, undefined],
  ] as const) {
    const reply = await raw(t, port, target + ' HTTP/1.0\r\nHost: 127.0.0.1:' + port + '\r\nConnection: close\r\n\r\n').done;
    assert.match(reply, new RegExp('^HTTP/1\\.1 ' + status + ' '), target);
    if (allow) assert.match(reply, /\r\nAllow: GET\r\n/i);
    if (target.startsWith('HEAD')) assert.equal(reply.split('\r\n\r\n')[1], '');
  }
});

test('integration: timely form and empty chunked EOF survive a queued callback past the receive cutoff', async t => {
  const server = child(t, ['--input-type=module', '--eval', `
    import {launch, response} from './transport.mts';
    let now = 0;
    Object.defineProperty(performance, 'now', {value: () => now});
    const handle = ({res, body}) => response(res, 200, {body, now});
    const service = launch('probe', {
      '/form': {method: 'POST', form: true, handle},
      '/empty': {method: 'GET', handle},
    });
    service.prependListener('request', req => {
      req.once('end', () => {
        // The body's end listeners all run at time zero. Node drains this
        // nextTick before the promise continuation that processes the body.
        process.nextTick(() => { now += 501; });
      });
    });
  `]);
  const port = await server.port('probe');
  for (const [request, headers, chunks, result] of [
    ['POST /form', 'Content-Type: application/x-www-form-urlencoded\r\n', '3\r\nx=1\r\n', {body: 'x=1', now: 501}],
    ['GET /empty', '', '', {body: '', now: 1002}],
  ] as const) {
    const reply = await raw(t, port, request + ' HTTP/1.1\r\nHost: 127.0.0.1:' + port +
      '\r\n' + headers + 'Transfer-Encoding: chunked\r\n\r\n' + chunks + '0\r\n\r\n').done;
    assert.match(reply, /^HTTP\/1\.1 200 /, request);
    assert.equal(reply.split('\r\n\r\n')[1], JSON.stringify(result), request);
  }
});
