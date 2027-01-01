import { expect, it, vi } from 'vitest';
import { loadConfig } from '../../config.js';
import { classifyProviderError } from '../../search/provider-runtime.js';
import { describeWebProviders } from './web-search.js';

it('requires actual Exa configuration and classifies API backoff responses', async () => {
  const config = loadConfig({ answer: { exaApiKey: undefined, keylessWebSearch: false } }).answer;
  expect(describeWebProviders(config).find(({ id }) => id === 'exa')?.provider).toBeNull();
  const fetchImpl = vi.fn(
    async () => new Response(null, { status: 429, headers: { 'retry-after': '6' } }),
  );
  const provider = describeWebProviders({ ...config, exaApiKey: 'fixture' }, fetchImpl).find(
    ({ id }) => id === 'exa',
  )?.provider;
  expect(provider?.configured).toBe(true);
  const failure = await provider?.search('academic library', 4).catch(classifyProviderError);
  expect(failure).toMatchObject({ kind: 'rate_limited', retryAfterMs: 6000 });
});

it('preserves the official register links and fetches additional result pages within its cap', async () => {
  const config = loadConfig({ answer: { companiesHouseApiKey: 'fixture' } }).answer;
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(input.toString());
    const offset = Number(url.searchParams.get('start_index'));
    const items = Array.from({ length: offset === 0 ? 20 : 1 }, (_, index) => ({
      title: 'Example Corporation',
      company_number: String((offset || 1) + index).padStart(8, '0'),
      company_status: 'active',
    }));
    return new Response(JSON.stringify({ total_results: 21, items }));
  });
  const provider = describeWebProviders(config, fetchImpl).find(
    ({ id }) => id === 'companies_house',
  )?.provider;
  const hits = await provider?.search('Example Corporation', 21);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(hits).toHaveLength(21);
  expect(hits?.[20]?.url).toMatch(
    /^https:\/\/find-and-update\.company-information\.service\.gov\.uk\/company\//,
  );
});
