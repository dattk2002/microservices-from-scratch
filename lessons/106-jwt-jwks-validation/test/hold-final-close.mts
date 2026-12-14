import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { ClientRequest } from 'node:http';
import { setTimeout } from 'node:timers';

// Only the CLI subprocess imports this fixture. The peer leaves the socket
// open so destruction starts when the client has the complete framed body.
let closed = false;
const write = process.stdout.write;
assert.ok(Reflect.set(process.stdout, 'write', function (...args: unknown[]) {
  assert.ok(closed, 'CLI wrote stdout before closing the final socket');
  return Reflect.apply(write, process.stdout, args);
}));

const created = channel('http.client.request.created');
function observe(event: unknown) {
  if (!event || typeof event !== 'object' || !('request' in event) ||
      !(event.request instanceof ClientRequest) || event.request.path !== '/value') return;
  created.unsubscribe(observe);
  event.request.once('socket', socket => {
    socket.once('close', () => {
      closed = true;
      process.stderr.write('final_socket_closed\n');
    });
    const destroy = socket._destroy;
    socket._destroy = (error, callback) => {
      const release = () => setTimeout(() => destroy.call(socket, error, callback), 550);
      if (process.env.HOLD_FINAL_CLOSE_FOR_SIGTERM === '1') {
        process.once('SIGTERM', () => {
          process.stderr.write('first_sigterm_received\n');
          release();
        });
        process.stderr.write('final_socket_close_held\n');
      } else {
        release();
      }
    };
  });
}
created.subscribe(observe);
