import { describe, expect, it } from 'vitest';
import { SearchEngine } from './search-engine.js';
import { searchQuerySchema } from './types.js';
import { SemanticSearch, chunkText, reciprocalRankFusion } from './semantic-search.js';
import { documentChunks, extractDocument } from './file-ingestion.js';

describe('enhanced index helpers', () => {
  it('uses overlap and keeps the final words', () => {
    expect(chunkText('a b c d e f g', 4, 1)).toEqual(['a b c d', 'd e f g']);
    expect(chunkText('')).toEqual([]);
    expect(() => chunkText('a', 4, 4)).toThrow();
  });
  it('promotes an item found by both search methods', () => {
    expect(reciprocalRankFusion([['a', 'b'], ['c', 'b']])[0]?.[0]).toBe('b');
  });
  it('does not double-count duplicate results within one ranking', () => {
    expect(reciprocalRankFusion([['a', 'a']])[0]?.[1]).toBe(1 / 61);
  });
  it('extracts and deterministically chunks plain text', async () => {
    const bytes = Buffer.from('Fix a plumbing leak.');
    const text = await extractDocument('repair.txt', bytes);
    const a = documentChunks('repair.txt', bytes, text);
    expect(a).toEqual(documentChunks('repair.txt', bytes, text));
    expect(a[0]?.body).toBe('Fix a plumbing leak.');
  });
  it('retrieves a meaning match and removes deleted vector rows', async () => {
    const engine = new SearchEngine();
    engine.upsert({ id: 'pipe', title: 'Plumbing', body: 'Leaking valve repair', tags: [] });
    engine.upsert({ id: 'cake', title: 'Baking', body: 'Chocolate frosting', tags: [] });
    const rows = new Map<string, { key: string; docId: string; text: string; embedding: number[] }>();
    const semantic = new SemanticSearch(
      engine,
      async () => async (text) => [Number(/plumbing|pipe|valve/i.test(text))],
      async () => ({
        create: () => ({}),
        insert: (_db, row) => { rows.set(row.key, row); return row.key; },
        remove: (_db, id) => rows.delete(id),
        search: (_db, options) => ({
          hits: [...rows.values()]
            .filter((row) => row.embedding[0] === (options.vector as { value: number[] }).value[0])
            .map((document) => ({ document, score: 1 })),
        }),
      }),
    );
    const query = searchQuerySchema.parse({ q: 'broken pipe', limit: 5 });
    expect((await semantic.search(query, 'hybrid')).hits[0]?.id).toBe('pipe');
    engine.remove('pipe');
    expect((await semantic.search(query, 'semantic')).hits).toEqual([]);
  });

  it('rejects unsupported files', async () => {
    await expect(extractDocument('payload.exe', Buffer.from('x'))).rejects.toThrow();
  });
});
