import { hasName } from './names.js';
import { describeWebProviders } from '../answer/providers/web-search.js';
import { gatherSources } from '../answer/retrieval.js';
import { recogniseWithModel } from '../entities/recognition.js';
import {
  DEFAULT_DEEP_SEARCH_BUDGET_MS,
  DEFAULT_SEARCH_BUDGET_MS,
  type AnswerConfig,
  DEFAULT_USER_AGENT,
} from '../config.js';
import { highlight } from '../text.js';
import { roundMs } from '../timing.js';
import type { BeaconDocument, SearchQuery, SearchResponse } from '../types.js';
import type { AnnotatedWebResult, FanOutResult, WebBackend } from './fanout.js';
import { fanOutWebSearch } from './fanout.js';
import {
  inferFileType,
  inferRegion,
  normalizeLanguage,
  passesResultFilters,
} from './filters.js';
import {
  buildQueryRewrites,
  buildSearchActions,
  detectIntent,
  describeQuery,
  documentedAliasVariants,
  specialistNeeds,
  stripQuotes,
  wantsDeepWebSources,
  wantsLongtailSources,
} from './intent.js';
import { canonicalUrl, domainOf, scoreMatch, significantTokens, titleKey } from './relevance.js';
import { diversifyByDomain, rerankHits } from './rerank.js';
import { isPrimarySource } from './primary-source.js';
import type { SourceType } from './source-type.js';
import type {
  DisplayHit,
  InvestigationOptions,
  SearchDiagnostic,
  SearchEnvelope,
  SearchMode,
  SearchOutcome,
  SynthesisState,
} from './types.js';

export interface Searchable {
  search(query: SearchQuery, options?: { combineWith?: 'AND' | 'OR' }): SearchResponse;
  get(id: string): BeaconDocument | undefined;
}

export type WebMode = 'auto' | 'off' | 'force';

export interface RunSearchOptions {
  query: string;
  search: SearchQuery;
  engine: Searchable;
  config: AnswerConfig;
  /**
   * `auto` and `force` fan out to live web sources on every supported query.
   * `off` is the explicit opt-out.
   */
  web?: WebMode;
  /** Optional query expansions for focused evidence discovery. */
  investigation?: InvestigationOptions;
  /** `deep` also queries long-tail archives / forums / indie indexes. */
  mode?: SearchMode;
  /** Optional filter: only keep hits with this source type. */
  sourceType?: SourceType;
  /** Test override. When set, these backends are used instead of the configured providers. */
  backends?: WebBackend[];
  signal?: AbortSignal;
  onProgress?: (snapshot: SearchEnvelope) => void;
  documentFetch?: typeof fetch;
}

interface Ranked {
  hit: DisplayHit;
  plainTitle: string;
  domain?: string;
  summaryReady: boolean;
  publishedAt?: string;
}

const WEB_INTENTS = new Set([
  'person',
  'company',
  'domain',
  'ip',
  'email',
  'username',
  'phone',
  'location',
  'network',
  'question',
  'navigation',
  'research',
  'image',
  'factual',
  'general',
]);

const WEB_MIN_LIMIT = 8;
const SNIPPET_MAX_CHARS = 320;

function backendTier(backend: WebBackend): 'fast' | 'deep' | 'longtail' {
  return backend.tier ?? 'fast';
}

function mergeFanResults(
  ...fans: Array<{
    results: AnnotatedWebResult[];
    attempts: SearchDiagnostic[];
    queriesTried: string[];
  }>
): { results: AnnotatedWebResult[]; attempts: SearchDiagnostic[]; queriesTried: string[] } {
  const results: AnnotatedWebResult[] = [];
  const byProvider = new Map<string, SearchDiagnostic>();
  const queriesTried: string[] = [];
  for (const fan of fans) {
    results.push(...fan.results);
    for (const attempt of fan.attempts) {
      const earlier = byProvider.get(attempt.id);
      if (!earlier) {
        byProvider.set(attempt.id, attempt);
        continue;
      }
      const candidates = earlier.candidates && attempt.candidates ? {
        received: earlier.candidates.received + attempt.candidates.received,
        valid: earlier.candidates.valid + attempt.candidates.valid,
        relevant: earlier.candidates.relevant + attempt.candidates.relevant,
        distinct: new Set(results.filter((hit) => hit.providerId === attempt.id)
          .map((hit) => canonicalUrl(hit.url))).size,
      } : earlier.candidates ?? attempt.candidates;
      byProvider.set(attempt.id, {
        ...attempt,
        status: earlier.status === attempt.status ? attempt.status : 'partial',
        detail: `${earlier.detail}; follow-up: ${attempt.detail}`,
        tookMs: (earlier.tookMs ?? 0) + (attempt.tookMs ?? 0),
        resultCount: candidates?.distinct ?? ((earlier.resultCount ?? 0) + (attempt.resultCount ?? 0)),
        candidates,
      });
    }
    for (const tried of fan.queriesTried) {
      if (!queriesTried.some((existing) => existing.toLowerCase() === tried.toLowerCase())) {
        queriesTried.push(tried);
      }
    }
  }
  return { results, attempts: [...byProvider.values()], queriesTried };
}

