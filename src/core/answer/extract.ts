import * as cheerio from 'cheerio';
import { STOPWORDS } from '../stopwords.js';
import { extractReadable, fetchWebPayload, readBounded, type FetchHtmlOptions } from '../readable.js';
import { normalizeWhitespace, tokenize } from '../text.js';
import type { DocumentInput } from '../types.js';
import type { RetrievedSource } from './retrieval.js';
import { trustWeight } from './trust.js';
import { scrapeWithFirecrawl } from './providers/firecrawl.js';

export { STOPWORDS };

export async function extractPublicDocument(
  url: string,
  options: FetchHtmlOptions & {
    tikaUrl?: string;
    tikaFetch?: typeof fetch;
    firecrawlApiKey?: string;
    firecrawlAllowedHosts?: readonly string[];
    firecrawlFetch?: typeof fetch;
  },
): Promise<{ document: DocumentInput; finalUrl: string } | { error: string }> {
  const fetched = await fetchWebPayload(url, options, Boolean(options.tikaUrl));
  if ('error' in fetched) return fetched;
  const { bytes, finalUrl, contentType } = fetched;
  if (contentType.includes('html')) {
    const html = bytes.toString('utf8');
    const document = extractReadable(html, finalUrl);
    const publicUrl = new URL(finalUrl);
    if (options.firecrawlApiKey && options.firecrawlAllowedHosts?.includes(publicUrl.hostname) &&
      (!document || document.body.length < 160)) {
      try {
        const deadline = AbortSignal.timeout(options.timeoutMs);
        const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
        const extracted = await scrapeWithFirecrawl(
          publicUrl, options.firecrawlApiKey, signal, options.firecrawlFetch,
        );
        const $ = cheerio.load(html);
        $('script, style, noscript, template, svg, iframe, nav, footer, header, aside, [hidden], [aria-hidden="true"]').remove();
        const original = normalizeWhitespace($('body').text());
        const verified = [...new Set(extracted.markdown.split(/\n+/)
          .map((line) => normalizeWhitespace(line))
          .filter((line) => line.length >= 40 && original.includes(line)))].join('\n');
        const title = document?.title || normalizeWhitespace($('title').first().text()).slice(0, 1024);
        if (title && verified.length > (document?.body.length ?? 0)) {
          return { document: {
            title, body: verified, url: finalUrl, source: publicUrl.host, tags: [],
            publishedAt: document?.publishedAt, language: document?.language,
          }, finalUrl };
        }
      } catch {
        // Extraction failure must not discard the locally fetched document.
      }
    }
    return document ? { document, finalUrl } : { error: 'no extractable content' };
  }
  if (!options.tikaUrl) return { error: 'document extractor not configured' };
  try {
    const deadline = AbortSignal.timeout(options.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    const response = await (options.tikaFetch ?? fetch)(
      `${options.tikaUrl.replace(/\/+$/, '')}/rmeta/text`,
      {
        method: 'PUT',
        headers: {
          'content-type': contentType,
          accept: 'application/json',
          'X-Tika-Skip-Embedded': 'true',
        },
        redirect: 'error',
        body: new Uint8Array(bytes),
        signal,
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      return { error: `document extractor returned HTTP ${response.status}` };
    }
    const outputs = JSON.parse((await readBounded(response, 3 * 1024 * 1024, signal)).toString('utf8')) as unknown;
    if (!Array.isArray(outputs) || !outputs[0]) return { error: 'no extracted document metadata' };
    const metadata = outputs[0] as Record<string, unknown>;
    const body = typeof metadata['X-TIKA:content'] === 'string'
      ? normalizeWhitespace(metadata['X-TIKA:content']) : '';
    if (!body) return { error: 'no extractable text (the document may need OCR)' };
    const original = new URL(finalUrl);
    const title = typeof metadata['dc:title'] === 'string' ? normalizeWhitespace(metadata['dc:title']) : '';
    const published = [metadata['dcterms:issued'], metadata['dc:date']]
      .find((value): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)));
    return {
      document: { title: title.slice(0, 1024) || original.pathname.split('/').pop() || finalUrl,
        body, url: finalUrl, source: original.host, tags: [],
        ...(published ? { publishedAt: new Date(published).toISOString() } : {}) },
      finalUrl,
    };
  } catch {
    return { error: 'document extractor failed or timed out' };
  }
}

/** A sentence lifted verbatim from a source, tied back to that source's id. */
export interface GroundedClaim {
  text: string;
  sourceId: number;
  score: number;
}

