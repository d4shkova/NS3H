import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { measureLocal, measureRemote } from '../src/main/files/measure.js';
import { describeSize, formatBytes } from '../src/renderer/components/Transfer/fileActions.js';

const file = (path: string, size: number, symlink = false) => ({
  name: path.split('/').pop()!, path, directory: false, symlink, size,
});
const folder = (path: string) => ({ ...file(path, 4096), directory: true });

const TREE: Record<string, ReturnType<typeof file>[]> = {
  '/': [folder('/data')],
  '/data': [folder('/data/.'), folder('/data/..'), file('/data/a', 100), folder('/data/sub'), folder('/data/locked')],
  '/data/sub': [file('/data/sub/b', 20), file('/data/sub/link', 999, true)],
};
const list = async (path: string) => {
  if (!TREE[path]) throw new Error('Permission denied');
  return TREE[path];
};

describe('measuring the remote side', () => {
  it('adds up a folder, skipping links and counting what it could not read', async () => {
    expect(await measureRemote('/data', true, list)).toEqual({
      bytes: 120, files: 2, folders: 2, unreadable: 1,
    });
  });

  it('asks for a file afresh', async () => {
    expect((await measureRemote('/data/a', false, list)).bytes).toBe(100);
    await expect(measureRemote('/data/gone', false, list)).rejects.toThrow(/not there/);
  });

  it('fails rather than give a total when the connection goes part way', async () => {
    let calls = 0;
    const dropping = (path: string) => {
      calls += 1;
      return calls > 1 ? Promise.reject(new Error('Not connected')) : list(path);
    };
    await expect(measureRemote('/data', true, dropping)).rejects.toThrow('Not connected');
  });

  it('stops when cancelled', async () => {
    const stop = new AbortController();
    const listed: string[] = [];
    const counting = (path: string) => {
      listed.push(path);
      stop.abort();
      return list(path);
    };
    await expect(measureRemote('/data', true, counting, stop.signal)).rejects.toThrow();
    expect(listed).toEqual(['/data']);
  });
});

describe('measuring this computer', () => {
  let root = '';
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'ns3h-size-'));
    await mkdir(join(root, 'sub'));
    await writeFile(join(root, 'a'), 'x'.repeat(10));
    await writeFile(join(root, 'sub', 'b'), 'x'.repeat(5));
    // A link back to the top would never finish if it were followed.
    await symlink(root, join(root, 'sub', 'loop'), 'junction');
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  it('adds up a folder and reads a file', async () => {
    expect(await measureLocal(root)).toEqual({ bytes: 15, files: 2, folders: 1, unreadable: 0 });
    expect((await measureLocal(join(root, 'a'))).bytes).toBe(10);
  });
});

describe('wording a size', () => {
  it('scales the unit', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(90 * 1024 ** 3)).toBe('90.00 GB');
    expect(formatBytes(1.5 * 1024 ** 4)).toBe('1.50 TB');
  });

  it('says when the total is partial', () => {
    const text = describeSize({ bytes: 2048, files: 1, folders: 3, unreadable: 1 }, true);
    expect(text.total).toBe('At least 2.0 KB');
    expect(text.detail).toBe('2,048 bytes — 1 file, 3 subfolders');
    expect(text.warning).toMatch(/1 subfolder could not be read/);
  });
});
