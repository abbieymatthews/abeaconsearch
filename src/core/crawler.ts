import * as cheerio from 'cheerio';
import { createHash } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type { Logger } from './logger.js';
import { guardedFetch, hostIsPrivate } from './net-guard.js';
import { extractReadable, fetchHtml } from './readable.js';
import { originRobots } from './robots.js';
import { canonicalUrl } from './search/relevance.js';
import type { DocumentInput } from './types.js';

export interface CrawlOptions {
  url: string;
  maxPages: number;
  sameOriginOnly: boolean;
  tags: string[];
  userAgent: string;
  timeoutMs: number;
  delayMs: number;
  concurrency: number;
  respectRobots?: boolean;
  /** Allow crawling loopback / private / link-local hosts (SSRF guard). */
  allowPrivateHosts?: boolean;
}

export interface CrawlDeps {
  fetchImpl?: typeof fetch;
  logger?: Logger;
  /** Invoked for every successfully extracted page. */
  onPage?: (page: DocumentInput) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface CrawlResult {
  startUrl: string;
  pagesCrawled: number;
  pages: DocumentInput[];
  errors: Array<{ url: string; error: string }>;
  skipped: Array<{ url: string; reason: string }>;
  /** How robots.txt was resolved for this crawl. */
  robotsStatus?: 'ok' | 'missing' | 'error' | 'disabled';
  warnings?: string[];
}

const SKIP_EXTENSION =
  /\.(png|jpe?g|gif|webp|svg|ico|css|js|mjs|json|pdf|zip|gz|tar|mp4|mp3|woff2?|ttf|eot)(\?|#|$)/i;

function collectLinks($: cheerio.CheerioAPI, baseUrl: string): string[] {
  const out = new Set<string>();
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    try {
      const resolved = new URL(href, baseUrl);
      resolved.hash = '';
      if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
        out.add(resolved.toString());
      }
    } catch {
      /* ignore malformed hrefs */
    }
  });
  return [...out];
}

function contentSketch(body: string): { length: number; hashes: Set<number> } | undefined {
  const words = body.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length < 80 || words.length > 8192) return undefined;
  const hashes = new Set<number>();
  for (let i = 0; i <= words.length - 5; i++) {
    const shingle = words.slice(i, i + 5).join(' ');
    hashes.add(createHash('sha256').update(shingle).digest().readUInt32BE(0));
  }
  if (hashes.size < 50) return undefined;
  return { length: words.length, hashes: new Set([...hashes].sort((a, b) => a - b).slice(0, 128)) };
}

function nearDuplicate(
  left: NonNullable<ReturnType<typeof contentSketch>>,
  right: typeof left,
): boolean {
  if (Math.min(left.length, right.length) < 0.95 * Math.max(left.length, right.length))
    return false;
  // Bottom-k MinHash estimates shingle overlap on the lowest hashes in the union.
  const sample = [...new Set([...left.hashes, ...right.hashes])]
    .sort((a, b) => a - b)
    .slice(0, 128);
  return (
    sample.filter((hash) => left.hashes.has(hash) && right.hashes.has(hash)).length /
      sample.length >=
    0.92
  );
}

/**
 * Breadth-first crawl a website, extracting a searchable document per HTML page.
 * Honours robots.txt (for the configured user agent) unless disabled.
 */
