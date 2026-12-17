import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { JsonStore } from '../src/main/store/jsonStore.js';

interface Counter {
  version: 1;
  count: number;
}

describe('overlapping store updates', () => {
  let root = '';
  afterAll(() => rm(root, { recursive: true, force: true }));

  it('applies every one of them rather than losing some', async () => {
    root = await mkdtemp(join(tmpdir(), 'ns3h-store-'));
    const file = join(root, 'counter.json');
    const store = new JsonStore<Counter>({
      file,
      fallback: { version: 1, count: 0 },
      normalise: (raw) => raw as Counter,
    });

    await Promise.all(
      Array.from({ length: 25 }, () =>
        store.update((current) => ({ ...current, count: current.count + 1 })),
      ),
    );

    expect((await store.read()).count).toBe(25);
    expect(JSON.parse(await readFile(file, 'utf8')).count).toBe(25);
  });
});