function webModeOf(options: RunSearchOptions): WebMode {
  return options.web ?? 'auto';
}

/** Tag filters are AND, matching the local engine. Source matches the chip label (`provider`). */
function passesFilters(item: Ranked, search: SearchQuery, sourceType?: SourceType): boolean {
  if (search.source && item.hit.provider !== search.source &&
    !item.hit.providers?.includes(search.source)) return false;
  if (search.tags.length > 0 && !search.tags.every((tag) => item.hit.tags.includes(tag))) {
    return false;
  }
  return passesResultFilters(item.hit, {
    dateFrom: search.dateFrom,
    dateTo: search.dateTo,
    language: search.language,
    region: search.region,
    fileType: search.fileType,
    sourceType: sourceType ?? search.sourceType,
    recency: search.recency,
  });
}

function compareRanked(sort: SearchQuery['sort'], a: Ranked, b: Ranked): number {
  if (sort === 'title') {
    return a.plainTitle.localeCompare(b.plainTitle) || b.hit.score - a.hit.score;
  }
  if (sort === 'newest' || sort === 'oldest') {
    const av = a.publishedAt ?? a.hit.updatedAt ?? '';
    const bv = b.publishedAt ?? b.hit.updatedAt ?? '';
    if (av !== bv) {
      if (!av) return 1;
      if (!bv) return -1;
      return sort === 'newest' ? bv.localeCompare(av) : av.localeCompare(bv);
    }
  }
  return b.hit.score - a.hit.score;
}

function emptyLocalResponse(search: SearchQuery, tookMs = 0): SearchResponse {
  return {
    query: search.q.trim(),
    total: 0,
    limit: search.limit,
    offset: search.offset,
    tookMs,
    hits: [],
    facets: { tags: {}, sources: {} },
  };
}

function dedupe(items: Ranked[], query: string, preserveNamesakes: boolean): Ranked[] {
  const byUrl = new Map<string, Ranked>();
  const byTitle = new Map<string, Ranked>();
  const byExcerpt = new Map<string, Ranked>();
  const out: Ranked[] = [];
  for (const item of items) {
    const urlKey = item.hit.url ? canonicalUrl(item.hit.url) : '';
    const titled = titleKey(item.plainTitle);
    const titleKeyId = item.domain && !(preserveNamesakes && urlKey) ? `${item.domain}|${titled}` : '';
    const snippet = titleKey(item.hit.snippet.replace(/<[^>]+>/g, ''));
    const excerptKey = !preserveNamesakes && snippet.length >= 145 && snippet.split(' ').length >= 24 ? snippet : '';
    const sameUrl = urlKey ? byUrl.get(urlKey) : undefined;
    const exactCopy = excerptKey ? byExcerpt.get(excerptKey) : undefined;
    const existing = sameUrl || (titleKeyId && byTitle.get(titleKeyId)) || exactCopy || undefined;
    if (existing) {
      const providers = sameUrl ? [...new Set([
        ...(existing.hit.providers ?? [existing.hit.provider]), ...(item.hit.providers ?? [item.hit.provider]),
      ])] : undefined;
      const firstParty = Number(isPrimarySource(query, item.hit.url)) - Number(isPrimarySource(query, existing.hit.url));
      const original = exactCopy && item.publishedAt && existing.publishedAt
        ? existing.publishedAt.localeCompare(item.publishedAt) : 0;
      if (firstParty > 0 || (firstParty === 0 &&
        (original > 0 || (!original && item.hit.score > existing.hit.score)))) {
        existing.hit = item.hit;
        existing.plainTitle = item.plainTitle;
        existing.domain = item.domain;
        existing.summaryReady = item.summaryReady;
        existing.publishedAt = item.publishedAt;
      }
      if (providers) existing.hit.providers = providers;
      if (
        sameUrl &&
        item.publishedAt &&
        (!existing.publishedAt || item.publishedAt.localeCompare(existing.publishedAt) > 0)
      ) {
        existing.publishedAt = item.publishedAt;
        existing.hit.publishedAt = item.publishedAt;
      }
      if (urlKey && canonicalUrl(existing.hit.url ?? '') === urlKey) byUrl.set(urlKey, existing);
      continue;
    }
    out.push(item);
    if (urlKey) byUrl.set(urlKey, item);
    if (titleKeyId) byTitle.set(titleKeyId, item);
    if (excerptKey) byExcerpt.set(excerptKey, item);
  }
  return out;
}

