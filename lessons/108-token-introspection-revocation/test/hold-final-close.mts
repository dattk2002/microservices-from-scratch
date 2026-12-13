import { channel } from 'node:diagnostics_channel';
import { ClientRequest } from 'node:http';
import { setTimeout } from 'node:timers';

// The peer leaves the socket open so destruction starts when the client
// has the complete framed body. Delay only the selected outbound request.
const path = process.env.TEST_HOLD_CLOSE_PATH ?? '/value';
const created = channel('http.client.request.created');
function observe(event: unknown) {
  if (!event || typeof event !== 'object' || !('request' in event) ||
      !(event.request instanceof ClientRequest) || event.request.path !== path) return;
  created.unsubscribe(observe);
  event.request.once('socket', socket => {
    const destroy = socket._destroy;
    socket._destroy = (error, callback) => {
      if (process.env.TEST_HOLD_CLOSE_BARRIER === '1') {
        // Acknowledge the first signal after the CLI's handler has run.
        process.once('SIGTERM', () => process.stdout.write('final_close_sigterm_received\n'));
        process.stdout.write('final_socket_destroy_started\n');
      }
      setTimeout(() => {
        socket.once('close', () => process.stderr.write('final_socket_closed\n'));
        destroy.call(socket, error, callback);
      }, 550);
    };
  });
}
created.subscribe(observe);
