import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SearchEngine } from './search-engine.js';
import { PersistentEngine } from './store.js';
import type { SearchQuery } from './types.js';

function q(overrides: Partial<SearchQuery> = {}): SearchQuery {
  return {
    q: '',
    limit: 10,
    offset: 0,
    tags: [],
    fuzzy: true,
    prefix: true,
    sort: 'relevance',
    allowPartialMatch: true,
    ...overrides,
  };
}

function seed(engine: SearchEngine): void {
  engine.upsert({
    id: 'a',
    title: 'Getting started with Beacon',
    body: 'Beacon Search is a self-hostable full-text search engine.',
    tags: ['docs', 'intro'],
    source: 'handbook',
  });
  engine.upsert({
    id: 'b',
    title: 'Crawling websites',
    body: 'The crawler follows same-origin links and respects robots rules.',
    tags: ['docs', 'crawler'],
    source: 'handbook',
  });
  engine.upsert({
    id: 'c',
    title: 'Release notes',
    body: 'Performance improvements for the search index.',
    tags: ['changelog'],
    source: 'blog',
  });
}

it('fuses semantic and lexical results, reranks, and invalidates deleted vectors', async () => {
  const engine = new SearchEngine();
  engine.upsert({ id: 'lexical', title: 'Car maintenance', tags: [], body: '' });
  engine.upsert({ id: 'semantic', title: 'Automotive servicing', tags: [], body: '' });
  engine.upsert({ id: 'other', title: 'Bird species', tags: [], body: '' });
  engine.enableSemanticSearch({
    embed: async (texts) => texts.map((text) => /Car|Automotive|car/.test(text) ? [1, 0] : [0, 1]),
    rerank: async (_query, docs) => docs.map((text) => text.startsWith('Automotive') ? 1 : 0),
  });
  const query = q({ q: 'car maintenance' });
  expect((await engine.searchHybrid(query)).hits.map((hit) => hit.id)).toEqual(['semantic', 'lexical']);
  engine.remove('semantic');
  expect((await engine.searchHybrid(query)).hits.map((hit) => hit.id)).toEqual(['lexical']);
});

  it('restores persisted vectors without re-embedding documents and never restores deleted hits', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'beacon-vectors-'));
    try {
      const persistent = () => new PersistentEngine({ indexFile: path.join(dir, 'index.json') });
      const vectorFile = { file: path.join(dir, 'semantic.json'), modelKey: 'fixture' };
      const calls: string[][] = [];
      const models = { embed: async (texts: string[]) => {
        calls.push(texts);
        return texts.map(() => [1, 0]);
      } };
      const query = q({ q: 'car maintenance' });
      const first = persistent();
      await first.enableSemanticSearch(models, vectorFile);
      first.upsert({ id: 'semantic', title: 'Automotive servicing', tags: [], body: '' });
      expect((await first.searchHybrid(query)).hits.map((hit) => hit.id)).toEqual(['semantic']);
      await first.close();
      calls.length = 0;
      const second = persistent();
      await second.load();
      await second.enableSemanticSearch(models, vectorFile);
      expect((await second.searchHybrid(query)).hits.map((hit) => hit.id)).toEqual(['semantic']);
      expect(calls).toEqual([['car maintenance']]);
      second.remove('semantic');
      await second.close();
      const third = persistent();
      await third.load();
      await third.enableSemanticSearch(models, vectorFile);
      expect((await third.searchHybrid(query)).hits).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

describe('SearchEngine', () => {
  it('indexes and retrieves documents', () => {
    const engine = new SearchEngine();
    const doc = engine.upsert({ title: 'Hello World', body: 'x', tags: [] });
    expect(doc.id).toBe('hello-world');
    expect(engine.get('hello-world')?.title).toBe('Hello World');
    expect(engine.size).toBe(1);
  });

  it('preserves createdAt across updates and bumps updatedAt', async () => {
    const engine = new SearchEngine();
    const first = engine.upsert({ id: 'x', title: 'One', body: '', tags: [] });
    await new Promise((r) => setTimeout(r, 5));
    const second = engine.upsert({ id: 'x', title: 'Two', body: '', tags: [] });
    expect(second.createdAt).toBe(first.createdAt);
    expect(second.updatedAt >= first.updatedAt).toBe(true);
    expect(engine.size).toBe(1);
  });

  it('finds documents by term with title boosting', () => {
    const engine = new SearchEngine();
    seed(engine);
    const res = engine.search(q({ q: 'crawler' }));
    expect(res.hits[0]?.id).toBe('b');
    expect(res.total).toBe(1);
  });

  it('enforces quoted phrases instead of only matching the component terms', () => {
    const engine = new SearchEngine();
    engine.upsert({
      id: 'exact',
      title: 'Security',
      body: 'The browser blocks cross-site requests across same-origin links.',
      tags: [],
    });
    engine.upsert({
      id: 'scattered',
      title: 'Origin references',
      body: 'The same crawler follows origin-relative links.',
      tags: [],
    });
    const result = engine.search(q({ q: '"same origin"' }));
    expect(result.hits.map((hit) => hit.id)).toEqual(['exact']);
  });

  it('supports prefix search', () => {
    const engine = new SearchEngine();
    seed(engine);
    const res = engine.search(q({ q: 'perform', prefix: true }));
    expect(res.hits.map((h) => h.id)).toContain('c');
  });

  it('falls back to OR when an AND query with multiple terms matches nothing', () => {
    const engine = new SearchEngine();
    seed(engine);
    // "xenomorph" matches no document, so a strict AND would return nothing —
    // the partial match on "crawler" should still surface.
    const res = engine.search(q({ q: 'crawler xenomorph' }));
    expect(res.hits.map((h) => h.id)).toContain('b');
  });

  it('does not fall back to OR for a single-term query (nothing to partially match)', () => {
    const engine = new SearchEngine();
    seed(engine);
    const res = engine.search(q({ q: 'xenomorph' }));
    expect(res.total).toBe(0);
  });

  it('filters by tag', () => {
    const engine = new SearchEngine();
    seed(engine);
    const res = engine.search(q({ q: '', tags: ['docs'] }));
    expect(res.total).toBe(2);
    expect(res.hits.every((h) => h.tags.includes('docs'))).toBe(true);
  });

  it('returns facets over the filtered result set', () => {
    const engine = new SearchEngine();
    seed(engine);
    const res = engine.search(q());
    expect(res.facets.tags.docs).toBe(2);
    expect(res.facets.sources.handbook).toBe(2);
  });

  it('paginates', () => {
    const engine = new SearchEngine();
    seed(engine);
    const page1 = engine.search(q({ limit: 2, offset: 0 }));
    const page2 = engine.search(q({ limit: 2, offset: 2 }));
    expect(page1.hits).toHaveLength(2);
    expect(page2.hits).toHaveLength(1);
    expect(page1.total).toBe(3);
  });

  it('highlights matched terms in title and snippet', () => {
    const engine = new SearchEngine();
    seed(engine);
    const res = engine.search(q({ q: 'beacon' }));
    expect(res.hits[0]?.title).toContain('<mark>');
    expect(res.hits[0]?.snippet).toContain('<mark>');
  });

  it('removes documents', () => {
    const engine = new SearchEngine();
    seed(engine);
    expect(engine.remove('a')).toBe(true);
    expect(engine.remove('a')).toBe(false);
    expect(engine.search(q({ q: 'beacon' })).total).toBe(0);
  });

  it('round-trips through a snapshot', () => {
    const engine = new SearchEngine();
    seed(engine);
    const snapshot = engine.toSnapshot();
    const restored = new SearchEngine();
    restored.replaceAll(snapshot.documents);
    expect(restored.size).toBe(3);
    expect(restored.search(q({ q: 'crawler' })).hits[0]?.id).toBe('b');
  });

  it('computes stats', () => {
    const engine = new SearchEngine();
    seed(engine);
    const stats = engine.stats('/tmp/index.json');
    expect(stats.documents).toBe(3);
    expect(stats.topTags[0]).toEqual({ tag: 'docs', count: 2 });
  });

  it('sorts by title and by newest/oldest updatedAt', () => {
    const engine = new SearchEngine();
    seed(engine);
    const byTitle = engine.search(q({ sort: 'title' }));
    expect(byTitle.hits.map((h) => h.id)).toEqual(['b', 'a', 'c']);

    const newest = engine.search(q({ sort: 'newest' }));
    const oldest = engine.search(q({ sort: 'oldest' }));
    expect(newest.hits.map((h) => h.id)).toEqual([...oldest.hits.map((h) => h.id)].reverse());
  });

  it('offers a "did you mean" suggestion for a near-miss query', () => {
    const engine = new SearchEngine();
    seed(engine);
    const res = engine.search(q({ q: 'crawlr', fuzzy: false }));
    expect(res.total).toBe(0);
    expect(res.suggestion).toBe('crawler');
  });

  it('does not suggest anything for a query that already matches', () => {
    const engine = new SearchEngine();
    seed(engine);
    const res = engine.search(q({ q: 'crawler' }));
    expect(res.suggestion).toBeUndefined();
  });

  it('suggests completions for a partial term', () => {
    const engine = new SearchEngine();
    seed(engine);
    const suggestions = engine.suggest('craw');
    expect(suggestions).toContain('crawler');
  });

  it('falls back to a did-you-mean suggestion for a complete misspelling', () => {
    const engine = new SearchEngine();
    seed(engine);
    expect(engine.suggest('crawlr')).toContain('crawler');
  });

  it('returns no suggestions for an empty query', () => {
    const engine = new SearchEngine();
    seed(engine);
    expect(engine.suggest('')).toEqual([]);
  });
});
