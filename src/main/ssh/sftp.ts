import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { SFTPWrapper } from 'ssh2';
import type { RemoteEntry, TransferProgress } from '@shared/transfer.js';

/** Parallel SFTP transfer tuning; see `SftpSession.fast`. */
const FAST_CONCURRENCY = 64;
const FAST_CHUNK = 32 * 1024;

/** POSIX file mode bits, since the remote side is not the local platform. */
function isDirectory(mode: number): boolean {
  return (mode & 0o170000) === 0o040000;
}

function isSymlink(mode: number): boolean {
  return (mode & 0o170000) === 0o120000;
}

export function permissionString(mode: number): string {
  const bits = ['r', 'w', 'x'];
  let text = isDirectory(mode) ? 'd' : isSymlink(mode) ? 'l' : '-';
  for (let group = 2; group >= 0; group -= 1) {
    for (let bit = 2; bit >= 0; bit -= 1) {
      text += mode & (1 << (group * 3 + bit)) ? bits[2 - bit] : '-';
    }
  }
  return text;
}

/**
 * The path a file called `name` would have, alongside `path`.
 *
 * Renaming asks for a name, not a path — moving a file elsewhere is a different job with
 * a different set of ways to go wrong — so the new name is placed in the directory the
 * file is already in.
 */
export function siblingPath(path: string, name: string): string {
  const parent = path.replace(/\/+$/, '').replace(/\/[^/]*$/, '');
  return `${parent}/${name}`;
}

/** A remote path is joined POSIX-style regardless of what the client runs on. */
export function joinRemote(base: string, segment: string): string {
  if (segment === '..') {
    const trimmed = base.replace(/\/+$/, '');
    const parent = trimmed.slice(0, trimmed.lastIndexOf('/'));
    return parent || '/';
  }
  return `${base.replace(/\/+$/, '')}/${segment}`;
}

interface TreeEntry {
  remote: string;
  local: string;
  directory: boolean;
  size: number;
}

/** Every entry under a local folder, parents before children, paired with its remote path. */
async function walkLocal(root: string, remoteRoot: string): Promise<TreeEntry[]> {
  const out: TreeEntry[] = [];
  const visit = async (local: string, remote: string) => {
    for (const entry of await readdir(local, { withFileTypes: true })) {
      // Links are skipped: following one can leave the folder, or loop.
      if (entry.isSymbolicLink()) continue;
      const localPath = join(local, entry.name);
      const remotePath = joinRemote(remote, entry.name);
      if (entry.isDirectory()) {
        out.push({ local: localPath, remote: remotePath, directory: true, size: 0 });
        await visit(localPath, remotePath);
      } else if (entry.isFile()) {
        const { size } = await stat(localPath);
        out.push({ local: localPath, remote: remotePath, directory: false, size });
      }
    }
  };
  await visit(root, remoteRoot);
  return out;
}

export class SftpSession {
  private lost = false;
  /** Fails each request still waiting for an answer; see `untilLost`. */
  private readonly waiting = new Set<() => void>();

  constructor(private readonly sftp: SFTPWrapper) {
    const onLost = () => {
      this.lost = true;
      for (const fail of [...this.waiting]) fail();
    };
    sftp.once('close', onLost);
    sftp.once('end', onLost);
  }

  /**
   * A request that fails when the connection goes. ssh2 does not see to that itself: a
   * request made once the channel is down is never answered, and neither is a transfer
   * that tries to close its remote file over the lost connection — both hang for good.
   */
  private untilLost<T>(
    start: (resolve: (value: T) => void, reject: (error: Error) => void) => void,
  ): Promise<T> {
    const gone = () => new Error('The SFTP channel closed before the device answered.');
    if (this.lost) return Promise.reject(gone());
    return new Promise<T>((resolve, reject) => {
      const fail = () => reject(gone());
      this.waiting.add(fail);
      const settled = () => this.waiting.delete(fail);
      start(
        (value) => {
          settled();
          resolve(value);
        },
        (error) => {
          settled();
          reject(error);
        },
      );
    });
  }

  /** The device's idea of home, which is where a transfer pane should start. */
  realpath(path: string): Promise<string> {
    return this.untilLost((resolvePath, reject) => {
      this.sftp.realpath(path, (error, resolved) =>
        error ? reject(error) : resolvePath(resolved),
      );
    });
  }

