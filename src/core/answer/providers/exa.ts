import { providerError } from '../../search/provider-runtime.js';
import type { WebResult, WebSearchProvider } from './web-search.js';

export class ExaSearchProvider implements WebSearchProvider {
  readonly name = 'Exa';

  constructor(
    private readonly apiKey: string | undefined,
    private readonly timeoutMs: number,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get configured(): boolean {
    return Boolean(this.apiKey);
  }

  async search(query: string, limit: number, signal?: AbortSignal): Promise<WebResult[]> {
    if (!this.apiKey) throw new Error('EXA_API_KEY is not configured');
    const deadline = AbortSignal.timeout(this.timeoutMs);
    const response = await this.fetchImpl('https://api.exa.ai/search', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'x-api-key': this.apiKey,
      },
      body: JSON.stringify({
        query,
        type: 'auto',
        numResults: Math.max(1, Math.min(limit, 20)),
        contents: { highlights: { maxCharacters: 600 } },
      }),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    if (!response.ok) {
      const retryAfter = response.headers.get('retry-after');
      const seconds = retryAfter === null ? NaN : Number(retryAfter);
      const ms = Number.isFinite(seconds)
        ? seconds * 1000
        : retryAfter
          ? Date.parse(retryAfter) - Date.now()
          : NaN;
      await response.body?.cancel();
      throw providerError(
        `Exa returned HTTP ${response.status}`,
        response.status,
        Number.isFinite(ms) ? Math.max(0, ms) : undefined,
      );
    }
    const body = (await response.json()) as { results?: unknown };
    if (!Array.isArray(body?.results)) throw new Error('invalid Exa response');
    return body.results.map((result: unknown) => {
      const row = result as {
        title?: string;
        url?: string;
        highlights?: unknown;
        publishedDate?: string;
      } | null;
      return {
        title: row?.title ?? row?.url ?? '',
        url: row?.url ?? '',
        snippet: Array.isArray(row?.highlights)
          ? row.highlights
              .filter((highlight) => typeof highlight === 'string')
              .join(' ')
              .slice(0, 1000)
          : undefined,
        publishedAt:
          typeof row?.publishedDate === 'string' && Number.isFinite(Date.parse(row.publishedDate))
            ? row.publishedDate
            : undefined,
      };
    });
  }
}
