import * as cheerio from 'cheerio';
import { normalizeWhitespace } from './text.js';
import type { DocumentInput } from './types.js';

export interface FetchHtmlOptions {
  userAgent: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export type FetchHtmlResult = { html: string; finalUrl: string } | { error: string };

/**
 * Fetch a URL expecting HTML. Returns the body and the post-redirect URL, or an
 * `error` string for a non-2xx status, a non-HTML content type, or a network /
 * timeout failure. Shared by the crawler and the answer retriever.
 */
export async function fetchHtml(url: string, options: FetchHtmlOptions): Promise<FetchHtmlResult> {
  const { userAgent, timeoutMs, fetchImpl = fetch, signal } = options;
  try {
    const deadline = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const response = await fetchImpl(url, {
      headers: { 'user-agent': userAgent, accept: 'text/html,application/xhtml+xml' },
      redirect: 'follow',
      signal: requestSignal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { error: `HTTP ${response.status}` };
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('html')) {
      await response.body?.cancel();
      return { error: `unsupported content-type "${contentType}"` };
    }
    const maxBytes = 5 * 1024 * 1024;
    if (Number(response.headers.get('content-length')) > maxBytes) {
      await response.body?.cancel();
      return { error: 'HTML response exceeds 5 MiB' };
    }
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let html = '';
    if (reader) {
      try {
        while (true) {
          requestSignal.throwIfAborted();
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > maxBytes) {
            await reader.cancel();
            return { error: 'HTML response exceeds 5 MiB' };
          }
          html += decoder.decode(value, { stream: true });
        }
        html += decoder.decode();
      } finally {
        reader.releaseLock();
      }
    }
    return { html, finalUrl: response.url || url };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const timedOut =
      (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) || /aborted|abort/i.test(message);
    return {
      error: timedOut ? `timed out after ${timeoutMs}ms` : message,
    };
  }
}

/**
 * Strip an HTML document down to a searchable `{ title, body }` document.
 * Removes non-content elements, prefers `<main>` over `<body>`, and derives the
 * title from `og:title` / `<title>` / `<h1>` in that order. Returns `null` when
 * there is no usable text and no real title.
 */
export function extractReadable(
  html: string,
  url: string,
  tags: string[] = [],
): DocumentInput | null {
  const $ = cheerio.load(html);
  // `nav`/`header`/`footer`/`aside` are page chrome by HTML-spec definition,
  // not content — strip them wherever they sit (not just outside <main>,
  // since plenty of real pages — Wikipedia included — nest site nav/language
  // pickers inside their main content column).
  $('script, style, noscript, template, svg, iframe, nav, header, footer, aside').remove();
  // Remove semantic chrome even on sites that use generic div containers.
  $('[role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"], [role="dialog"], [hidden], [aria-hidden="true"], .cookie-banner, .cookie-consent, .breadcrumb, .breadcrumbs, .newsletter-signup').remove();
  // Ensure block-level elements are separated by whitespace in the text dump.
  $('h1, h2, h3, h4, h5, h6, p, li, br, div, section, article, header, footer, tr, td, th').append(
    ' ',
  );

  const title =
    normalizeWhitespace($('meta[property="og:title"]').attr('content') ?? '') ||
    normalizeWhitespace($('title').first().text()) ||
    normalizeWhitespace($('h1').first().text()) ||
    url;

  const main = $('main').first();
  const article = $('article').first();
  const scope = main.length > 0 ? main : article.length > 0 ? article : $('body');
  const body = normalizeWhitespace(scope.text());
  if (body.length === 0 && title === url) return null;

  const host = (() => {
    try {
      return new URL(url).host;
    } catch {
      return undefined;
    }
  })();

  return {
    title: title.slice(0, 1024),
    body,
    url,
    tags,
    source: host,
  };
}