  list(path: string): Promise<RemoteEntry[]> {
    return this.untilLost((resolveList, reject) => {
      this.sftp.readdir(path, (error, list) => {
        if (error) {
          reject(new Error(`Could not read ${path}: ${error.message}`));
          return;
        }
        const entries = list.map((item) => ({
          name: item.filename,
          path: joinRemote(path, item.filename),
          directory: isDirectory(item.attrs.mode),
          symlink: isSymlink(item.attrs.mode),
          size: item.attrs.size,
          modified: new Date(item.attrs.mtime * 1000).toISOString(),
          permissions: permissionString(item.attrs.mode),
        }));
        entries.sort((a, b) => {
          if (a.directory !== b.directory) return a.directory ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        resolveList(entries);
      });
    });
  }

  /** A file, or a whole folder — the folder is recreated under `localDirectory`. */
  async download(
    remotePath: string,
    localDirectory: string,
    onProgress: (progress: TransferProgress) => void,
  ): Promise<string> {
    const attrs = await this.stat(remotePath);
    const target = join(localDirectory, basename(remotePath));
    if (!isDirectory(attrs.mode)) {
      await this.downloadFile(remotePath, target, attrs.size, onProgress);
      return target;
    }

    const files = await this.walkRemote(remotePath, target);
    const total = files.reduce((sum, file) => sum + file.size, 0);
    let done = 0;
    await mkdir(target, { recursive: true });
    for (const file of files) {
      if (file.directory) {
        await mkdir(file.local, { recursive: true });
        continue;
      }
      await this.downloadFile(file.remote, file.local, file.size, ({ transferred }) =>
        onProgress({ transferred: done + transferred, total }),
      );
      done += file.size;
      onProgress({ transferred: done, total });
    }
    return target;
  }

  private async downloadFile(
    remotePath: string,
    target: string,
    size: number,
    onProgress: (progress: TransferProgress) => void,
  ): Promise<void> {
    // A size of 0 is what devices report for generated files (`/proc`, running
    // configs); the parallel path reads up to the stated size, so those are streamed.
    if (size > 0) {
      try {
        await this.fast('get', remotePath, target, size, onProgress);
        return;
      } catch (error) {
        await rm(target, { force: true }).catch(() => {});
        if (!this.worthStreaming(error)) throw error;
        // Fall through: retry the slow, sequential way.
      }
    }

    let transferred = 0;
    const source = this.sftp.createReadStream(remotePath);
    source.on('data', (chunk: Buffer) => {
      transferred += chunk.length;
      onProgress({ transferred, total: size });
    });

    try {
      await pipeline(source, createWriteStream(target));
    } catch (error) {
      // A half-written file is worse than none: it looks like a successful transfer to
      // anything that opens it later. The transfer error is what the user gets told.
      await rm(target, { force: true }).catch(() => {});
      throw error;
    }
  }

  /** A file, or a whole folder — the folder is recreated inside `remoteDirectory`. */
  async upload(
    localPath: string,
    remoteDirectory: string,
    onProgress: (progress: TransferProgress) => void,
  ): Promise<string> {
    const info = await stat(localPath);
    const target = joinRemote(remoteDirectory, basename(localPath));
    if (!info.isDirectory()) {
      await this.uploadFile(localPath, target, info.size, onProgress);
      return target;
    }

    const files = await walkLocal(localPath, target);
    const total = files.reduce((sum, file) => sum + file.size, 0);
    let done = 0;
    await this.ensureRemoteDirectory(target);
    for (const file of files) {
      if (file.directory) {
        await this.ensureRemoteDirectory(file.remote);
        continue;
      }
      await this.uploadFile(file.local, file.remote, file.size, ({ transferred }) =>
        onProgress({ transferred: done + transferred, total }),
      );
      done += file.size;
      onProgress({ transferred: done, total });
    }
    return target;
  }

  private async uploadFile(
    localPath: string,
    target: string,
    size: number,
    onProgress: (progress: TransferProgress) => void,
  ): Promise<void> {
    if (size > 0) {
      try {
        await this.fast('put', localPath, target, size, onProgress);
        return;
      } catch (error) {
        if (!this.worthStreaming(error)) throw error;
        // Fall through: retry the slow, sequential way, which overwrites what was sent.
      }
    }

    let transferred = 0;
    const source = createReadStream(localPath);
    source.on('data', (chunk: Buffer | string) => {
      transferred += chunk.length;
      onProgress({ transferred, total: size });
    });

    await pipeline(source, this.sftp.createWriteStream(target));
  }

  /** Creates a folder unless it is already there; a file in its place is an error. */
  private async ensureRemoteDirectory(path: string): Promise<void> {
    const existing = await this.stat(path).catch(() => null);
    if (existing) {
      if (!isDirectory(existing.mode)) throw new Error(`${path} exists and is not a folder.`);
      return;
    }
    await this.mkdir(path);
  }

  /** Every entry under a remote folder, parents before children, paired with its local path. */
  private async walkRemote(root: string, localRoot: string): Promise<TreeEntry[]> {
    const out: TreeEntry[] = [];
    const visit = async (remote: string, local: string) => {
      for (const entry of await this.list(remote)) {
        if (entry.name === '.' || entry.name === '..' || entry.symlink) continue;
        const localPath = join(local, entry.name);
        out.push({
          remote: entry.path,
          local: localPath,
          directory: entry.directory,
          size: entry.size,
        });
        if (entry.directory) await visit(entry.path, localPath);
      }
    };
    await visit(root, localRoot);
    return out;
  }

  private stat(path: string): Promise<{ mode: number; size: number }> {
    return this.untilLost((resolveStat, reject) => {
      this.sftp.stat(path, (error, attrs) =>
        error ? reject(new Error(`Could not read ${path}: ${error.message}`)) : resolveStat(attrs),
      );
    });
  }

  /**
   * The fast path: ssh2's `fastPut` / `fastGet` keep many read or write requests in
   * flight at once instead of waiting for each one to be acknowledged before sending the
   * next. On anything but a LAN that round trip is the whole cost — a stream moves one
   * 32 KB block per round trip, so 50 ms of latency caps it near 640 KB/s no matter how
   * fast the link is. 64 requests × 32 KB keeps 2 MB in flight, which is the SSH
   * channel's default window, so the window rather than latency becomes the limit.
   */
  private fast(
    direction: 'put' | 'get',
    from: string,
    to: string,
    total: number,
    onProgress: (progress: TransferProgress) => void,
  ): Promise<void> {
    const options = {
      concurrency: FAST_CONCURRENCY,
      chunkSize: FAST_CHUNK,
      step: (transferred: number) => onProgress({ transferred, total }),
    };
    return this.untilLost<void>((done, reject) => {
      const finish = (error?: Error | null) => (error ? reject(error) : done());
      if (direction === 'put') this.sftp.fastPut(from, to, options, finish);
      else this.sftp.fastGet(from, to, options, finish);
    });
  }

  /**
   * Whether a failed parallel transfer is worth repeating one block at a time.
   *
   * Some embedded SFTP servers cannot handle requests arriving out of order or many at
   * once, and fail mid-file. Errors that would fail the same way again — the file or
   * directory is missing, permission is denied, the disk is full, the connection is
   * gone — are passed straight through instead of costing a second attempt.
   */
  private worthStreaming(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    const code = (error as { code?: unknown } | null)?.code;
    if (
      /no such file|permission denied|not connected|no response from server|no space|quota|closed|ENOENT|EACCES|ENOSPC/i.test(
        message,
      )
    ) {
      return false;
    }
    // SFTP status codes: 2 no such file, 3 permission denied, 4 failure (the one an
    // overwhelmed server sends), 7 connection lost.
    if (code === 2 || code === 3 || code === 7) return false;
    return true;
  }

  /** Renames in place: the file keeps the directory it is in and takes a new name. */
  rename(path: string, name: string): Promise<void> {
    return new Promise((done, reject) => {
      this.sftp.rename(path, siblingPath(path, name), (error) =>
        error ? reject(new Error(`Could not rename ${path}: ${error.message}`)) : done(),
      );
    });
  }

  /**
   * Deletes a file, or an empty directory.
   *
   * A directory with anything in it is refused by the device, and that refusal is passed
   * on as it is: a recursive delete over SFTP is a walk of the tree issuing one unlink
   * per file, and doing that from a menu item on a mistaken click is not worth the
   * convenience.
   */
  remove(path: string, directory: boolean): Promise<void> {
    return new Promise((done, reject) => {
      const finish = (error: Error | null | undefined) =>
        error ? reject(new Error(`Could not delete ${path}: ${error.message}`)) : done();
      if (directory) this.sftp.rmdir(path, finish);
      else this.sftp.unlink(path, finish);
    });
  }

  chmod(path: string, mode: number): Promise<void> {
    return new Promise((done, reject) => {
      this.sftp.chmod(path, mode, (error) =>
        error
          ? reject(new Error(`Could not set the permissions on ${path}: ${error.message}`))
          : done(),
      );
    });
  }

  mkdir(path: string): Promise<void> {
    return new Promise((done, reject) => {
      this.sftp.mkdir(path, (error) =>
        error ? reject(new Error(`Could not create ${path}: ${error.message}`)) : done(),
      );
    });
  }

  end(): void {
    this.sftp.end();
  }
}

export interface LocalEntry {
  name: string;
  path: string;
  directory: boolean;
  size: number;
  modified: string;
}

/** The local half of the dual pane. Kept here so both sides read the same shape. */
export async function listLocal(path: string): Promise<{ path: string; entries: LocalEntry[] }> {
  const full = resolve(path || homedir());
  const names = await readdir(full);

  // Stat in parallel: one round trip per file in series makes a directory of a few
  // thousand entries take seconds on a network mount, and libuv queues the work anyway.
  const stats = await Promise.all(
    names.map(async (name): Promise<LocalEntry | null> => {
      const entryPath = join(full, name);
      try {
        const info = await stat(entryPath);
        return {
          name,
          path: entryPath,
          directory: info.isDirectory(),
          size: info.size,
          modified: info.mtime.toISOString(),
        };
      } catch {
        // Unreadable entries are skipped rather than failing the listing.
        return null;
      }
    }),
  );
  const entries = stats.filter((entry): entry is LocalEntry => entry !== null);

  entries.sort((a, b) => {
    if (a.directory !== b.directory) return a.directory ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const parent = dirname(full);
  if (parent !== full) {
    entries.unshift({
      name: '..',
      path: parent,
      directory: true,
      size: 0,
      modified: '',
    });
  }

  return { path: full, entries };
}
