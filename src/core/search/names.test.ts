import { describe, expect, it } from 'vitest';
import { classifyEntityMatch } from '../answer/evidence.js';
import { detectIntent, queryVariants } from './intent.js';
import { hasName } from './names.js';

describe('name retrieval', () => {
  it('routes spaced and compact initials and preserves the original spelling', () => {
    expect(detectIntent('J. R. R. Tolkien')).toBe('person');
    expect(detectIntent('J.R.R. Tolkien')).toBe('person');
    expect(queryVariants('J.R.R. Tolkien', 'person')).toContain('J R R Tolkien');
    expect(hasName('J.R.R. Tolkien', 'J. R. R. Tolkien')).toBe(true);
  });
  it('matches apostrophe variants and Unicode composition', () => {
    expect(detectIntent('Siobhán O’Connor')).toBe('person');
    expect(hasName('Siobhán O’Connor', "Siobha\u0301n O'Connor")).toBe(true);
  });
  it('rejects partial surnames and matches across field boundaries', () => {
    expect(classifyEntityMatch('Ada Love', 'Ada Lovelace', '').type).not.toBe('exact');
    expect(classifyEntityMatch('Ada Lovelace', 'Ada', 'Lovelace').type).not.toBe('exact');
    expect(classifyEntityMatch('Ada Lovelace', 'Ada Lovelace', '').type).toBe('exact');
  });
});