export async function crawl(options: CrawlOptions, deps: CrawlDeps = {}): Promise<CrawlResult> {
  const rawFetch = deps.fetchImpl ?? fetch;
  const network = { allowPrivateHosts: options.allowPrivateHosts };
  const robotsFor = originRobots(
    options.userAgent,
    guardedFetch(rawFetch, network),
    options.timeoutMs,
    deps.signal,
  );
  const logger = deps.logger;
  const respectRobots = options.respectRobots !== false; // default: honour robots.txt
  const start = new URL(options.url);
  const origin = start.origin;

  if (!options.allowPrivateHosts && (await hostIsPrivate(start.hostname))) {
    return {
      startUrl: start.toString(),
      pagesCrawled: 0,
      pages: [],
      errors: [
        {
          url: start.toString(),
          error:
            'refusing to crawl a private or loopback host; set BEACON_CRAWL_ALLOW_PRIVATE=true to override',
        },
      ],
      skipped: [],
    };
  }

  const warnings: string[] = [];
  let robotsStatus: CrawlResult['robotsStatus'];
  if (respectRobots) {
    const fetched = await robotsFor(origin);
    robotsStatus = fetched.status;
    if (fetched.status === 'error') {
      warnings.push('robots.txt could not be checked; pages on this origin will not be crawled.');
    } else if (fetched.status === 'missing') {
      warnings.push('robots.txt was not found; no crawl rules were supplied by this origin.');
    }
  } else {
    robotsStatus = 'disabled';
  }

  const result: CrawlResult = {
    startUrl: start.toString(),
    pagesCrawled: 0,
    pages: [],
    errors: [],
    skipped: [],
    robotsStatus,
    warnings,
  };

  const originSlots = new Map<string, number>();
  const fetchImpl = guardedFetch(rawFetch, {
    ...network,
    beforeRequest: async (target, signal) => {
      if (options.sameOriginOnly && target.origin !== origin)
        throw new Error('cross-origin redirect not allowed');
      if (respectRobots) {
        const rules = await robotsFor(target.origin);
        if (rules.status === 'error' || !rules.rules.isAllowed(target.pathname + target.search)) {
          throw new Error(
            rules.status === 'error' ? 'robots.txt unavailable' : 'blocked by robots.txt',
          );
        }
      }
      if (options.delayMs > 0) {
        const now = Date.now();
        const slot = Math.max(now, originSlots.get(target.hostname) ?? now);
        originSlots.set(target.hostname, slot + options.delayMs);
        if (slot > now) await setTimeout(slot - now, undefined, { signal: signal ?? undefined });
      }
    },
  });
  const seen = new Set<string>([canonicalUrl(start.toString())]);
  const fingerprints = new Set<string>();
  const sketches: Array<NonNullable<ReturnType<typeof contentSketch>>> = [];
  let frontier: string[] = [start.toString()];

  while (frontier.length > 0 && result.pagesCrawled < options.maxPages) {
    if (deps.signal?.aborted) break;
    const budget = options.maxPages - result.pagesCrawled;
    const batch = frontier.slice(0, Math.min(options.concurrency, budget));
    frontier = frontier.slice(batch.length);
    const discovered: string[] = [];

    const fetchedPages = await Promise.all(
      batch.map((pageUrl) =>
        fetchHtml(pageUrl, {
          userAgent: options.userAgent,
          timeoutMs: options.timeoutMs,
          fetchImpl,
          signal: deps.signal,
        }),
      ),
    );
    for (const [index, fetched] of fetchedPages.entries()) {
      const pageUrl = batch[index]!;
      if ('error' in fetched) {
        if (/robots\.txt/.test(fetched.error)) {
          result.skipped.push({ url: pageUrl, reason: fetched.error });
        } else result.errors.push({ url: pageUrl, error: fetched.error });
        continue;
      }

      result.pagesCrawled += 1;
      const page = extractReadable(fetched.html, fetched.finalUrl, options.tags);
      if (page) {
        const fingerprint = createHash('sha256')
          .update(`${page.title}\n${page.body}`)
          .digest('hex');
        const sketch = contentSketch(page.body);
        if (fingerprints.has(fingerprint)) {
          result.skipped.push({ url: pageUrl, reason: 'duplicate document' });
        } else if (sketch && sketches.some((previous) => nearDuplicate(previous, sketch))) {
          result.skipped.push({ url: pageUrl, reason: 'near-duplicate document' });
        } else {
          fingerprints.add(fingerprint);
          if (sketch) sketches.push(sketch);
          result.pages.push(page);
          await deps.onPage?.(page);
        }
      } else {
        result.skipped.push({ url: pageUrl, reason: 'no extractable content' });
      }

      const $ = cheerio.load(fetched.html);
      for (const link of collectLinks($, fetched.finalUrl)) {
        if (seen.size >= Math.max(100, options.maxPages * 12)) break;
        const key = canonicalUrl(link);
        if (seen.has(key) || SKIP_EXTENSION.test(link)) continue;
        if (options.sameOriginOnly && new URL(link).origin !== origin) continue;
        seen.add(key);
        discovered.push(link);
      }
    }

    frontier.push(...discovered);
    logger?.debug({ crawled: result.pagesCrawled, queued: frontier.length }, 'crawl progress');
  }

  return result;
}
