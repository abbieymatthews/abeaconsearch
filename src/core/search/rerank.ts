import { hasName } from './names.js';
import {
  classifySourceType,
  isIndieDomain,
  isSeoMegaDomain,
  type SourceType,
} from './source-type.js';
import type { DisplayHit, RankingFeatures, SearchIntent, SearchMode } from './types.js';
import { tokenize } from '../text.js';
import { isPrimarySource } from './primary-source.js';
import { containsName } from '../entities/resolution.js';
import { significantTokens } from './relevance.js';

export interface RankableHit {
  hit: DisplayHit;
  plainTitle: string;
  domain?: string;
  /** ISO date when known (index updatedAt, archive capture year, etc.). */
  publishedAt?: string;
  semanticRelevance?: number;
  corroboration?: number;
}

export interface RerankedHit extends RankableHit {
  hit: DisplayHit & {
    sourceType: SourceType;
    rankReasons: string[];
    score: number;
  };
}

function yearOf(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const match = /^(\d{4})/.exec(value);
  if (!match?.[1]) return undefined;
  const year = Number(match[1]);
  return Number.isFinite(year) && year >= 1990 && year <= 2100 ? year : undefined;
}

function ageBonus(
  publishedAt: string | undefined,
  nowYear: number,
): { bonus: number; reason?: string } {
  const year = yearOf(publishedAt);
  if (year == null) return { bonus: 0 };
  const age = nowYear - year;
  if (age >= 10) return { bonus: 0.85, reason: `older page (${year}) boosted` };
  if (age >= 5) return { bonus: 0.45, reason: `older page (${year}) boosted` };
  if (age >= 2) return { bonus: 0.15, reason: `established page (${year})` };
  return { bonus: 0 };
}

const RECENCY_QUERY_RE =
  /\b(today|latest|breaking|live now|recent|current|updated|update|news|score|weather|stock price)\b/i;

function freshnessBonus(
  publishedAt: string | undefined,
  query: string,
  intent: SearchIntent,
  now: Date,
): { bonus: number; reason?: string } {
  const currentYearMention = /\b(20\d{2})\b/.exec(query);
  const mentionsCurrentYear =
    intent === 'question' &&
    currentYearMention != null &&
    Number(currentYearMention[1]) >= now.getUTCFullYear() - 1;
  if (!publishedAt || (!RECENCY_QUERY_RE.test(query) && !mentionsCurrentYear)) {
    return { bonus: 0 };
  }
  const published = new Date(publishedAt);
  const ageMs = now.getTime() - published.getTime();
  if (!Number.isFinite(ageMs)) return { bonus: 0 };
  if (ageMs < 0) return { bonus: -0.1, reason: 'future-dated source' };
  const days = ageMs / 86_400_000;
  if (days <= 2) return { bonus: 1.1, reason: 'very recent source' };
  if (days <= 7) return { bonus: 0.8, reason: 'recent source' };
  if (days <= 30) return { bonus: 0.45, reason: 'recent source' };
  if (days <= 90) return { bonus: 0.15, reason: 'relatively recent source' };
  if (days >= 365) return { bonus: -0.2, reason: 'stale for a time-sensitive query' };
  return { bonus: 0 };
}

function typeBonus(type: SourceType): { bonus: number; reason: string } {
  switch (type) {
    case 'official':
      return { bonus: 1.6, reason: 'official / primary source' };
    case 'academic':
      return { bonus: 1.35, reason: 'academic / primary document' };
    case 'archive':
      return { bonus: 0.9, reason: 'archive capture' };
    case 'forum':
      return { bonus: 0.55, reason: 'forum / community discussion' };
    case 'blog':
      return { bonus: 0.35, reason: 'independent / blog source' };
    case 'news':
      return { bonus: 0.05, reason: 'news source' };
  }
}

const WEIGHTS: Record<keyof RankingFeatures, number> = {
  entityMatch: 0.30,
  semanticRelevance: 0.25,
  exactKeyword: 0.15,
  authority: 0.10,
  corroboration: 0.10,
  contentQuality: 0.05,
  freshness: 0.05,
};

function weightedScore(features: RankingFeatures): number {
  let total = 0;
  let weight = 0;
  for (const key of Object.keys(WEIGHTS) as Array<keyof RankingFeatures>) {
    const value = features[key];
    if (value === undefined || !Number.isFinite(value)) continue;
    total += WEIGHTS[key] * Math.max(0, Math.min(1, value));
    weight += WEIGHTS[key];
  }
  return weight > 0 ? total / weight : 0;
}

/**
 * Rank only on observable features. Missing semantic similarity and
 * corroboration are not inferred from provider repetition or publisher size.
 */
