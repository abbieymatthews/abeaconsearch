import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PersistentEngine } from './store.js';
import { searchQuerySchema } from './types.js';

const supportsSqlite = Number(process.versions.node.split('.')[0]) >= 22;

describe.skipIf(!supportsSqlite)('SQLite index persistence', () => {
  it('migrates JSON, persists changes and does not resurrect cleared documents', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'beacon-sqlite-'));
    const indexFile = path.join(directory, 'index.json');
    const original = JSON.stringify([{ id: 'first', title: 'Plumbing', body: 'Water leak', tags: [] }]);
    await writeFile(indexFile, original);
    vi.stubEnv('BEACON_SQLITE_PATH', path.join(directory, 'index.sqlite'));
    try {
      let engine = new PersistentEngine({ indexFile });
      await engine.load();
      expect(engine.get('first')?.body).toBe('Water leak');
      engine.upsert({ id: 'second', title: 'Pipe repair', body: 'Water valve', tags: [] });
      expect(engine.sqliteKeywordIds('valve')).toEqual(['second']);
      expect(engine.searchFts(searchQuerySchema.parse({ q: 'valve' }))?.hits[0]?.id).toBe('second');
      const vector = Array.from({ length: 384 }, () => 0.5);
      engine.saveEmbedding('second', 'test-model', vector);
      expect(engine.cachedEmbedding('second', 'test-model')).toEqual(vector);
      engine.remove('first');
      await engine.close();
      expect(await readFile(indexFile, 'utf8')).toBe(original);
      engine = new PersistentEngine({ indexFile });
      await engine.load();
      expect(engine.get('first')).toBeUndefined();
      expect(engine.get('second')?.body).toBe('Water valve');
      expect(engine.cachedEmbedding('second', 'test-model')).toEqual(vector);
      engine.upsert({ id: 'second', title: 'Updated', body: 'New text', tags: [] });
      expect(engine.cachedEmbedding('second', 'test-model')).toBeUndefined();
      engine.clear();
      await engine.close();
      engine = new PersistentEngine({ indexFile });
      await engine.load();
      expect(engine.size).toBe(0);
      await engine.close();
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
