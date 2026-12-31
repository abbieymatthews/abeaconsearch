import { beforeEach, describe, expect, it } from 'vitest';
import { fanOutWebSearch, type WebBackend } from './fanout.js';
import { compactQuery, queryVariants } from './intent.js';
import { scoreMatch, webHitIsRelevant } from './relevance.js';
import { rerankHits } from './rerank.js';
import { resetProviderRuntime } from './provider-runtime.js';

function backend(id: string, search: NonNullable<WebBackend['provider']>['search']): WebBackend {
  return { id, label: id, missingEnv: [], provider: { name: id, configured: true, search } };
}

describe('retrieval regression', () => {
  beforeEach(() => resetProviderRuntime());

  it('rewrites verbose queries and retains relevant results despite omitted modifiers', async () => {
    const query = 'Tasmania convict conduct records digitised original registers Libraries Tasmania';
    const short = compactQuery(query);
    expect(short).toBeTruthy();
    expect(queryVariants(query, 'general')).toContain(short);
    const result = await fanOutWebSearch({
      query, intent: 'general', limit: 5, filter: 'strict',
      backends: [backend('archive-example', async (q) => q === short ? [
        { title: 'Tasmanian convict records', snippet: 'Convict conduct registers from Tasmania', url: 'https://example.org/records' },
        { title: 'Tasmanian tourism', snippet: 'Find travel information and hotels', url: 'https://example.org/travel' },
      ] : [])],
    });
    expect(result.results.map((hit) => hit.url)).toEqual(['https://example.org/records']);
  });

  it('keeps exact identifiers, explicit phrases and short names strict', () => {
    const query = 'find original 1983 Dick Smith electronics catalogue scan archive';
    expect(webHitIsRelevant(query, query, '1982 Dick Smith electronics catalogue', 'Original scan archive')).toBe(false);
    expect(webHitIsRelevant('Jane Smith', 'Jane Smith', 'John Smith', '')).toBe(false);
    expect(webHitIsRelevant('find "exact phrase" records', 'exact phrase records', 'Phrase exact records', '')).toBe(false);
    expect(webHitIsRelevant('pinout for a DEC LK201 keyboard', 'pinout for a DEC LK201 keyboard', 'LK201 Interface', 'Keyboard connector pinout', 'https://example.org/DEC/lk201.html')).toBe(true);
  });

  it('does not let an uncooperative provider consume the entire response', async () => {
    const started = performance.now();
    const result = await fanOutWebSearch({
      query: 'NASA', intent: 'general', limit: 1, filter: 'strict', budgetMs: 30,
      backends: [
        backend('stalled', () => new Promise(() => {})),
        backend('healthy', async () => [{ title: 'NASA', url: 'https://www.nasa.gov/' }]),
      ],
    });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(result.results).toHaveLength(1);
    expect(result.attempts.find((item) => item.id === 'stalled')?.status).toBe('skipped');
  });

  it('ranks a matching homepage above incidental mentions', () => {
    const query = 'NASA';
    const items = [
      { title: 'NASA task load index', url: 'https://doi.org/10.1/test' },
      { title: 'NASA', url: 'https://www.nasa.gov/' },
    ].map((item) => ({
      plainTitle: item.title, domain: new URL(item.url).hostname,
      hit: { ...item, id: item.url, snippet: 'NASA', provider: 'Search', origin: 'web' as const, score: scoreMatch(query, item.title, 'NASA'), tags: [] },
    }));
    expect(rerankHits(items, query, { mode: 'normal' })[0]?.hit.url).toBe('https://www.nasa.gov/');
  });
});
