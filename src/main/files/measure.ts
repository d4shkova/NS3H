import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { SizeReport } from '@shared/transfer.js';

interface Listed {
  name: string;
  path: string;
  directory: boolean;
  symlink: boolean;
  size: number;
}

type ListFolder = (path: string) => Promise<Listed[]>;

/** Folders read at once. Over SCP each is a channel, and servers cap those (OpenSSH at 10). */
const PARALLEL = 4;

/**
 * Adds up everything under a folder, one listing at a time.
 *
 * No protocol here can be asked for the size of a folder, so this walks it. Links are not
 * followed, as in a folder transfer: one can lead out of the folder, or loop. A subfolder
 * that cannot be read is counted rather than ending the walk, so the total can be shown as
 * the partial answer it is.
 */
export async function measureFolder(
  root: string,
  list: ListFolder,
  signal?: AbortSignal,
): Promise<SizeReport> {
  const report: SizeReport = { bytes: 0, files: 0, folders: 0, unreadable: 0 };
  let waiting: string[] = [];

  const add = (entries: Listed[]) => {
    for (const entry of entries) {
      if (entry.name === '.' || entry.name === '..' || entry.symlink) continue;
      if (entry.directory) {
        report.folders += 1;
        waiting.push(entry.path);
      } else {
        report.files += 1;
        report.bytes += entry.size;
      }
    }
  };

  // The folder itself has to be readable; there is no answer without it.
  add(await list(root));

  while (waiting.length > 0) {
    signal?.throwIfAborted();
    const batch = waiting.slice(0, PARALLEL);
    waiting = waiting.slice(PARALLEL);
    const results = await Promise.allSettled(batch.map((path) => list(path)));
    for (const result of results) {
      if (result.status === 'fulfilled') add(result.value);
      else report.unreadable += 1;
    }
  }
  signal?.throwIfAborted();

  // A connection lost part way looks just like folders that refuse to be read. If the root
  // no longer lists either, that is what happened, and the total means nothing.
  if (report.unreadable > 0) await list(root);
  return report;
}

/** The size of one remote entry, asked for afresh: a file may have grown since the listing. */
export async function measureRemote(
  path: string,
  directory: boolean,
  list: ListFolder,
  signal?: AbortSignal,
): Promise<SizeReport> {
  if (directory) return measureFolder(path, list, signal);
  const parent = path.slice(0, path.lastIndexOf('/')) || '/';
  const entry = (await list(parent)).find((item) => item.path === path);
  if (!entry) throw new Error(`${path} is not there any more — refresh the listing.`);
  return { bytes: entry.size, files: 1, folders: 0, unreadable: 0 };
}

export async function measureLocal(path: string, signal?: AbortSignal): Promise<SizeReport> {
  const info = await stat(path);
  if (!info.isDirectory()) return { bytes: info.size, files: 1, folders: 0, unreadable: 0 };

  return measureFolder(
    path,
    async (folder) => {
      const entries = await readdir(folder, { withFileTypes: true });
      return Promise.all(
        entries.map(async (entry) => {
          const full = join(folder, entry.name);
          // A file deleted since the listing counts as nothing.
          const size = entry.isFile() ? await stat(full).then((s) => s.size, () => 0) : 0;
          return {
            name: entry.name,
            path: full,
            directory: entry.isDirectory(),
            symlink: entry.isSymbolicLink(),
            size,
          };
        }),
      );
    },
    signal,
  );
}
