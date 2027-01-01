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
export type WebPayload = { bytes: Buffer; finalUrl: string; contentType: string } | { error: string };

function articleMetadata($: cheerio.CheerioAPI): { headline?: string; datePublished?: string } | undefined {
  for (const script of $('script[type="application/ld+json"]').toArray().slice(0, 12)) {
    const text = $(script).text();
    if (text.length > 128 * 1024) continue;
    let root: unknown;
    try {
      root = JSON.parse(text);
    } catch {
      continue;
    }
    const nodes = (Array.isArray(root) ? root : [root]).flatMap((node: unknown) => {
      const graph = (node as { '@graph'?: unknown } | null)?.['@graph'];
      return Array.isArray(graph) ? [node, ...graph.slice(0, 32)] : [node];
    });
    for (const item of nodes.slice(0, 40)) {
      const node = item as { '@type'?: unknown; headline?: unknown; datePublished?: unknown } | null;
      const type = node?.['@type'];
      if (![type].flat().some((kind) => typeof kind === 'string' &&
        /(?:^|\/)(?:NewsArticle|Article|ScholarlyArticle|Report|BlogPosting)$/.test(kind))) continue;
      return {
        headline: typeof node?.headline === 'string' ? node.headline : undefined,
        datePublished: typeof node?.datePublished === 'string' ? node.datePublished : undefined,
      };
    }
  }
  return undefined;
}

/**
 * Fetch a URL expecting HTML. Returns the body and the post-redirect URL, or an
 * `error` string for a non-2xx status, a non-HTML content type, or a network /
 * timeout failure. Shared by the crawler and the answer retriever.
 */
export async function fetchHtml(url: string, options: FetchHtmlOptions): Promise<FetchHtmlResult> {
  const fetched = await fetchWebPayload(url, options);
  return 'error' in fetched ? fetched : { html: fetched.bytes.toString('utf8'), finalUrl: fetched.finalUrl };
}

const HTML_TYPE = /^(?:text\/html|application\/xhtml\+xml)$/;
const OFFICE_TYPE =
  /^application\/(?:pdf|msword|rtf|vnd\.ms-(?:excel|powerpoint)|vnd\.openxmlformats-officedocument\.(?:wordprocessingml\.document|presentationml\.presentation|spreadsheetml\.sheet)|vnd\.oasis\.opendocument\.(?:text|spreadsheet|presentation))$/;

export async function readBounded(response: Response, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('response exceeds size limit');
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw new Error('response exceeds size limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function fetchWebPayload(
  url: string,
  options: FetchHtmlOptions,
  acceptDocuments = false,
): Promise<WebPayload> {
  const { userAgent, timeoutMs, fetchImpl = fetch, signal } = options;
  try {
    const deadline = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const response = await fetchImpl(url, {
      headers: {
        'user-agent': userAgent,
        accept: acceptDocuments ? 'text/html,application/xhtml+xml,application/pdf,application/*;q=0.7'
          : 'text/html,application/xhtml+xml',
      },
      redirect: 'follow',
      signal: requestSignal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { error: `HTTP ${response.status}` };
    }
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
    const isHtml = HTML_TYPE.test(contentType);
    if (!isHtml && !(acceptDocuments && OFFICE_TYPE.test(contentType))) {
      await response.body?.cancel();
      return { error: `unsupported content-type "${contentType}"` };
    }
    const maxMiB = isHtml ? 5 : 15;
    const bytes = await readBounded(response, maxMiB * 1024 * 1024, requestSignal).catch((error: unknown) => {
      if (error instanceof Error && error.message === 'response exceeds size limit') {
        throw new Error(`${isHtml ? 'HTML' : 'Document'} response exceeds ${maxMiB} MiB`);
      }
      throw error;
    });
    return { bytes, finalUrl: response.url || url, contentType };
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
  const structured = articleMetadata($);
  const date =
    $('meta[property="article:published_time"]').attr('content') ??
    $('meta[name="citation_publication_date"]').attr('content') ??
    structured?.datePublished;
  const timestamp = date && /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(date) ? Date.parse(date) : NaN;
  const language = $('html').attr('lang')?.trim();
  // `nav`/`header`/`footer`/`aside` are page chrome by HTML-spec definition,
  // not content — strip them wherever they sit (not just outside <main>,
  // since plenty of real pages — Wikipedia included — nest site nav/language
  // pickers inside their main content column).
  $('script, style, noscript, template, svg, iframe, nav, header, footer, aside').remove();
  // Remove semantic chrome even on sites that use generic div containers.
  $('[role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"], [role="dialog"], [hidden], [aria-hidden="true"], .cookie-banner, .cookie-consent, .breadcrumb, .breadcrumbs, .newsletter-signup, .advertisement, [data-ad-slot]').remove();
  // Ensure block-level elements are separated by whitespace in the text dump.
  $('h1, h2, h3, h4, h5, h6, p, li, br, div, section, article, header, footer, tr, td, th').append(
    ' ',
  );

  const title =
    normalizeWhitespace($('meta[property="og:title"]').attr('content') ?? '') ||
    normalizeWhitespace(structured?.headline ?? '') ||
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
    ...(Number.isFinite(timestamp) ? { publishedAt: new Date(timestamp).toISOString() } : {}),
    ...(language && language.length <= 35 && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(language)
      ? { language } : {}),
  };
}