const FAILURE_STATUSES = new Set<SearchDiagnostic['status']>([
  'error',
  'failed',
  'rate_limited',
  'disabled',
  'partial',
]);

function outcomeFor(results: number, diagnostics: SearchDiagnostic[]): SearchOutcome {
  const providers = diagnostics.filter((item) => item.id !== 'local_index');
  const configured = providers.filter((item) => item.status !== 'not_configured');
  const failed = providers.filter((item) => FAILURE_STATUSES.has(item.status));
  const incomplete = providers.filter(
    (item) => item.status === 'skipped' && /budget|exhaust|abort|unfinish/i.test(item.detail),
  );
  if (results > 0) return failed.length > 0 || incomplete.length > 0 ? 'partial' : 'results';
  if (configured.length === 0) return 'unconfigured';
  if (
    failed.length + incomplete.length > 0 &&
    failed.length + incomplete.length === configured.length
  ) {
    return 'error';
  }
  if (failed.length > 0 || incomplete.length > 0) return 'partial';
  return 'empty';
}

function synthesisFor(query: string, results: Ranked[]): SynthesisState {
  if (!query.trim() || results.length === 0) return 'not_applicable';
  return results.some((item) => item.summaryReady || item.hit.origin === 'web')
    ? 'possible'
    : 'insufficient';
}

const SCHOLARLY_SKIP = 'no relevant scholarly or catalog follow-up was identified';
const LONGTAIL_SKIP = 'long-tail sources not needed for this query (deep search mode available via API)';
/** Don't start a second wave when the shared budget is already gone. */
const MIN_FOLLOW_UP_BUDGET_MS = 500;

function idleBackend(backend: WebBackend, skipDetail: string): SearchDiagnostic {
  if (!backend.provider) {
    return {
      id: backend.id,
      label: backend.label,
      status: 'not_configured',
      detail: `not configured — set ${backend.missingEnv.join(' or ')}`,
      missingEnv: backend.missingEnv,
      resultCount: 0,
    };
  }
  return {
    id: backend.id,
    label: backend.label,
    status: 'skipped',
    detail: skipDetail,
    missingEnv: [],
    resultCount: 0,
  };
}

