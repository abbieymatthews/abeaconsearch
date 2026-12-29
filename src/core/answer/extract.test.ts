import { describe, expect, it } from 'vitest';
import { focusSourceText, passageSupportsClaim, selectGroundedClaims, splitSentences, weaveExtractive } from './extract.js';
import type { RetrievedSource } from './retrieval.js';

function source(
  partial: Partial<RetrievedSource> & Pick<RetrievedSource, 'id' | 'text'>,
): RetrievedSource {
  return {
    title: 'T',
    origin: 'web',
    trust: 'established',
    trustReason: '',
    live: true,
    retrievedAt: new Date().toISOString(),
    relevanceScore: 1,
    contentQualityScore: 1,
    sourceQualityScore: 0.8,
    entityMatchType: 'n/a',
    identityMatchScore: 1,
    isBoilerplate: false,
    usableForAnswer: true,
    reason: 'usable evidence',
    ...partial,
  };
}

describe('splitSentences', () => {
  it('splits on sentence boundaries but keeps abbreviations and initials together', () => {
    expect(splitSentences('The cat sat. The dog ran.')).toEqual(['The cat sat.', 'The dog ran.']);
    expect(splitSentences('Dr. Smith arrived. He was late.')).toEqual([
      'Dr. Smith arrived.',
      'He was late.',
    ]);
  });
});

describe('selectGroundedClaims', () => {
  it('rejects promotional and navigation text even when query terms match', () => {
    const claims = selectGroundedClaims('HTTP 429 and 503', [
      source({
        id: 1,
        text: 'HTTP 429 and 503: Log in Sign Up. HTTP 429 means too many requests.',
      }),
    ]);
    expect(claims.map((claim) => claim.text)).toEqual(['HTTP 429 means too many requests.']);
  });

  it('picks the sentences that best match the query and ties them to their source', () => {
    const sources = [
      source({
        id: 1,
        text: 'Penguins are flightless birds. They live mainly in the Southern Hemisphere. Bananas are yellow.',
      }),
      source({ id: 2, text: 'Completely unrelated text about tax law and invoices.' }),
    ];
    const claims = selectGroundedClaims('where do penguins live', sources);
    expect(claims.length).toBeGreaterThan(0);
    expect(claims.every((c) => c.sourceId === 1)).toBe(true);
    expect(claims.some((c) => c.text.toLowerCase().includes('hemisphere'))).toBe(true);
  });
});

describe('weaveExtractive', () => {
  it('joins claims with bracketed citation markers', () => {
    const woven = weaveExtractive([
      { text: 'Water boils at 100C', sourceId: 2, score: 1 },
      { text: 'Ice melts at 0C.', sourceId: 3, score: 1 },
    ]);
    expect(woven).toBe('Water boils at 100C [2]. Ice melts at 0C [3].');
  });

  it('returns an empty string when there are no claims', () => {
    expect(weaveExtractive([])).toBe('');
  });
});

describe('passageSupportsClaim', () => {
  it('rejects changed numbers and negated evidence', () => {
    expect(passageSupportsClaim('HTTP 503 means service unavailable.', 'HTTP 429 means service unavailable.')).toBe(false);
    expect(passageSupportsClaim('The server supports HTTP 503 responses.', 'The server does not support HTTP 503 responses.')).toBe(false);
    expect(passageSupportsClaim('HTTP 503 means service unavailable.', 'HTTP 503 means service unavailable.')).toBe(true);
  });

  it('does not combine unrelated passages to validate one claim', () => {
    expect(passageSupportsClaim('The server returns HTTP 503 during maintenance.', 'The server returns HTTP 200. Maintenance happens on Fridays. HTTP 503 is discussed elsewhere.')).toBe(false);
  });
});

it('retrieves relevant passages beyond the initial source window', () => {
  const text = 'This paragraph is unrelated introductory material. '.repeat(200) +
    'HTTP 429 means too many requests. HTTP 503 means service unavailable.';
  const result = focusSourceText('Compare HTTP 429 and 503', text, 160);
  expect(result).toContain('HTTP 429 means too many requests.');
  expect(result).toContain('HTTP 503 means service unavailable.');
  expect(result.length).toBeLessThanOrEqual(160);
});
it('accepts adjacent pronoun references without merging unrelated facts', () => {
  expect(passageSupportsClaim('Penguins live in the Southern Hemisphere.', 'Penguins are flightless birds. They live almost exclusively in the Southern Hemisphere, especially around Antarctica.')).toBe(true);
  expect(passageSupportsClaim('Penguins live in the Southern Hemisphere.', 'Penguins are flightless birds. Seals live in the Southern Hemisphere.')).toBe(false);
});
