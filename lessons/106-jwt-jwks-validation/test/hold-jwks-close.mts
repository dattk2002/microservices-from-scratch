import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { ClientRequest, ServerResponse } from 'node:http';
import { setTimeout } from 'node:timers';

// Only the resource subprocess imports this fixture. The peer leaves the socket
// open so destruction starts when the client has the complete framed body.
let closed = false;
const writeHead = ServerResponse.prototype.writeHead;
assert.ok(Reflect.set(ServerResponse.prototype, 'writeHead', function (this: ServerResponse, ...args: unknown[]) {
  if (this.req.url === '/value') assert.ok(closed, 'Resource sent headers before closing the JWKS socket');
  return Reflect.apply(writeHead, this, args);
}));

const created = channel('http.client.request.created');
function observe(event: unknown) {
  if (!event || typeof event !== 'object' || !('request' in event) ||
      !(event.request instanceof ClientRequest) || event.request.path !== '/jwks') return;
  created.unsubscribe(observe);
  event.request.once('socket', socket => {
    socket.once('close', () => {
      closed = true;
      process.stderr.write('final_socket_closed\n');
    });
    const destroy = socket._destroy;
    socket._destroy = (error, callback) => {
      setTimeout(() => {
        destroy.call(socket, error, callback);
      }, 550);
    };
  });
}
created.subscribe(observe);