/** Reserve part of the budget for specialists that the first wave makes relevant. */
async function runTieredWebSearch(options: {
  backends: WebBackend[];
  query: string;
  investigation?: InvestigationOptions;
  intent: ReturnType<typeof detectIntent>;
  limit: number;
  signal?: AbortSignal;
  budgetMs: number;
  mode: SearchMode;
  sourceType?: SourceType;
  language?: string;
  nerUrl?: string;
  onHits?: (hits: AnnotatedWebResult[]) => void;
}): Promise<{
  results: AnnotatedWebResult[];
  attempts: SearchDiagnostic[];
  queriesTried: string[];
}> {
  const entityQuery = options.intent === 'person' || /^[\p{L}\p{N}-]{2,80}$/u.test(options.query.trim()) || options.intent === 'navigation';
  const fast = options.backends.filter((backend) => backendTier(backend) === 'fast' || (entityQuery && backend.id === 'wikidata'));
  const deep = options.backends.filter((backend) => backendTier(backend) === 'deep' &&
    backend.id !== 'companies_house' && !(entityQuery && backend.id === 'wikidata'));
  const longtail = options.backends.filter((backend) => backendTier(backend) === 'longtail');
  const sourceNeedsLongtail = options.sourceType === 'archive' || options.sourceType === 'forum' || options.sourceType === 'blog';
  const deepMode = options.mode === 'deep' || sourceNeedsLongtail || wantsLongtailSources(options.query, options.intent);
  const researchDeep = options.mode === 'deep' || sourceNeedsLongtail || options.sourceType === 'academic' || wantsDeepWebSources(options.query, options.intent);
  const fanOptions = {
    query: options.query,
    investigation: options.investigation,
    intent: options.intent,
    limit: options.limit,
    signal: options.signal,
    filter: 'strict' as const,
    onHits: options.onHits,
  };

  const primaryBackends = [...fast, ...(researchDeep ? deep : []), ...(deepMode ? longtail : [])];
  const pending = options.backends.filter((backend) => !primaryBackends.includes(backend));
  const started = performance.now();
  const model = options.nerUrl && options.budgetMs >= 650 && ['general', 'person', 'company', 'question', 'research'].includes(options.intent)
    ? recogniseWithModel(options.nerUrl, options.query, options.signal) : undefined;
  const primary = await fanOutWebSearch({
    ...fanOptions,
    backends: primaryBackends,
    budgetMs: pending.some((backend) => backend.provider)
      ? Math.max(options.budgetMs * 0.65, options.budgetMs - 2000)
      : options.budgetMs,
  });

  const remaining = () => Math.max(0, options.budgetMs - (performance.now() - started));
  const needs = specialistNeeds(options.query, options.intent, primary.results, await model);
  const weakNameResults = options.intent === 'person' && !primary.results.some((hit) =>
    hasName(needs.subject, hit.title) || hasName(needs.subject, hit.snippet ?? ''));
  const canFollowUp = () => !options.signal?.aborted && remaining() >= MIN_FOLLOW_UP_BUDGET_MS;
  const chosen = pending.filter((backend) => {
    if (backend.id === 'companies_house') {
      return options.intent === 'company' || needs.kind === 'organisation' || options.sourceType === 'official';
    }
    if (primary.results.length === 0 || weakNameResults) return true;
    if (backend.id === 'wikidata') return needs.named;
    if (backendTier(backend) === 'longtail') return needs.archival;
    return needs.scholarly && ['openalex', 'crossref', 'semantic_scholar', 'europe_pmc', 'arxiv'].includes(backend.id);
  });
  const selected = canFollowUp() ? chosen : [];
  const catalog = selected.filter((backend) => backend.id === 'wikidata' && needs.named);
  const other = selected.filter((backend) => !catalog.includes(backend));
  const catalogWork = catalog.length ? fanOutWebSearch({
      ...fanOptions,
      backends: catalog,
      variants: [`"${needs.subject}"`],
      budgetMs: Math.min(remaining(), 1500),
    }) : Promise.resolve(undefined);
  const aliasBackend = fast.find((backend) =>
    backend.provider && !['wikidata', 'wikipedia'].includes(backend.id) &&
    primary.attempts.some((attempt) => attempt.id === backend.id && attempt.status === 'ok'),
  );
  const aliasWork = catalogWork.then((catalogResult) => {
    const tried = new Set(primary.queriesTried.map((value) => value.normalize('NFKC').toLowerCase()));
    const alias = documentedAliasVariants(needs.subject, [
      ...primary.results, ...(catalogResult?.results ?? []),
    ], options.language).filter((value) => !tried.has(value.normalize('NFKC').toLowerCase()));
    if (!aliasBackend || !needs.named || alias.length === 0 || !canFollowUp()) return undefined;
    return fanOutWebSearch({
      ...fanOptions, backends: [aliasBackend], variants: alias, budgetMs: remaining(),
    });
  });
  const followUps = await Promise.all([
    catalogWork,
    other.length ? fanOutWebSearch({ ...fanOptions, backends: other, budgetMs: remaining() }) : undefined,
    aliasWork,
  ]);
  const deferred = pending.filter((backend) => !selected.includes(backend)).map((backend) =>
    idleBackend(backend, chosen.includes(backend) ? 'search budget exhausted' :
      backendTier(backend) === 'deep' ? SCHOLARLY_SKIP : LONGTAIL_SKIP),
  );
  return mergeFanResults(primary, ...followUps.filter((result): result is FanOutResult => Boolean(result)), {
    results: [],
    attempts: deferred,
    queriesTried: [],
  });
}

/**
 * Search configured web providers only. The local document index is kept
 * separate from live search and is never used to manufacture search results.
 */
