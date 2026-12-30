import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import type { SFTPWrapper } from 'ssh2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SftpSession } from '../src/main/ssh/sftp.js';

/** A scripted SFTP channel: the parallel calls fail or succeed as told; streams always work. */
function fakeSftp(fastError: (Error & { code?: number }) | null) {
  const calls: string[] = [];
  const written: Buffer[] = [];
  const sftp = {
    stat: (_path: string, cb: (e: null, a: { size: number }) => void) => cb(null, { size: 5 }),
    once: () => {},
    off: () => {},
    fastPut: (
      _f: string,
      _t: string,
      opts: { step: (n: number) => void },
      cb: (e?: Error | null) => void,
    ) => {
      calls.push('fastPut');
      if (!fastError) opts.step(5);
      cb(fastError);
    },
    fastGet: (_f: string, to: string, _o: unknown, cb: (e?: Error | null) => void) => {
      calls.push('fastGet');
      if (fastError) return cb(fastError);
      void writeFile(to, 'hello').then(() => cb(null));
    },
    createWriteStream: () => {
      calls.push('stream');
      return new Writable({
        write: (chunk, _e, next) => (written.push(chunk), next()),
      });
    },
    createReadStream: () => {
      calls.push('stream');
      const source = new PassThrough();
      source.end('hello');
      return source;
    },
  };
  return {
    session: new SftpSession(sftp as unknown as SFTPWrapper),
    calls,
    written,
  };
}

describe('parallel SFTP transfers', () => {
  let root = '';
  let file = '';
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'ns3h-fast-'));
    file = join(root, 'image.bin');
    await writeFile(file, 'hello');
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  it('uploads with fastPut when the server copes', async () => {
    const { session, calls } = fakeSftp(null);
    await session.upload(file, '/flash', () => {});
    expect(calls).toEqual(['fastPut']);
  });

  it('falls back to a stream when the server chokes on parallel writes', async () => {
    const { session, calls, written } = fakeSftp(Object.assign(new Error('Failure'), { code: 4 }));
    await session.upload(file, '/flash', () => {});
    expect(calls).toEqual(['fastPut', 'stream']);
    expect(Buffer.concat(written).toString()).toBe('hello');
  });

  it('does not retry a failure that would only repeat', async () => {
    const { session, calls } = fakeSftp(Object.assign(new Error('Permission denied'), { code: 3 }));
    await expect(session.upload(file, '/flash', () => {})).rejects.toThrow(/Permission/);
    expect(calls).toEqual(['fastPut']);
  });

  it('downloads with fastGet, and streams after a failure', async () => {
    const ok = fakeSftp(null);
    const target = await ok.session.download('/flash/a.txt', root, () => {});
    expect(ok.calls).toEqual(['fastGet']);
    expect(await readFile(target, 'utf8')).toBe('hello');

    const bad = fakeSftp(Object.assign(new Error('Failure'), { code: 4 }));
    const again = await bad.session.download('/flash/b.txt', root, () => {});
    expect(bad.calls).toEqual(['fastGet', 'stream']);
    expect(await readFile(again, 'utf8')).toBe('hello');
  });
});

describe('a connection that drops mid-transfer', () => {
  it('fails a listing, whether it was waiting or came after', async () => {
    const sftp = Object.assign(new EventEmitter(), { readdir: () => {} });
    const session = new SftpSession(sftp as unknown as SFTPWrapper);
    const waiting = session.list('/');
    sftp.emit('close');
    await expect(waiting).rejects.toThrow(/closed/);
    await expect(session.list('/')).rejects.toThrow(/closed/);
  });

  it('fails the transfer instead of leaving it waiting', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ns3h-drop-'));
    const sftp = Object.assign(new EventEmitter(), {
      stat: (_p: string, cb: (e: null, a: unknown) => void) =>
        cb(null, { mode: 0o100644, size: 5 }),
      // As ssh2 behaves once the connection is gone: the callback never comes.
      fastGet: () => setImmediate(() => sftp.emit('close')),
    });
    const session = new SftpSession(sftp as unknown as SFTPWrapper);
    await expect(session.download('/a.txt', root, () => {})).rejects.toThrow(/closed/);
    await rm(root, { recursive: true, force: true });
  });
});
