import { channel } from 'node:diagnostics_channel';
import { ClientRequest } from 'node:http';
import { Socket } from 'node:net';

const mode = process.env.HOLD_CLI_CLOSE;
const realNow = performance.now.bind(performance);
let grantStarted: number | undefined;
let offset = 0;
if (mode === 'device') {
  Object.defineProperty(performance, 'now', {value: () => realNow() + offset});
}

channel('http.client.request.start').subscribe(event => {
  if (!event || typeof event !== 'object' || !('request' in event) ||
      !(event.request instanceof ClientRequest)) return;
  const request = event.request;
  if (mode === 'device' && request.path === '/device_authorization') grantStarted = performance.now();

  function observe(socket: Socket) {
    if (mode === 'device' && request.path === '/token') {
      // Keep the token RPC on its original clock until the real socket closes.
      // Leave nearly 400 ms for the final HTTP response but less than the held close.
      socket.once('close', () => {
        if (grantStarted === undefined) throw new Error('Missing issuance request');
        offset = grantStarted + 11600 - realNow();
      });
      return;
    }
    const issuance = mode === 'issuance' && request.path === '/device_authorization';
    if (!(issuance || (mode === 'device' && request.path === '/value') ||
          (mode === 'decision' && request.path === '/decision'))) return;

    const destroy = socket._destroy;
    socket._destroy = function (this: Socket, error, callback) {
      let released = false;
      const repeatedSignal = issuance || mode === 'decision';
      const abort = AbortController.prototype.abort;
      let aborts = 0;
      const release = () => {
        if (released) return;
        released = true;
        clearTimeout(timer);
        if (repeatedSignal) AbortController.prototype.abort = abort;
        destroy.call(this, error, callback);
      };
      const timer = setTimeout(release, mode === 'device' ? 550 : 2000);
      if (repeatedSignal) {
        // Observe the CLI's own signal handler without installing a fallback
        // signal listener that would hide the default action on the second signal.
        socket.once('close', () => process.stderr.write('fixture: socket closed\n'));
        AbortController.prototype.abort = function (reason?: unknown) {
          abort.call(this, reason);
          if (++aborts === 1) process.stderr.write('fixture: first signal handled\n');
          else release();
        };
      }
      process.stderr.write(issuance ? 'fixture: issuance socket close held\n' : 'fixture: final socket close held\n');
    };
  }

  if (request.socket instanceof Socket) observe(request.socket);
  else request.once('socket', observe);
});