export async function runUniversalSearch(options: RunSearchOptions): Promise<SearchEnvelope> {
  const started = performance.now();
  const query = options.query;
  const intent = detectIntent(query);
  const mode: SearchMode = options.mode === 'deep' ? 'deep' : 'normal';

  if (!query.trim()) {
    const local = emptyLocalResponse({ ...options.search, q: '' });
    return {
      query: '',
      intent,
      outcome: 'empty',
      synthesis: 'not_applicable',
      mode,
      local,
      results: [],
      total: 0,
      tookMs: roundMs(started),
      attempted: [],
      queriesTried: [],
      diagnostics: [],
      actions: [],
      rewrites: [],
      sourceTypeFacets: {},
    };
  }
  const local = emptyLocalResponse({ ...options.search, q: query });
  const webMode = webModeOf(options);
  // Keep open-web search on by default; only `web=off` disables the fan-out.
  const shouldWeb =
    webMode !== 'off' && query.trim().length > 0 && WEB_INTENTS.has(intent);

  const specs = options.backends ?? describeWebProviders(options.config);
  const sourceType = options.sourceType ?? options.search.sourceType;
  const budgetMs =
    (mode === 'deep' || ['archive', 'forum', 'blog', 'academic'].includes(sourceType ?? '') || wantsLongtailSources(query, intent) || wantsDeepWebSources(query, intent))
      ? (options.config.deepSearchBudgetMs ?? DEFAULT_DEEP_SEARCH_BUDGET_MS)
      : (options.config.searchBudgetMs ?? DEFAULT_SEARCH_BUDGET_MS);
  const partial: AnnotatedWebResult[] = [];
  const seen = new Set<string>();
  let snapshots = 0;
  const verifyDocuments = shouldWeb && options.config.validateSearchDocuments === true &&
    (['person', 'company', 'research', 'question'].includes(intent) || mode === 'deep');
  const reserve = verifyDocuments ? Math.min(1200, budgetMs * 0.25) : 0;
  const fan = shouldWeb
    ? await runTieredWebSearch({
        backends: specs,
        query,
        investigation: options.investigation,
        intent,
        limit: Math.max(options.search.offset + options.search.limit, WEB_MIN_LIMIT),
        signal: options.signal,
        budgetMs: budgetMs - reserve,
        mode,
        sourceType,
        language: options.search.language,
        nerUrl: options.config.nerUrl,
        onHits: options.onProgress && ((hits) => {
          partial.push(...hits);
          const before = seen.size;
          for (const hit of hits) seen.add(canonicalUrl(hit.url));
          if (seen.size === before || options.signal?.aborted || snapshots >= 8) return;
          const snapshot = fuseResults(options, intent, mode, local, {
            results: partial, attempts: [], queriesTried: [],
          }, started);
          if (snapshot.results.length > 0) {
            snapshots += 1;
            options.onProgress?.(snapshot);
          }
        }),
      })
    : {
        results: [],
        attempts: specs.map((spec) => ({
          id: spec.id,
          label: spec.label,
          status: 'skipped' as const,
          detail:
            webMode === 'off'
              ? 'web search disabled for this request'
              : 'web search not used for this query',
          missingEnv: spec.provider ? [] : spec.missingEnv,
          resultCount: 0,
        })),
        queriesTried: [] as string[],
      };

  const fused = fuseResults(options, intent, mode, local, fan, started);
  if (!verifyDocuments || options.signal?.aborted) return fused;
  const remaining = Math.floor(budgetMs - (performance.now() - started));
  const urls = fused.results.slice(0, 3).flatMap(({ url }) => url ? [url] : []);
  if (remaining < 100 || urls.length === 0) return fused;
  const deadline = AbortSignal.timeout(remaining);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const verified = await gatherSources(query, {
    engine: options.engine,
    webSearch: null,
    config: { ...options.config, allowPrivateHosts: false, maxSources: urls.length,
      fetchTimeoutMs: Math.min(remaining, options.config.fetchTimeoutMs) },
    userAgent: DEFAULT_USER_AGENT,
    webOnly: true,
    pinUrls: urls,
    fetchImpl: options.documentFetch,
    signal,
  });
  const byUrl = new Map(verified.sources.filter((source) => source.usableForAnswer && source.url)
    .map((source) => [canonicalUrl(source.url!), source]));
  return {
    ...fused,
    tookMs: roundMs(started),
    results: fused.results.map((hit) => {
      const document = hit.url ? byUrl.get(canonicalUrl(hit.url)) : undefined;
      return document ? { ...hit, documentVerifiedAt: document.retrievedAt,
        publishedAt: document.publishedAt ?? hit.publishedAt } : hit;
    }),
  };
}

