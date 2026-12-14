import { channel } from 'node:diagnostics_channel';
import { ClientRequest } from 'node:http';
import type { Socket } from 'node:net';
import { setTimeout } from 'node:timers';

// Only the front and CLI test subprocesses import this fixture.
// Hold the outgoing /value socket during destruction.
const created = channel('http.client.request.created');
function observe(event: unknown) {
  if (!event || typeof event !== 'object' || !('request' in event) ||
      !(event.request instanceof ClientRequest) || event.request.path !== '/value') return;
  created.unsubscribe(observe);
  event.request.once('socket', socket => {
    if (holdShutdownSocket) {
      holdShutdownSocket(socket);
      return;
    }
    const destroy = socket._destroy;
    socket._destroy = (error, callback) => {
      if (process.env.HOLD_FINAL_CLOSE_BARRIER === '1') process.stderr.write('final_close_held\n');
      setTimeout(() => {
        if (process.argv[2] === '--run') {
          socket.once('close', () => process.stderr.write('final_socket_closed\n'));
        }
        destroy.call(socket, error, callback);
      }, 550);
    };
  });
}
function watchShutdown() {
  // Node binds process.emit when it installs a native signal watcher. Observe
  // dispatch from the preload without installing a listener that masks default termination.
  const emit = process.emit;
  let firstSignalSeen = false;
  let inFirstSignal = false;
  let release: (() => void) | undefined;
  Reflect.set(process, 'emit', function (event: string | symbol, ...args: unknown[]) {
    if (event !== 'SIGTERM') return Reflect.apply(emit, process, [event, ...args]);
    if (firstSignalSeen) {
      const handled: unknown = Reflect.apply(emit, process, [event, ...args]);
      if (release) {
        process.stderr.write('second_shutdown_signal\n');
        release();
      }
      return handled;
    }
    firstSignalSeen = true;
    inFirstSignal = true;
    try { return Reflect.apply(emit, process, [event, ...args]); }
    finally { inFirstSignal = false; }
  });
  return (socket: Socket) => {
    const destroy = socket._destroy;
    socket._destroy = (error, callback) => {
      if (!inFirstSignal) {
        destroy.call(socket, error, callback);
        return;
      }
      release = () => {
        if (!release) return;
        release = undefined;
        clearTimeout(timer);
        socket.once('close', () => process.stderr.write('final_socket_closed\n'));
        destroy.call(socket, error, callback);
      };
      const timer = setTimeout(release, 1500);
      process.stderr.write('final_close_held\n');
    };
  };
}

const holdShutdownSocket = process.env.HOLD_FINAL_CLOSE_BARRIER === 'shutdown' ? watchShutdown() : undefined;
created.subscribe(observe);
