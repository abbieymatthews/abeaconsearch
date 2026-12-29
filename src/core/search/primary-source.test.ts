import { describe, expect, it } from 'vitest';
import { queryVariants } from './intent.js';
import { isPrimarySource, primarySourceHosts } from './primary-source.js';
import { webHitIsRelevant } from './relevance.js';
import { classifySourceType } from './source-type.js';

describe('first-party source routing', () => {
  it('focuses official documentation searches on the relevant publisher', () => {
    const query = 'Python asyncio TaskGroup official documentation';
    expect(queryVariants(query, 'general')).toContain('Python asyncio TaskGroup site:docs.python.org');
    expect(webHitIsRelevant(query, query, 'Python asyncio TaskGroup', 'Task groups', 'https://docs.python.org/3/library/asyncio-task.html')).toBe(true);
    expect(webHitIsRelevant(query, query, 'Python asyncio TaskGroup', 'Task groups', 'https://docs.python.org.evil.example/')).toBe(false);
    expect(classifySourceType({ url: 'https://docs.python.org/3/' })).toBe('official');
  });

  it('targets standards without treating unrelated hosts as authoritative', () => {
    const query = 'What is the difference between HTTP 429 and 503 according to HTTP standards?';
    expect(primarySourceHosts(query)).toContain('rfc-editor.org');
    expect(isPrimarySource(query, 'https://www.rfc-editor.org/rfc/rfc9110')).toBe(true);
    expect(isPrimarySource(query, 'https://example.com/rfc-editor.org')).toBe(false);
    expect(primarySourceHosts('Python comedy sketch')).toEqual([]);
  });
});
