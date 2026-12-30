import { EventEmitter } from 'node:events';
import type { Client } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KEEPALIVE_INTERVAL_MS, startKeepalive } from '../src/main/ssh/keepalive.js';

function fakeClient() {
  const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  const ping = vi.fn();
  const client = Object.assign(new EventEmitter(), {
    _sock: socket,
    _protocol: { ping },
    _callbacks: [],
  });
  const errors: Error[] = [];
  client.on('error', (error: Error) => errors.push(error));
  return { client: client as unknown as Client, socket, ping, errors };
}

describe('keepalive', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('counts any traffic as life, even if pings go unanswered', () => {
    const { client, socket, ping, errors } = fakeClient();
    startKeepalive(client, () => false);
    for (let i = 0; i < 50; i += 1) {
      socket.emit('data', Buffer.alloc(1));
      vi.advanceTimersByTime(KEEPALIVE_INTERVAL_MS);
    }
    expect(ping).toHaveBeenCalledTimes(50);
    expect(errors).toEqual([]);
  });

  it('gives up on a silent idle connection after two minutes', () => {
    const { client, socket, errors } = fakeClient();
    startKeepalive(client, () => false);
    vi.advanceTimersByTime(KEEPALIVE_INTERVAL_MS * 3);
    expect(errors).toHaveLength(0);
    vi.advanceTimersByTime(KEEPALIVE_INTERVAL_MS);
    expect(errors).toHaveLength(1);
    expect(socket.destroy).toHaveBeenCalled();
  });

  it('waits ten minutes for a device that goes quiet during a transfer', () => {
    const { client, errors } = fakeClient();
    startKeepalive(client, () => true);
    vi.advanceTimersByTime(KEEPALIVE_INTERVAL_MS * 20);
    expect(errors).toHaveLength(0);
    vi.advanceTimersByTime(KEEPALIVE_INTERVAL_MS);
    expect(errors).toHaveLength(1);
  });
});