function fuseResults(
  options: RunSearchOptions,
  intent: ReturnType<typeof detectIntent>,
  mode: SearchMode,
  local: SearchResponse,
  fan: FanOutResult,
  started: number,
): SearchEnvelope {
  const query = options.query;
  const tokens = significantTokens(query);
  const webRanked: Ranked[] = fan.results.map((result) => {
    const domain = domainOf(result.url);
    const snippet = (result.snippet ?? '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const publishedAt = result.publishedAt ?? publishedAtFromSnippet(snippet);
    return {
      hit: {
        id: `web:${canonicalUrl(result.url)}`,
        title: highlight(result.title, tokens),
        url: result.url,
        snippet: highlight(snippet.slice(0, SNIPPET_MAX_CHARS), tokens),
        domain,
        origin: 'web' as const,
        provider: result.provider,
        score: scoreMatch(stripQuotes(query), result.title, snippet),
        tags: [],
        publishedAt,
        language: normalizeLanguage(result.language),
        region: result.region?.toUpperCase() || inferRegion(result.url),
        fileType: result.fileType?.toLowerCase() || inferFileType(result.url),
      },
      plainTitle: result.title,
      domain,
      summaryReady: false,
      publishedAt,
    };
  });

  const search = options.search;
  const deduped = dedupe(webRanked, query, intent === 'person');
  const rankable = deduped.map((item) => ({
    hit: item.hit,
    plainTitle: item.plainTitle,
    domain: item.domain,
    publishedAt: item.publishedAt ?? item.hit.updatedAt,
  }));
  const reranked = rerankHits(rankable, stripQuotes(query), { mode, intent }).map((item) => ({
    hit: item.hit,
    plainTitle: item.plainTitle,
    domain: item.domain,
    summaryReady:
      deduped.find((row) => row.hit.id === item.hit.id)?.summaryReady ?? item.hit.origin === 'web',
    publishedAt: item.publishedAt,
  }));

  const eligible = reranked.filter((item) =>
    passesFilters(item, search, options.sourceType ?? search.sourceType),
  );
  const sorted = eligible.sort((a, b) => compareRanked(search.sort, a, b));
  const merged = search.sort === 'relevance' ? diversifyByDomain(sorted) : sorted;
  const page = merged.slice(options.search.offset, options.search.offset + options.search.limit);

  const sourceTypeFacets: Partial<Record<SourceType, number>> = {};
  for (const item of eligible) {
    const type = item.hit.sourceType;
    if (!type) continue;
    sourceTypeFacets[type] = (sourceTypeFacets[type] ?? 0) + 1;
  }

  const localDiagnostic: SearchDiagnostic = {
    id: 'local_index',
    label: 'Local index',
    status: 'skipped',
    detail: 'not used for universal web search',
    missingEnv: [],
    resultCount: 0,
  };
  const diagnostics = [localDiagnostic, ...fan.attempts];
  const attempted = [
    ...fan.attempts
      .filter((item) =>
        ['ok', 'partial', 'failed', 'error', 'rate_limited', 'skipped'].includes(item.status),
      )
      .map((item) => item.label),
  ];
  const outcome = outcomeFor(merged.length, diagnostics);
  const rewrites =
    outcome === 'empty' || outcome === 'error' || merged.length === 0
      ? buildQueryRewrites(query, intent)
      : [];

  return {
    query: query.trim(),
    queryAnalysis: describeQuery(query),
    counts: { retrieved: webRanked.length, deduplicated: deduped.length, eligible: eligible.length, displayed: page.length },
    intent,
    outcome,
    synthesis: synthesisFor(query, merged),
    mode,
    local,
    results: page.map((item) => item.hit),
    total: merged.length,
    tookMs: roundMs(started),
    attempted,
    queriesTried: fan.queriesTried,
    diagnostics,
    actions: buildSearchActions(query, intent),
    rewrites,
    sourceTypeFacets,
  };
}

/** Pull a capture/publish year out of archive-style snippets when present. */
function publishedAtFromSnippet(snippet: string): string | undefined {
  const match =
    /\b(?:Captured|Crawled)\s+(20\d{2}|\d{4})\b/i.exec(snippet) ||
    /\b(19\d{2}|20\d{2})-\d{2}-\d{2}\b/.exec(snippet);
  return match?.[1] ? `${match[1]}-01-01` : undefined;
}
