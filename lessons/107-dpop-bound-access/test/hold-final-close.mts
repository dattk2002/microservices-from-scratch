import { channel } from 'node:diagnostics_channel';
import { ClientRequest } from 'node:http';
import { setTimeout } from 'node:timers';

// Only the CLI subprocess imports this fixture. The peer leaves the socket
// open so destruction starts when the client has the complete framed body.
const created = channel('http.client.request.created');
function observe(event: unknown) {
  if (!event || typeof event !== 'object' || !('request' in event) ||
      !(event.request instanceof ClientRequest) || event.request.path !== '/value') return;
  created.unsubscribe(observe);
  event.request.once('socket', socket => {
    const destroy = socket._destroy;
    socket._destroy = (error, callback) => {
      if (process.env.TEST_HOLD_CLOSE_BARRIER === '1') {
        process.once('SIGTERM', () => process.stdout.write('first_sigterm_received\n'));
        process.stdout.write('final_socket_close_held\n');
      }
      setTimeout(() => {
        socket.once('close', () => process.stderr.write('final_socket_closed\n'));
        destroy.call(socket, error, callback);
      }, 550);
    };
  });
}
created.subscribe(observe);