export function rerankHits(
  items: RankableHit[],
  query: string,
  options: { now?: Date; mode?: SearchMode; intent?: SearchIntent } = {},
): RerankedHit[] {
  const now = options.now ?? new Date();
  const mode = options.mode ?? 'deep';
  const terms = significantTokens(query);
  const entityQuery = options.intent === 'person' || options.intent === 'company';
  const ranked: RerankedHit[] = items.map((item) => {
    const sourceType = classifySourceType({
      url: item.hit.url,
      domain: item.domain ?? item.hit.domain,
      provider: item.hit.provider,
    });
    const reasons: string[] = [];
    const snippet = item.hit.snippet.replace(/<[^>]+>/g, ' ');
    const tokens = tokenize(`${item.plainTitle} ${snippet}`);
    const titleTokens = new Set(tokenize(item.plainTitle));
    const all = new Set(tokens);
    const exact = terms.length ? terms.reduce((sum, term) =>
      sum + (titleTokens.has(term) ? 1 : all.has(term) ? 0.6 : 0), 0) / terms.length : 0;
    const nameInTitle = entityQuery && (containsName(item.plainTitle, query) || hasName(query, item.plainTitle));
    if (nameInTitle) reasons.push('full name in title');
    const features: RankingFeatures = {
      entityMatch: entityQuery ? (nameInTitle ? 1 : containsName(snippet, query) || hasName(query, snippet) ? 0.65 : 0) : undefined,
      semanticRelevance: item.semanticRelevance,
      exactKeyword: exact * 0.75 + Math.min(1, Math.max(0, item.hit.score) / 9) * 0.25,
      corroboration: item.corroboration,
      contentQuality: snippet.length > 0 ? Math.min(0.95, 0.45 + new Set(tokenize(snippet)).size / 60) : undefined,
    };

    const domain = item.domain ?? item.hit.domain;
    const primary = isPrimarySource(query, item.hit.url);
    let firstParty = primary;
    // A brand/organisation homepage should not lose to papers mentioning its name.
    const name = query.trim().toLowerCase().replace(/\s+(?:official website|official site|homepage)$/, '');
    if (/^[a-z0-9-]{2,40}$/.test(name) && item.hit.url && tokenize(item.plainTitle).includes(name)) {
      try {
        const url = new URL(item.hit.url);
        const host = url.hostname.toLowerCase().replace(/^www\./, '');
        const suffix = host.slice(name.length + 1);
        if (host.startsWith(`${name}.`) && /^(?:com|org|net|gov|edu|io|au|uk|[a-z]{2}|(?:com|org|gov|edu|co)\.[a-z]{2})$/.test(suffix) && url.pathname === '/' && !url.search) {
          firstParty = true;
          reasons.push('homepage domain matches the search term');
        }
      } catch {
        // A malformed URL is never homepage evidence.
      }
    }
    if (primary) {
      reasons.push('first-party documentation or standard for this query');
    }
    if (firstParty) features.authority = 1;
    let penalty = 0;
    if (mode === 'deep') {
      const typed = typeBonus(sourceType);
      features.authority ??= 0.25 + typed.bonus / 2.4;
      reasons.push(typed.reason);
      if (isIndieDomain(domain)) {
        reasons.push('small / independent domain');
      }
      if (isSeoMegaDomain(domain)) {
        penalty += 0.12;
        reasons.push('large SEO site demoted');
      }
    }
    const repeated = terms.length > 0 && tokens.length >= 12 &&
      terms.some((term) => tokens.filter((token) => token === term).length >= Math.max(6, tokens.length * 0.3));
    if (repeated) {
      penalty += 0.15;
      reasons.push('repetitive keyword stuffing demoted');
    }

    const freshness = freshnessBonus(
      item.publishedAt ?? item.hit.updatedAt,
      query,
      options.intent ?? 'general',
      now,
    );
    if (freshness.reason) reasons.push(freshness.reason);
    if (RECENCY_QUERY_RE.test(query) || freshness.reason) {
      features.freshness = (Math.max(-0.2, Math.min(1.1, freshness.bonus)) + 0.2) / 1.3;
    }

    if (mode === 'deep' && !freshness.reason && !RECENCY_QUERY_RE.test(query) && !primary) {
      const age = ageBonus(item.publishedAt ?? item.hit.updatedAt, now.getUTCFullYear());
      if (age.bonus) features.freshness = Math.min(1, age.bonus);
      if (age.reason) reasons.push(age.reason);
    }

    const score = weightedScore(features) + (firstParty ? 0.35 : 0) - penalty;
    const nextHit: DisplayHit & { sourceType: SourceType; rankReasons: string[]; score: number } = {
      ...item.hit,
      sourceType,
      rankReasons: reasons,
      rankFeatures: features,
      score: Number(score.toFixed(4)),
    };
    return {
      ...item,
      hit: nextHit,
    };
  });

  ranked.sort((a, b) => b.hit.score - a.hit.score);
  return ranked;
}

/**
 * Interleave score-ordered results by domain while preserving each domain's
 * internal order. This reduces repeated-domain clusters without duplicating
 * URL-title deduplication.
 */
export function diversifyByDomain<T extends { domain?: string }>(items: T[]): T[] {
  const buckets = new Map<string, T[]>();
  const unscoped: T[] = [];
  for (const item of items) {
    if (!item.domain) {
      unscoped.push(item);
      continue;
    }
    const key = item.domain.toLowerCase();
    const bucket = buckets.get(key) ?? [];
    bucket.push(item);
    buckets.set(key, bucket);
  }

  const ordered: T[] = [];
  const queue = [...buckets.values()];
  if (unscoped.length > 0) queue.push(unscoped);
  while (queue.some((bucket) => bucket.length > 0)) {
    for (const bucket of queue) {
      const next = bucket.shift();
      if (next) ordered.push(next);
    }
  }
  return ordered;
}
