import type { Client as SshClient } from 'ssh2';

/** §3.7 — SSH keepalive. */
export const KEEPALIVE_INTERVAL_MS = 30_000;
/** Silent intervals tolerated on an idle connection before it is called dead. */
const MISSED_IDLE = 3;
/**
 * The same while a file is moving — ten minutes. A switch erasing flash, or a server
 * flushing gigabytes to a slow disk, can answer nothing for minutes and still be fine.
 */
const MISSED_TRANSFERRING = 20;

interface ClientInternals {
  _sock?: NodeJS.EventEmitter & { destroy(): void };
  _protocol?: { ping(): void };
  _callbacks?: (() => void)[];
}

/**
 * Keeps a connection alive, and notices when it has died.
 *
 * ssh2 has this built in, but counts only direct replies to its pings: a device that
 * ignores them is disconnected after two minutes even with a file streaming. Here anything
 * received counts as a sign of life, and a transfer in progress is given more patience.
 *
 * Returns the function that stops it.
 */
export function startKeepalive(client: SshClient, transferring: () => boolean): () => void {
  const internals = client as unknown as ClientInternals;
  const socket = internals._sock;
  let heard = false;
  let missed = 0;

  const onData = () => {
    heard = true;
  };
  socket?.on('data', onData);

  const timer = setInterval(() => {
    missed = heard ? 0 : missed + 1;
    heard = false;
    if (missed > (transferring() ? MISSED_TRANSFERRING : MISSED_IDLE)) {
      stop();
      client.emit(
        'error',
        Object.assign(new Error('Keepalive timeout — the device stopped answering'), {
          level: 'client-timeout',
        }),
      );
      socket?.destroy();
      return;
    }
    try {
      // ssh2 matches replies to requests by order, so the ping needs a place in the queue.
      internals._callbacks?.push(() => {});
      internals._protocol?.ping();
    } catch {
      // The connection is already being torn down; its own close event reports it.
    }
  }, KEEPALIVE_INTERVAL_MS);

  const stop = () => {
    clearInterval(timer);
    socket?.removeListener('data', onData);
  };
  client.once('close', stop);
  return stop;
}
