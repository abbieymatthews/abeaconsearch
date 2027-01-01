import type { WebResult, WebSearchProvider } from '../answer/providers/web-search.js';
import { matchKey } from '../entities/resolution.js';
import { compactQuery, queryVariants } from './intent.js';
import {
  classifyProviderError,
  failureLabel,
  runResilient,
  type ProviderFailureKind,
} from './provider-runtime.js';
import { canonicalUrl, webHitIsRelevant } from './relevance.js';
import type { InvestigationOptions, SearchDiagnostic, SearchIntent } from './types.js';

export interface WebBackend {
  id: string;
  label: string;
  missingEnv: string[];
  provider: WebSearchProvider | null;
  /**
   * `fast` runs on every live query; `deep` when scholarly or the fast tier is
   * empty; `longtail` only in deep search mode.
   */
  tier?: 'fast' | 'deep' | 'longtail';
}

export interface AnnotatedWebResult extends WebResult {
  provider: string;
  providerId: string;
}

export interface FanOutResult {
  results: AnnotatedWebResult[];
  attempts: SearchDiagnostic[];
  queriesTried: string[];
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: string }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}

function usableHits(value: unknown): { hits: WebResult[]; rejected: number } {
  if (!Array.isArray(value)) throw new Error('provider returned unusable search data');
  const hits = value.filter((hit): hit is WebResult => {
    if (!hit || typeof hit !== 'object') return false;
    const candidate = hit as Partial<WebResult>;
    if (typeof candidate.title !== 'string' || candidate.title.trim().length === 0) return false;
    if (typeof candidate.url !== 'string') return false;
    if (candidate.snippet !== undefined && typeof candidate.snippet !== 'string') return false;
    if (candidate.publishedAt !== undefined && typeof candidate.publishedAt !== 'string') return false;
    if (candidate.language !== undefined && typeof candidate.language !== 'string') return false;
    if (candidate.region !== undefined && typeof candidate.region !== 'string') return false;
    if (candidate.fileType !== undefined && typeof candidate.fileType !== 'string') return false;
    try {
      const url = new URL(candidate.url);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  });
  return { hits, rejected: value.length - hits.length };
}

/**
 * Ask every configured provider at once. A failure in one provider is recorded
 * and does not cancel the others. Each provider retries broader variants and
 * accumulates relevant hits across them.
 *
 * When `budgetMs` is set, unfinished backends are aborted and marked skipped so
 * a single slow source cannot hold the whole response.
 */
export async function fanOutWebSearch(options: {
  backends: WebBackend[];
  query: string;
  intent: SearchIntent;
  investigation?: InvestigationOptions;
  limit: number;
  signal?: AbortSignal;
  /** `strict` drops hits that do not share query tokens. `off` keeps every URL (used when a later fetch scores the page body). */
  filter: 'strict' | 'off';
  /** Overall wait for this fan-out. Omit to wait until every backend settles. */
  budgetMs?: number;
  variants?: string[];
  onHits?: (hits: AnnotatedWebResult[]) => void;
}): Promise<FanOutResult> {
  const variants = options.variants ?? queryVariants(options.query, options.intent, options.investigation);
  const active = options.backends.filter((backend) => backend.provider);
  const idle = options.backends.filter((backend) => !backend.provider);

  const budgetController = new AbortController();
  const onParentAbort = () => budgetController.abort();
  if (options.signal) {
    if (options.signal.aborted) budgetController.abort();
    else options.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  let budgetExhausted = false;
  if (options.budgetMs !== undefined && options.budgetMs >= 0) {
    budgetTimer = setTimeout(() => {
      budgetExhausted = true;
      budgetController.abort();
    }, options.budgetMs);
  }

  const signal = budgetController.signal;
  const runOptions = { ...options, signal };

  try {
    const settled = await Promise.all(
      active.map((backend) => runBackend(backend, variants, runOptions, () => budgetExhausted)),
    );

    const queriesTried: string[] = [];
    const results: AnnotatedWebResult[] = [];
    const attempts: SearchDiagnostic[] = idle.map((backend) => ({
      id: backend.id,
      label: backend.label,
      status: 'not_configured' as const,
      detail: `not configured — set ${backend.missingEnv.join(' or ')}`,
      missingEnv: backend.missingEnv,
      resultCount: 0,
    }));

    for (const item of settled) {
      attempts.push(item.diagnostic);
      results.push(...item.hits);
      for (const tried of item.tried) {
        if (!queriesTried.some((existing) => existing.toLowerCase() === tried.toLowerCase())) {
          queriesTried.push(tried);
        }
      }
    }

    if (queriesTried.length === 0 && variants.length > 0) {
      queriesTried.push(...variants.slice(0, 1));
    }

    return { results, attempts, queriesTried };
  } finally {
    if (budgetTimer) clearTimeout(budgetTimer);
    if (options.signal) options.signal.removeEventListener('abort', onParentAbort);
  }
}

async function runBackend(
  backend: WebBackend,
  variants: string[],
  options: {
    query: string; intent: SearchIntent; limit: number; signal?: AbortSignal;
    filter: 'strict' | 'off'; onHits?: (hits: AnnotatedWebResult[]) => void;
  },
  wasBudgetExhausted: () => boolean,
): Promise<{ hits: AnnotatedWebResult[]; tried: string[]; diagnostic: SearchDiagnostic }> {
  const provider = backend.provider;
  const started = performance.now();
  const tried: string[] = [];
  const hits: AnnotatedWebResult[] = [];
  const seenUrls = new Set<string>();
  const errors: string[] = [];
  let rejectedHits = 0;
  let irrelevantHits = 0;
  let rawHits = 0;
  let successfulResponses = 0;
  let skippedForBudget = false;
  let consecutiveNoGain = 0;
  const failureKinds = new Set<ProviderFailureKind>();

  // Callers only pass backends that already have a provider (active filter).
  if (!provider) {
    throw new Error(`web backend "${backend.id}" has no provider`);
  }

  const compact = ['general', 'question', 'factual', 'research'].includes(options.intent) ? compactQuery(options.query) : null;
  const providerVariants = backend.tier === 'longtail'
    ? [...new Set([variants[0], ...(compact && variants[0] === options.query.trim() ? [compact] : [])].filter((value): value is string => Boolean(value)))]
    : variants;
  for (let i = 0; i < providerVariants.length; i++) {
    const variant = providerVariants[i];
    if (!variant) continue;
    if (options.signal?.aborted) {
      skippedForBudget = wasBudgetExhausted();
      if (!skippedForBudget && hits.length === 0 && errors.length === 0) {
        errors.push('aborted');
      }
      break;
    }
    tried.push(variant);
    try {
      const sanitized = await runResilient(
        backend.id,
        async () => {
          const response = await provider.search(variant, options.limit, options.signal);
          const data = usableHits(response);
          if (response.length > 0 && data.hits.length === 0) {
            rawHits += response.length;
            rejectedHits += data.rejected;
            throw new Error('provider returned only unusable search results');
          }
          return data;
        },
        {
          key: `normalized\u0000${variant}\u0000${options.limit}`,
          signal: options.signal,
          cacheIf: (data) => data.hits.length > 0,
        },
      );
      const found = sanitized.hits;
      rawHits += found.length + sanitized.rejected;
      rejectedHits += sanitized.rejected;
      successfulResponses += 1;
      const relevant =
        options.filter === 'off'
          ? found
          : found.filter((hit) =>
              (backend.id === 'wikidata' && hit.entityRecord &&
                matchKey(hit.entityRecord.matchedLabel) === matchKey(variant)) ||
                webHitIsRelevant(options.query, variant, hit.title, hit.snippet, hit.url),
            );
      irrelevantHits += found.length - relevant.length;
      const additions: AnnotatedWebResult[] = [];
      if (relevant.length > 0) {
        for (const hit of relevant) {
          const key = canonicalUrl(hit.url);
          if (seenUrls.has(key)) continue;
          seenUrls.add(key);
          additions.push({ ...hit, provider: provider.name, providerId: backend.id });
        }
      }
      hits.push(...additions);
      if (additions.length > 0) options.onHits?.(additions);
      consecutiveNoGain = additions.length ? 0 : consecutiveNoGain + 1;
      if (hits.length >= options.limit || (hits.length >= 3 && consecutiveNoGain >= 2)) break;
    } catch (err) {
      const failure = classifyProviderError(err);
      failureKinds.add(failure.kind);
      if (isAbortError(err) || options.signal?.aborted) {
        skippedForBudget = wasBudgetExhausted();
        if (!skippedForBudget && options.signal?.aborted) {
          errors.push(err instanceof Error ? err.message : String(err));
          break;
        }
        if (skippedForBudget) break;
      }
      errors.push(err instanceof Error ? err.message : String(err));
      // A 403, a 429, or an open breaker will not succeed on the next spelling.
      // Stop here so the token bucket does not spend the shared search budget.
      if (
        failure.kind === 'circuit_open' ||
        failure.kind === 'forbidden' ||
        failure.kind === 'rate_limited'
      ) {
        break;
      }
    }
  }

  const tookMs = Math.round(performance.now() - started);
  const candidates = {
    received: rawHits, valid: rawHits - rejectedHits,
    relevant: rawHits - rejectedHits - irrelevantHits, distinct: hits.length,
  };
  if (skippedForBudget && hits.length === 0) {
    return {
      hits,
      tried,
      diagnostic: {
        id: backend.id,
        label: backend.label,
        status: 'skipped',
        detail: 'search budget exhausted',
        missingEnv: [],
        tookMs,
        resultCount: 0,
        candidates,
      },
    };
  }

  let status: SearchDiagnostic['status'] = 'ok';
  if (errors.length > 0 && successfulResponses === 0) {
    // Only a breaker that was already open (no real attempt this query) is
    // reported as disabled; a breaker tripped by this query's own failures
    // should show what actually went wrong.
    const causes = [...failureKinds].filter((kind) => kind !== 'circuit_open');
    if (causes.length === 0) status = 'disabled';
    else if (causes.length === 1 && causes[0] === 'rate_limited') status = 'rate_limited';
    else status = 'failed';
  } else if (errors.length > 0 && hits.length === 0) {
    // The provider answered at least one variant but every usable attempt failed:
    // the source is up, yet this query got nothing from it.
    status = 'partial';
  }

  const causes = [...failureKinds].filter((kind) => kind !== 'circuit_open');
  const failureText =
    causes.length > 0
      ? causes.map((kind) => failureLabel(kind)).join(', ')
      : failureKinds.has('circuit_open')
        ? failureLabel('circuit_open')
        : 'failed';

  return {
    hits,
    tried,
    diagnostic: {
      id: backend.id,
      label: backend.label,
      status,
      detail:
        errors.length > 0
          ? `${hits.length > 0 ? `${hits.length} relevant` : 'no results'}; retried ${errors.length} failed response${errors.length === 1 ? '' : 's'} (${failureText}: ${errors[errors.length - 1]})`
          : rejectedHits > 0
            ? `${hits.length} relevant; discarded ${rejectedHits} unusable result${rejectedHits === 1 ? '' : 's'}`
            : hits.length > 0
              ? `${hits.length} relevant`
              : rawHits > 0
                ? `no relevant results (${rawHits} candidates received; ${irrelevantHits} rejected by relevance)`
                : 'provider returned no candidates',
      missingEnv: [],
      tookMs,
      resultCount: hits.length,
      candidates,
    },
  };
}
