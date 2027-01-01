import { providerError } from '../../search/provider-runtime.js';
import type { WebResult, WebSearchProvider } from './web-search.js';

export class CompaniesHouseProvider implements WebSearchProvider {
  readonly name = 'Companies House';

  constructor(
    private readonly apiKey: string | undefined,
    private readonly timeoutMs: number,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get configured(): boolean {
    return Boolean(this.apiKey);
  }

  async search(query: string, limit: number, parent?: AbortSignal): Promise<WebResult[]> {
    if (!this.apiKey) throw new Error('COMPANIES_HOUSE_API_KEY is not configured');
    const deadline = AbortSignal.timeout(this.timeoutMs);
    const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
    const cap = Math.min(60, Math.max(1, limit));
    const size = Math.min(20, cap);
    const results: WebResult[] = [];
    for (let offset = 0; offset < cap; offset += size) {
      const url = new URL('https://api.company-information.service.gov.uk/search/companies');
      url.search = new URLSearchParams({
        q: query.replace(/^"|"$/g, ''),
        items_per_page: String(size),
        start_index: String(offset),
      }).toString();
      const response = await this.fetchImpl(url, {
        headers: {
          accept: 'application/json',
          authorization: `Basic ${Buffer.from(`${this.apiKey}:`).toString('base64')}`,
        },
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        const retryAfter = Number(response.headers.get('retry-after'));
        await response.body?.cancel();
        throw providerError(
          `Companies House returned HTTP ${response.status}`,
          response.status,
          Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined,
        );
      }
      const body = (await response.json()) as {
        items?: { title?: string; company_number?: string; company_status?: string }[];
        total_results?: number;
      };
      if (!Array.isArray(body?.items)) {
        if (body?.total_results === 0) break;
        throw new Error('invalid Companies House response');
      }
      for (const item of body.items) {
        const number = item?.company_number;
        if (
          typeof item?.title !== 'string' ||
          typeof number !== 'string' ||
          !/^[A-Z\d]{8}$/.test(number)
        )
          continue;
        results.push({
          title: item.title,
          url: `https://find-and-update.company-information.service.gov.uk/company/${number}`,
          snippet: `UK company registration ${number}${typeof item.company_status === 'string' ? ` · ${item.company_status}` : ''}`,
          region: 'GB',
          language: 'en',
        });
      }
      if (body.items.length < size || (body.total_results ?? Infinity) <= offset + size) break;
    }
    return results.slice(0, cap);
  }
}
