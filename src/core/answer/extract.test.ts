import { describe, expect, it, vi } from 'vitest';
import { extractPublicDocument, focusSourceText, passageSupportsClaim, selectGroundedClaims, splitSentences, weaveExtractive } from './extract.js';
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

it('extracts PDF metadata and text through the configured Tika service without giving it a fetch URL', async () => {
  const fetchImpl = vi.fn(async () => new Response('%PDF-1.7', {
    headers: { 'content-type': 'application/pdf' },
  }));
  const tikaFetch = vi.fn<typeof fetch>(async () => new Response(JSON.stringify([
    { 'dc:title': 'A historical census', 'dcterms:issued': '1922-03-01', 'X-TIKA:content': '\nCounts for the 1921 census.\n' },
  ])));
  const result = await extractPublicDocument('https://archive.example/census.pdf', {
    userAgent: 'Beacon', timeoutMs: 500, fetchImpl, tikaFetch, tikaUrl: 'http://127.0.0.1:9998',
  });
  expect(tikaFetch).toHaveBeenCalledWith('http://127.0.0.1:9998/rmeta/text',
    expect.objectContaining({ method: 'PUT', body: expect.any(Uint8Array), redirect: 'error' }));
  expect(result).toMatchObject({ document: {
    title: 'A historical census', body: 'Counts for the 1921 census.', publishedAt: '1922-03-01T00:00:00.000Z',
  } });
});

  it('accepts Firecrawl passages only when present verbatim in the already fetched public original', async () => {
    const url = 'https://gazette.example/report';
    const verified = 'The gazette published a complete register of the historical survey.';
    const invented = 'The gazette credited a different author who was not in the original.';
    const fetchImpl: typeof fetch = async () => new Response(
      `<title>Historical survey</title><main>Overview</main><section>${verified}</section>`,
      { headers: { 'content-type': 'text/html' } },
    );
    const firecrawlFetch = vi.fn<typeof fetch>(async () => Response.json({
      success: true, data: { markdown: `${invented}\n\n${verified}`, metadata: { sourceURL: url } },
    }));
    const options = { userAgent: 'Beacon', timeoutMs: 500, fetchImpl, firecrawlFetch, firecrawlApiKey: 'fixture' };
    expect(await extractPublicDocument(url, options)).toMatchObject({ document: { body: 'Overview' } });
    expect(firecrawlFetch).not.toHaveBeenCalled();
    expect(await extractPublicDocument(url, { ...options, firecrawlAllowedHosts: ['gazette.example'] }))
      .toMatchObject({ document: { body: verified }, finalUrl: url });
    expect(firecrawlFetch).toHaveBeenCalledOnce();
    expect(await extractPublicDocument(`${url}?token=private`, { ...options, firecrawlAllowedHosts: ['gazette.example'] }))
      .toMatchObject({ document: { body: 'Overview' } });
    expect(firecrawlFetch).toHaveBeenCalledOnce();
  });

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
