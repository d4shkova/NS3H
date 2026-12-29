import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { ClientChannel, Connection, Server as SshServer } from 'ssh2';
import { afterEach, describe, expect, it } from 'vitest';
import { SshConnection } from '../src/main/ssh/connection.js';

const { Server } = createRequire(import.meta.url)('ssh2') as { Server: typeof SshServer };

/** An SSH server that accepts anyone, echoes an exec channel, and offers a shell. */
async function serve() {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  const state: { peer?: Connection; shell?: ClientChannel } = {};
  const server = new Server({ hostKeys: [privateKey] }, (peer) => {
    state.peer = peer;
    peer.on('error', () => {});
    peer.on('authentication', (context) => context.accept());
    peer.on('session', (accept) => {
      const session = accept();
      session.on('pty', (ok) => ok?.());
      session.on('shell', (ok) => {
        state.shell = ok() as unknown as ClientChannel;
      });
      session.on('exec', (ok) => {
        const channel = ok();
        channel.pipe(channel);
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, state, port: (server.address() as AddressInfo).port };
}

describe('a long-lived SSH connection', () => {
  const cleanup: (() => void)[] = [];
  afterEach(() => cleanup.splice(0).forEach((step) => step()));

  async function connect(shell: boolean) {
    const { server, state, port } = await serve();
    const seen = { verified: 0, closed: [] as string[], notices: [] as string[] };
    const connection = new SshConnection(
      {
        name: 'test',
        address: '127.0.0.1',
        port,
        auth: { kind: 'password', username: 'u', password: 'p' },
      },
      {
        onData: () => {},
        onConnected: () => {},
        onClosed: (detail) => seen.closed.push(detail),
        onError: (detail) => seen.closed.push(detail),
        onNotice: (level, text) => {
          if (level === 'warn') seen.notices.push(text);
        },
        verifyHostKey: async () => {
          seen.verified += 1;
          return true;
        },
        promptAuth: async () => null,
      },
      { shell },
    );
    cleanup.push(() => {
      connection.close();
      server.close();
    });
    await connection.open();
    return { connection, state, seen };
  }

  it('survives the server renegotiating keys while data is moving', async () => {
    const { connection, state, seen } = await connect(false);
    const channel = await connection.exec('echo');
    const block = randomBytes(256 * 1024);

    for (let round = 0; round < 5; round += 1) {
      const renegotiated = new Promise<void>((done) => state.peer!.rekey(() => done()));
      const received: Buffer[] = [];
      let size = 0;
      const echoed = new Promise<void>((done, reject) => {
        const onData = (chunk: Buffer) => {
          received.push(chunk);
          size += chunk.length;
          if (size < block.length) return;
          channel.off('data', onData);
          done();
        };
        channel.on('data', onData);
        channel.once('close', () => reject(new Error('the connection dropped')));
      });
      channel.write(block);
      await Promise.all([renegotiated, echoed]);
      expect(Buffer.concat(received).equals(block)).toBe(true);
    }

    // The user is asked about the host key once, not at every renegotiation.
    expect(seen.verified).toBe(1);
    expect(seen.closed).toEqual([]);
  });

  it('keeps the connection for a transfer when the device closes the shell', async () => {
    const { connection, state, seen } = await connect(true);
    let finish = () => {};
    const transfer = connection.whileTransferring(
      () => new Promise<void>((done) => (finish = done)),
    );

    state.shell!.end();
    await expect.poll(() => seen.notices.length).toBe(1);
    expect(seen.closed).toEqual([]);
    await connection.exec('still up');

    finish();
    await transfer;
    expect(seen.closed).toEqual(['The device closed the session.']);
  });

  it('says the connection was lost when it drops under a transfer', async () => {
    const { connection, state } = await connect(false);
    const channel = await connection.exec('echo');
    channel.resume();
    const transfer = connection.whileTransferring(async () => {
      await once(channel, 'close');
      throw new Error('No response from server');
    });
    state.peer!.end();
    await expect(transfer).rejects.toThrow(/connection to 127\.0\.0\.1 was lost/);
  });
});
