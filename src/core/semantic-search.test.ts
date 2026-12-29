import { describe, expect, it } from 'vitest';
import { chunkText, reciprocalRankFusion } from './semantic-search.js';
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
  it('rejects unsupported files', async () => {
    await expect(extractDocument('payload.exe', Buffer.from('x'))).rejects.toThrow();
  });
});