/** Distinct, meaningful tokens from a query (stopwords and 1-2 char tokens dropped). */
export function queryKeywords(query: string): string[] {
  const all = [...new Set(tokenize(query))];
  const kept = all.filter((t) => t.length > 2 && !STOPWORDS.has(t));
  return kept.length > 0 ? kept : all;
}

const ABBREVIATIONS = new Set([
  'mr',
  'mrs',
  'ms',
  'dr',
  'prof',
  'sr',
  'jr',
  'st',
  'vs',
  'etc',
  'e.g',
  'i.e',
  'no',
  'inc',
  'ltd',
  'co',
  'fig',
  'al',
  'u.s',
  'u.k',
]);

/**
 * Split prose into sentences. Deliberately conservative: it breaks on
 * `.?!` followed by whitespace and an uppercase / digit / quote, then re-joins
 * fragments that split on a known abbreviation or an initial.
 */
export function splitSentences(text: string): string[] {
  const clean = normalizeWhitespace(text);
  if (!clean) return [];
  const rawParts = clean.split(/(?<=[.!?])\s+(?=["'“(]?[A-Z0-9])/);
  const out: string[] = [];
  for (const part of rawParts) {
    const prev = out[out.length - 1];
    const lastWord = prev
      ?.replace(/["')\]]+$/, '')
      .split(/\s+/)
      .pop()
      ?.replace(/\.$/, '')
      .toLowerCase();
    const endsWithInitial = prev ? /\b[A-Za-z]\.$/.test(prev) : false;
    if (prev && (endsWithInitial || (lastWord && ABBREVIATIONS.has(lastWord)))) {
      out[out.length - 1] = `${prev} ${part}`;
    } else {
      out.push(part);
    }
  }
  return out.map((s) => s.trim()).filter(Boolean);
}

/**
 * Score how well a sentence answers a query. Combines the share of distinct
 * query terms it covers, a small bonus for repeated hits, the source's trust
 * weight, and a penalty for sentences too short or too long to be useful.
 */
export function isEvidenceBoilerplate(text: string): boolean {
  // Require a clear UI/promotion signal, not just a word like "login" which
  // may itself be the subject of legitimate technical documentation.
  return /\b(?:log in\s+sign up|sign in\s+sign up|back to top|check your website now|start for free|accept all cookies|more_vert|table of contents|skip to main content)\b/i.test(text);
}

/** Conservative lexical support, not semantic entailment. Require one usable
 * passage, preserve numbers and reject obvious polarity mismatches. */
export function passageSupportsClaim(claim: string, sourceText: string): boolean {
  if (isEvidenceBoilerplate(claim)) return false;
  const clean = normalizeWhitespace(claim).replace(/[.!?]+$/, '').toLowerCase();
  if (!clean) return false;
  const terms = [...new Set(tokenize(clean).filter((t) => !STOPWORDS.has(t)))];
  if (terms.length === 0) return false;
  const numbers = clean.match(/\b\d+(?:[.,]\d+)*\b/g) ?? [];
  const passages = splitSentences(sourceText);
  for (const [index, passage] of passages.entries()) {
    if (isEvidenceBoilerplate(passage)) continue;
    const normalized = normalizeWhitespace(passage).toLowerCase();
    if (normalized.replace(/[.!?]+$/, '') === clean) return true;
    if (NEGATION_RE.test(claim) !== NEGATION_RE.test(passage)) continue;
    const passageNumbers = new Set(normalized.match(/\b\d+(?:[.,]\d+)*\b/g) ?? []);
    if (numbers.some((n) => !passageNumbers.has(n))) continue;
    const tokens = new Set(tokenize(normalized));
    const missing = terms.filter((term) => !tokens.has(term));
    if (terms.length >= 3 && (terms.length - missing.length) / terms.length >= 0.8) {
      return true;
    }
    // Conservative adjacent-sentence coreference: "Penguins ... They live ..."
    // The only omitted term must be the named subject, not a missing fact.
    if (
      terms.length >= 4 && missing.length === 1 && missing[0] === terms[0] &&
      /^(?:they|it|he|she)\b/i.test(passage) &&
      tokenize(passages[index - 1] ?? '')[0] === terms[0]
    ) {
      return true;
    }
  }
  return false;
}

export function scoreSentence(sentence: string, queryTerms: string[], weight: number): number {
  if (queryTerms.length === 0) return 0;
  if (isEvidenceBoilerplate(sentence)) return 0;
  const tokens = tokenize(sentence);
  if (tokens.length === 0) return 0;
  const tokenSet = new Set(tokens);
  const distinctQuery = new Set(queryTerms);

  let covered = 0;
  let hits = 0;
  for (const term of distinctQuery) {
    if (tokenSet.has(term)) {
      covered += 1;
      hits += tokens.filter((t) => t === term).length;
    }
  }
  if (covered === 0) return 0;

  const coverage = covered / distinctQuery.size;
  const len = sentence.length;
  const lengthPenalty = len < 30 ? 0.4 : len > 320 ? 0.6 : 1;

  return (coverage * 2 + Math.min(hits, 6) * 0.08) * weight * lengthPenalty;
}

/** Prefer relevant passages to a blind prefix truncation of a long document.
 * Keep complete sentences in source order; never fabricate or splice claims. */
export function focusSourceText(query: string, sourceText: string, maxChars: number): string {
  const clean = normalizeWhitespace(sourceText);
  if (clean.length <= maxChars) return clean;
  const terms = queryKeywords(query);
  const sentences = splitSentences(clean);
  const ranked = sentences.map((text, index) => ({
    text, index, score: scoreSentence(text, terms, 1),
  })).filter((part) => part.score > 0 && part.text.length <= maxChars)
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const selected = new Set<number>();
  let remaining = maxChars;
  const include = (index: number) => {
    const text = sentences[index];
    if (!text || selected.has(index) || isEvidenceBoilerplate(text) || text.length + 1 > remaining) return;
    selected.add(index);
    remaining -= text.length + 1;
  };
  // Reserve some space for each explicit numeric subject rather than letting
  // a long standards document's first topic dominate the source window.
  const numbers = terms.filter((term) => /^\d{2,}$/.test(term));
  for (const number of numbers) {
    const candidate = ranked.find((part) => tokenize(part.text).includes(number));
    if (candidate) include(candidate.index);
  }
  for (const part of ranked) include(part.index);
  // Retain nearby context for interpretation of pronouns and abbreviations.
  for (const index of [...selected]) {
    include(index - 1);
    include(index + 1);
  }
  if (selected.size === 0) return clean.slice(0, maxChars);
  return [...selected].sort((a, b) => a - b).map((index) => sentences[index]).join(' ');
}

const NEGATION_RE =
  /\b(not|never|no longer|isn't|doesn't|didn't|wasn't|weren't|false|denies|denied|disputed|incorrect|debunked)\b/i;

function tooSimilar(a: string, b: string): boolean {
  const at = new Set(tokenize(a));
  const bt = new Set(tokenize(b));
  if (at.size === 0 || bt.size === 0) return false;
  let shared = 0;
  for (const t of at) if (bt.has(t)) shared += 1;
  return shared / Math.min(at.size, bt.size) > 0.8;
}

/** Keep both sides of a likely disagreement instead of collapsing them as duplicates. */
function looksLikeDisagreement(a: string, b: string): boolean {
  if (!tooSimilar(a, b)) return false;
  return NEGATION_RE.test(a) !== NEGATION_RE.test(b);
}

/**
 * Pick the best-supported sentences across all sources for `query`. At most
 * `perSource` sentences come from any single source; the global list is capped
 * at `max` and near-duplicates are dropped.
 */
export function selectGroundedClaims(
  query: string,
  sources: RetrievedSource[],
  { max = 6, perSource = 2 }: { max?: number; perSource?: number } = {},
): GroundedClaim[] {
  const queryTerms = queryKeywords(query);
  const candidates: GroundedClaim[] = [];

  for (const source of sources) {
    // A source whose text is boilerplate, off-topic, or an unconfirmed
    // identity match never contributes a claim — no amount of coincidental
    // keyword overlap in a nav blob should end up quoted as evidence.
    if (!source.usableForAnswer) continue;
    const weight = trustWeight(source.trust);
    const scored = splitSentences(source.text)
      .map((text) => ({
        text,
        sourceId: source.id,
        score: scoreSentence(text, queryTerms, weight),
      }))
      .filter((c) => c.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, perSource);
    candidates.push(...scored);
  }

  candidates.sort((a, b) => b.score - a.score);
  const chosen: GroundedClaim[] = [];
  for (const candidate of candidates) {
    if (chosen.length >= max) break;
    const duplicate = chosen.find((c) => tooSimilar(c.text, candidate.text));
    if (duplicate && !looksLikeDisagreement(duplicate.text, candidate.text)) continue;
    chosen.push(candidate);
  }
  return chosen;
}

/**
 * Weave grounded claims into a short readable answer with `[n]` markers. This is
 * both the no-LLM answer and the material handed to the LLM. Claims are grouped
 * by source so the citations read naturally.
 */
export function weaveExtractive(claims: GroundedClaim[]): string {
  if (claims.length === 0) return '';
  return claims
    .map((c) => {
      const body = c.text.replace(/[.!?]+$/, '');
      return `${body} [${c.sourceId}].`;
    })
    .join(' ');
}
