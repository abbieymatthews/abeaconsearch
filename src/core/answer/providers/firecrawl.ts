import { createHash } from 'node:crypto';
import { readBounded } from '../../readable.js';
import { providerError, runResilient } from '../../search/provider-runtime.js';

export interface FirecrawlExtract {
  markdown: string;
  sourceUrl: string;
}

export async function scrapeWithFirecrawl(
  url: URL,
  apiKey: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<FirecrawlExtract> {
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new Error('Firecrawl requires a public HTTPS URL without credentials or parameters');
  const key = createHash('sha256').update(apiKey).update('\0').update(url.href).digest('hex');
  return runResilient(
    'firecrawl',
    async () => {
      const response = await fetchImpl('https://api.firecrawl.dev/v2/scrape', {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ url: url.href, formats: ['markdown'], onlyMainContent: true }),
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        const retryAfter = response.headers.get('retry-after');
        const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : undefined;
        await response.body?.cancel();
        throw providerError(
          'Firecrawl scrape failed',
          response.status,
          seconds === undefined ? undefined : seconds * 1000,
        );
      }
      const output = JSON.parse(
        (await readBounded(response, 512 * 1024, signal)).toString('utf8'),
      ) as {
        success?: boolean;
        data?: { markdown?: unknown; metadata?: { sourceURL?: unknown } };
      };
      const markdown = output.data?.markdown;
      const sourceUrl = output.data?.metadata?.sourceURL;
      if (
        !output.success ||
        typeof markdown !== 'string' ||
        typeof sourceUrl !== 'string' ||
        new URL(sourceUrl).href !== url.href
      )
        throw new Error('Firecrawl returned no matching source');
      return { markdown, sourceUrl };
    },
    { key, signal },
  );
}
