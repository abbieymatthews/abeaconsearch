import type { AnswerConfig } from '../config.js';
import type { Logger } from '../logger.js';
import { normalizeWhitespace, tokenize } from '../text.js';
import { roundMs } from '../timing.js';
import { detectIntent } from '../search/intent.js';
import { buildPublicEntityGraph } from '../entities/relationships.js';
import type { IdentityCalibration } from '../entities/confidence.js';
import type { EntityRepository } from '../entities/repository.js';
import { deniedAnswerText, evaluateQueryContent, looksLikeModelRefusal } from './content-policy.js';
import { computeConfidence, registrableDomain } from './confidence.js';
import { clusterCandidates, looksLikeIdentityQuery, type EntityCandidate } from './evidence.js';
import {
  queryKeywords,
  scoreSentence,
  selectGroundedClaims,
  splitSentences,
  STOPWORDS,
  weaveExtractive,
  type GroundedClaim,
} from './extract.js';
import {
  createLlmSynthesizers,
  type LlmSynthesizer,
  type SynthesisExtract,
  type SynthesisInput,
} from './providers/llm.js';
import { createWebSearchProviders, type WebSearchProvider } from './providers/web-search.js';
import { gatherSources, type EngineLike, type RetrievedSource } from './retrieval.js';
import type {
  AnswerCandidate,
  AnswerClaim,
  AnswerResponse,
  AnswerSource,
  DeniedCategory,
  Synthesizer,
} from './types.js';

export { type EngineLike } from './retrieval.js';

/** Thrown when too many answer requests are already in flight. */
export class AnswerBusyError extends Error {
  constructor() {
    super('the answer service is busy; try again shortly');
    this.name = 'AnswerBusyError';
  }
}

export interface AnswerServiceDeps {
  engine: EngineLike;
  config: AnswerConfig;
  userAgent: string;
  fetchImpl?: typeof fetch;
  logger?: Logger;
  entityRepository?: EntityRepository;
  identityCalibration?: IdentityCalibration;
  /** Overrides for tests. `null` forces index-only. An array queries those providers together. */
  webSearch?: WebSearchProvider | readonly WebSearchProvider[] | null;
  synthesizers?: LlmSynthesizer[];
  now?: () => Date;
}

export interface AnswerOptions {
  fresh?: boolean;
  signal?: AbortSignal;
  /** Use live web sources only, excluding the local document index. */
  webOnly?: boolean;
  /** When set, cite these URLs instead of retrieving a fresh set of pages. */
  urls?: string[];
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX = 100;
const MAX_CONCURRENT = 4;
/** Legacy non-answer sentinel some older prompts returned — treat as a miss. */
const LLM_SENTINEL = 'the available sources do not answer this question';
const NEGATION_RE =
  /\b(not|never|no longer|isn't|doesn't|didn't|wasn't|weren't|false|denies|denied|disputed|incorrect|debunked)\b/i;
const CONSEQUENTIAL_RE =
  /\b(?:alleg(?:ed|edly|ation)|arrested|charged with|convicted of|accused of|guilty of|committed (?:fraud|murder)|diagnosed with|causes cancer|cures? cancer)\b/i;
const PRIVATE_CONTACT_RE =
  /\b(?:home address|private (?:phone|email)|personal (?:phone number|email address))\b/i;

function contentTokens(text: string): string[] {
  return tokenize(text).filter((t) => t.length > 2 && !STOPWORDS.has(t));
}

function average(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, v) => sum + v, 0) / values.length;
}

interface CacheEntry {
  value: AnswerResponse;
  expires: number;
}

export class AnswerService {
  private readonly deps: AnswerServiceDeps;
  private readonly cache = new Map<string, CacheEntry>();
  private inFlight = 0;

  constructor(deps: AnswerServiceDeps) {
    this.deps = deps;
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** Public capability summary for `/health` (no secrets). */
  get capabilities(): {
    enabled: boolean;
    autoAnswer: boolean;
    webSearch: string | null;
    llm: string[];
  } {
    const webSearch = this.resolveProviders();
    return {
      enabled: this.deps.config.enabled,
      autoAnswer: this.deps.config.autoAnswer,
      webSearch:
        webSearch.length > 0 ? webSearch.map((provider) => provider.name).join(', ') : null,
      llm: this.resolveSynthesizers().map((s) => s.name),
    };
  }

  private resolveProviders(): WebSearchProvider[] {
    const override = this.deps.webSearch;
    if (override === undefined)
      return createWebSearchProviders(this.deps.config, this.deps.fetchImpl);
    if (override === null) return [];
    if (Array.isArray(override)) return [...override];
    return [override as WebSearchProvider];
  }

  private resolveSynthesizers(): LlmSynthesizer[] {
    return this.deps.synthesizers ?? createLlmSynthesizers(this.deps.config, this.deps.fetchImpl);
  }

  async answer(query: string, options: AnswerOptions = {}): Promise<AnswerResponse> {
    const normalized = normalizeWhitespace(query);
    const urls = (options.urls ?? []).map((url) => url.trim()).filter(Boolean);
    const key = `${normalized.toLowerCase()}\nwebOnly:${options.webOnly === true}\n${urls.join('\n')}`;

    if (!options.fresh) {
      const hit = this.cache.get(key);
      if (hit && hit.expires > Date.now()) return { ...hit.value, cached: true };
    }

    if (this.inFlight >= MAX_CONCURRENT) throw new AnswerBusyError();
    this.inFlight += 1;
    const startedAt = performance.now();
    try {
      const response = await this.build(normalized, options, startedAt);
      if (response.entityGraph?.edges.length && this.deps.entityRepository && !options.signal?.aborted) {
        try {
          await this.deps.entityRepository.record(response.entityGraph, options.signal);
        } catch {
          this.deps.logger?.warn('could not persist public entity evidence');
        }
      }
      if (!options.signal?.aborted) this.store(key, response);
      return response;
    } finally {
      this.inFlight -= 1;
    }
  }

  /** Drop cached answers (call when the local index mutates). */
  clearCache(): void {
    this.cache.clear();
  }

  private store(key: string, value: AnswerResponse): void {
    this.cache.set(key, { value, expires: Date.now() + CACHE_TTL_MS });
    while (this.cache.size > CACHE_MAX) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  private async build(
    query: string,
    options: AnswerOptions,
    startedAt: number,
  ): Promise<AnswerResponse> {
    const policy = evaluateQueryContent(query);
    if (!policy.allowed) {
      return this.deniedResponse(query, policy.category, policy.reason, startedAt);
    }

    const warnings: string[] = [];
    const pinned = (options.urls ?? []).map((url) => url.trim()).filter(Boolean);
    const { sources: gathered, warnings: gatherWarnings } = await gatherSources(query, {
      engine: this.deps.engine,
      webSearch: this.resolveProviders().filter((provider) =>
        provider.name !== 'Companies House' || detectIntent(query) === 'company',
      ),
      config: this.deps.config,
      userAgent: this.deps.userAgent,
      fetchImpl: this.deps.fetchImpl,
      logger: this.deps.logger,
      signal: options.signal,
      webOnly: options.webOnly,
      pinUrls: pinned.length > 0 ? pinned : undefined,
    });
    warnings.push(...gatherWarnings);

    // Boilerplate/off-topic/unconfirmed-identity sources never contribute a
    // claim (enforced in selectGroundedClaims) — but every web source is
    // still kept in the response so the reader can see what was found and
    // why it wasn't used. An index source only survives if it was actually
    // grounded, since the local index is usually large and most term matches
    // aren't claim-worthy.
    const preliminary = selectGroundedClaims(query, gathered);
    let grounded = preliminary.filter((claim) => !PRIVATE_CONTACT_RE.test(claim.text) &&
      (!CONSEQUENTIAL_RE.test(claim.text) || this.hasIndependentSupport(claim, gathered)));
    if (grounded.length < preliminary.length) {
      warnings.push('Some passages were excluded because they contained private contact details or consequential assertions without independent corroboration.');
    }
    const groundedIds = new Set(grounded.map((g) => g.sourceId));
    const kept = gathered.filter((s) => s.origin === 'web' || groundedIds.has(s.id));
    const idMap = new Map(kept.map((s, i) => [s.id, i + 1]));
    const retrieved: RetrievedSource[] = kept.map((s, i) => ({ ...s, id: i + 1 }));
    grounded = grounded
      .map((g) => ({ ...g, sourceId: idMap.get(g.sourceId) ?? 0 }))
      .filter((g) => g.sourceId > 0);
    let resolvedEntity: EntityCandidate | undefined;

    const finish = (
      partial: Pick<
        AnswerResponse,
        | 'answer'
        | 'claims'
        | 'confidence'
        | 'confidenceReason'
        | 'synthesizer'
        | 'disclaimer'
        | 'identityConfidence'
        | 'sourceQuality'
        | 'searchGaps'
        | 'abstained'
        | 'distinctDomains'
        | 'missingParts'
      >,
    ): AnswerResponse => {
      const citedIds = new Set(partial.claims.flatMap((c) => c.sourceIds));
      return {
        query,
        sources: retrieved.map((s) => this.toPublicSource(query, s, grounded, citedIds)),
        warnings,
        generatedAt: this.now().toISOString(),
        tookMs: roundMs(startedAt),
        cached: false,
        ...(resolvedEntity ? { entityGraph: this.publicGraph([resolvedEntity], retrieved) } : {}),
        ...partial,
      };
    };

    if (retrieved.length === 0) {
      return finish({
        answer: 'No source was retrieved for this query. Try a broader or differently worded search, or check the source status below.',
        claims: [],
        confidence: 'none',
        confidenceReason: 'no sources could be retrieved from the index or the web',
        synthesizer: 'extractive',
        disclaimer: 'This response is not backed by any source.',
        abstained: true,
        identityConfidence: 0,
        sourceQuality: 0,
        searchGaps: this.buildSearchGaps(retrieved, warnings),
      });
    }

    // --- Identity resolution -------------------------------------------
    // For a person/entity-shaped query, lexical overlap is not identity
    // evidence: "Maiz Gustavo", "Gustavo Angel Maddonni", and a film called
    // "Los Guardianes del Maiz" must never be synthesized into one answer
    // just because they all mention a shared word. Cluster first; only
    // proceed to normal single-entity synthesis when exactly one cluster is
    // an exact name match *and* it actually has something usable to say —
    // zero exact matches, more than one distinct exact match, or a lone
    // exact match too thin to be useful (while other distinct entities were
    // also found) all mean identity isn't confidently resolved, so show the
    // candidates plainly instead of guessing or silently picking one.
    const isIdentityQuery = looksLikeIdentityQuery(query);
    if (isIdentityQuery) {
      const clusters = clusterCandidates(retrieved);
      const exactClusters = clusters.filter((c) => c.matchType === 'exact');
      const exactIsUsable =
        exactClusters.length === 1 &&
        retrieved.some((s) => exactClusters[0]?.sourceIds.includes(s.id) && s.usableForAnswer);
      // A confirmed exact-name match can still have nothing sentence-level
      // "grounded" for the query — e.g. a business page whose body never
      // repeats its own name. That's not the same as having no answer: fall
      // back to the same candidate-style description rather than reporting
      // "the sources do not answer this question" about a page we *know*
      // matches the name.
      const hasGroundedClaim = grounded.some((g) =>
        exactClusters[0]?.sourceIds.includes(g.sourceId),
      );
      if (!exactIsUsable || !hasGroundedClaim) {
        return this.candidatesResponse(query, retrieved, clusters, warnings, startedAt);
      }
      resolvedEntity = exactClusters[0];
    }

    if (resolvedEntity) grounded = grounded.filter((claim) => resolvedEntity?.sourceIds.includes(claim.sourceId));
    const usableRetrieved = retrieved.filter((s) =>
      s.usableForAnswer && (!resolvedEntity || resolvedEntity.sourceIds.includes(s.id)),
    );
    if (grounded.length === 0) {
      const only = retrieved[0];
      const answer =
        retrieved.length === 1 && only
          ? `A ${only.origin === 'web' ? 'web page' : 'local document'} matching "${query}" was found, but it did not contain enough evidence to answer.`
          : `${retrieved.length} sources were found for "${query}", but none contained enough relevant evidence to answer.`;
      return finish({
        answer,
        claims: [],
        confidence: 'none',
        abstained: true,
        confidenceReason: 'no retrieved source contained usable evidence',
        synthesizer: 'extractive',
        disclaimer: 'This response is not backed by any usable source.',
        identityConfidence: isIdentityQuery ? 0 : 1,
        sourceQuality: 0,
        searchGaps: this.buildSearchGaps(retrieved, warnings),
      });
    }

    // --- Weave -------------------------------------------------------------
    const extracts = this.buildExtracts(usableRetrieved, grounded);
    let claims = grounded.map((claim) => ({
      text: weaveExtractive([claim]),
      sourceIds: [claim.sourceId],
      supported: true,
    }));
    let synthesizer: Synthesizer = 'extractive';

    const woven = await this.weaveEvidence(query, extracts, warnings, options.signal);
    if (woven) {
      const verified = this.verify(woven.prose, grounded);
      if (verified.length > 0 && verified.every((claim) => claim.supported)) {
        claims = verified;
        synthesizer = woven.synthesizer;
      } else {
        warnings.push('Generated prose did not match its cited passages; showing source extracts instead.');
      }
    }

    claims = claims.filter((claim) => claim.supported);
    const cleanAnswer = claims.map((c) => c.text).join(' ');
    const citedIds = new Set(claims.flatMap((c) => c.sourceIds));
    const citedSources = retrieved.filter((s) => citedIds.has(s.id));
    const conflicts = this.detectConflicts(grounded);

    // --- Confidence, from diverse, claim-level evidence ---------------------
    const decision = computeConfidence({
      query,
      answerText: cleanAnswer,
      claims,
      sources: retrieved,
      citedSources,
      hasConflicts: conflicts.length > 0,
      sentinelHit: false,
      isIdentityQuery,
    });
    const confidence = decision.confidence;
    const confidenceReason = decision.reason;
    const avgIdentity = resolvedEntity ? this.candidateConfidence(resolvedEntity) : 1;
    const avgSourceQuality = average(citedSources.map((s) => s.sourceQualityScore));

    if (confidence === 'none') {
      return finish({
        answer: cleanAnswer || 'No retrieved source contained enough evidence to answer this question.',
        claims,
        confidence,
        confidenceReason,
        synthesizer,
        disclaimer: 'Only partial source evidence was available for this answer.',
        identityConfidence: avgIdentity,
        sourceQuality: avgSourceQuality,
        searchGaps: [...this.buildSearchGaps(retrieved, warnings), ...conflicts],
        abstained: true,
        missingParts: decision.missingParts,
      });
    }

    const disclaimer =
      confidence === 'high'
        ? undefined
        : this.disclaimerFor(citedSources);

    const searchGaps = this.buildSearchGaps(retrieved, warnings);
    searchGaps.push(
      ...conflicts.map((note) => `${note} Both sides are cited — Abeekay does not pick a winner.`),
    );
    if (decision.missingParts.length > 0) {
      searchGaps.push(
        `The answer does not address: ${decision.missingParts.join(', ')}. Try a more specific query.`,
      );
    }
    if (decision.corroboratedClaims === 0 && confidence !== 'high') {
      searchGaps.push('No independent source currently corroborates these statements.');
    } else if (decision.distinctDomains <= 1 && confidence !== 'high') {
      searchGaps.push('Every cited source is on the same website; corroboration is not independent.');
    }

    return finish({
      answer: cleanAnswer,
      claims,
      confidence,
      confidenceReason,
      synthesizer,
      disclaimer,
      identityConfidence: avgIdentity,
      sourceQuality: avgSourceQuality,
      searchGaps,
      abstained: decision.abstained,
      distinctDomains: decision.distinctDomains,
      missingParts: decision.missingParts,
    });
  }

  /**
   * An identity-shaped query where the sources don't converge on one
   * confirmed match: list each candidate entity separately rather than
   * guessing which (if any) is the right one. Deterministic, not
   * LLM-generated — the exact behaviour the reader needs here (never merge,
   * never invent a connection) is safer guaranteed in code than hoped for
   * from a prompt.
   */
  private candidatesResponse(
    query: string,
    retrieved: RetrievedSource[],
    clusters: EntityCandidate[],
    warnings: string[],
    startedAt: number,
  ): AnswerResponse {
    const byId = new Map(retrieved.map((s) => [s.id, s]));
    // A source is only "used" if its text actually grounded part of a
    // candidate's summary — being merely acknowledged ("this page exists but
    // says nothing useful") does not count as evidence having been used.
    const citedIds = new Set<number>();
    const candidates: AnswerCandidate[] = clusters.map((cluster) => {
      const members = cluster.sourceIds
        .map((id) => byId.get(id))
        .filter((s): s is RetrievedSource => Boolean(s));
      const best = members.reduce(
        (a, b) => (b.contentQualityScore > a.contentQualityScore ? b : a),
        members[0] as RetrievedSource,
      );
      const cites = cluster.sourceIds.map((id) => `[${id}]`).join('');

      let summary: string;
      if (cluster.matchType === 'exact') {
        if (best.isBoilerplate) {
          summary = `A page titled "${cluster.label}" was found, but the retrieved content is mostly navigation/interface text and does not provide enough information to identify the person or establish useful facts. ${cites}`;
        } else {
          summary = `A page matching "${cluster.label}" was found. ${this.bestSentenceFor(query, best)} [${best.id}]`;
          citedIds.add(best.id);
        }
      } else if (cluster.matchType === 'different') {
        summary = `"${cluster.label}" appears to be a different entity than the one searched for. ${cites}`;
      } else if (cluster.matchType === 'topical') {
        summary = `"${cluster.label}" is topically related but is not evidence about the person or entity searched for. ${cites}`;
      } else {
        summary = `"${cluster.label}" shares some words with the query but does not establish identity. ${cites}`;
      }
      return {
        entityId: cluster.entityId,
        identityConfidence: this.candidateConfidence(cluster),
        label: cluster.label,
        matchType: cluster.matchType,
        sourceIds: cluster.sourceIds,
        summary: summary.trim(),
      };
    });

    const exactCount = candidates.filter((c) => c.matchType === 'exact').length;
    const answer =
      exactCount > 1
        ? `More than one candidate matches the exact name "${query}". The sources do not establish that all candidates refer to the same subject.`
        : `The retrieved sources do not appear to describe one clearly identifiable match for "${query}". ${candidates.length} possible candidate${candidates.length === 1 ? '' : 's'} ${candidates.length === 1 ? 'was' : 'were'} found instead.`;

    const identityConfidence = Math.min(
      0.3,
      Math.max(0, ...clusters.map((cluster) => cluster.identityConfidence)),
    );

    return {
      query,
      answer,
      claims: [],
      candidates,
      entityGraph: this.publicGraph(clusters, retrieved),
      sources: retrieved.map((s) => this.toPublicSource(query, s, [], citedIds)),
      confidence: 'none',
      confidenceReason: 'no single source establishes a confirmed identity match',
      identityConfidence,
      sourceQuality: average(retrieved.map((s) => s.sourceQualityScore)),
      synthesizer: 'extractive',
      disclaimer:
        'None of the candidates below is confirmed as the person or entity you searched for — review the sources yourself before relying on any of them.',
      warnings,
      searchGaps: this.buildSearchGaps(retrieved, warnings, true),
      generatedAt: this.now().toISOString(),
      tookMs: roundMs(startedAt),
      cached: false,
      abstained: true,
    };
  }

  /**
   * The single best query-matching sentence in a source's text, for a
   * one-line candidate summary. When identity was already confirmed via the
   * title (an exact name match) rather than the body text, no sentence may
   * mention the query terms at all — that's not the same as having nothing
   * to say, so this still falls back to the source's first real sentence
   * rather than reporting a non-answer about a page that *does* match.
   */
  private bestSentenceFor(query: string, source: RetrievedSource): string {
    const terms = queryKeywords(query);
    const sentences = splitSentences(source.text).filter((text) =>
      !CONSEQUENTIAL_RE.test(text) && !PRIVATE_CONTACT_RE.test(text),
    );
    let best: { text: string; score: number } | undefined;
    for (const text of sentences) {
      const score = scoreSentence(text, terms, 1);
      if (!best || score > best.score) best = { text, score };
    }

    const chosen = best && best.score > 0 ? best.text : sentences[0];
    return chosen
      ? chosen.replace(/[.!?]+$/, '') + '.'
      : 'No further detail could be reliably extracted.';
  }

  private publicGraph(candidates: EntityCandidate[], sources: RetrievedSource[]) {
    const publicIds = new Set(sources.filter((source) =>
      source.live && source.origin === 'web' && !this.deps.config.allowPrivateHosts,
    ).map((source) => source.id));
    return buildPublicEntityGraph(candidates.map((candidate) => ({
      ...candidate,
      attributes: candidate.attributes.filter((attribute) => publicIds.has(attribute.sourceId)),
    })));
  }

  private candidateConfidence(candidate: EntityCandidate): number {
    return candidate.sourceIds.length > 1
      ? this.deps.identityCalibration?.estimate(candidate.identityConfidence) ?? candidate.identityConfidence
      : candidate.identityConfidence;
  }

  private hasIndependentSupport(claim: GroundedClaim, sources: RetrievedSource[]): boolean {
    const citing = sources.find((source) => source.id === claim.sourceId);
    const domain = registrableDomain(citing?.url);
    if (!citing || !domain || !['official', 'established'].includes(citing.trust) ||
      citing.entityMatchType !== 'n/a') return false;
    const fingerprint = (text: string) => normalizeWhitespace(text).toLowerCase();
    return sources.some((source) => {
      const otherDomain = registrableDomain(source.url);
      return source.id !== claim.sourceId && Boolean(otherDomain) && otherDomain !== domain &&
        source.usableForAnswer && ['official', 'established'].includes(source.trust) &&
        fingerprint(source.text) !== fingerprint(citing.text) &&
        splitSentences(source.text).some((passage) => fingerprint(passage) === fingerprint(claim.text));
    });
  }

  /** Deterministic list of what's missing/uncertain — never LLM-generated, so it's always accurate. */
  private buildSearchGaps(
    retrieved: RetrievedSource[],
    warnings: string[],
    isCandidatesCase = false,
  ): string[] {
    const gaps: string[] = [];
    const unreachable = warnings.find((w) => w.includes('could not be fetched or read'));
    if (unreachable) gaps.push(unreachable);
    if (!isCandidatesCase) {
      const excluded = retrieved.filter((s) => !s.usableForAnswer).length;
      if (excluded > 0) {
        gaps.push(
          `${excluded} retrieved source${excluded === 1 ? '' : 's'} ${excluded === 1 ? 'was' : 'were'} found but not usable as evidence (navigation/boilerplate text, off-topic, or an unconfirmed identity match).`,
        );
      }
    }
    return gaps;
  }

  /**
   * Flags a *possible* disagreement between two grounded claims from
   * different sources: heavy topical overlap plus one asymmetric negation
   * marker ("X is not Y" vs "X is Y"). Deliberately conservative — this is a
   * heuristic, not real fact-checking, so it only fires on a fairly strong
   * signal rather than trying to catch every real disagreement.
   */
  private detectConflicts(grounded: GroundedClaim[]): string[] {
    const notes = new Set<string>();
    for (let i = 0; i < grounded.length; i++) {
      for (let j = i + 1; j < grounded.length; j++) {
        const a = grounded[i];
        const b = grounded[j];
        if (!a || !b || a.sourceId === b.sourceId) continue;
        const at = new Set(contentTokens(a.text));
        const bt = new Set(contentTokens(b.text));
        if (at.size === 0 || bt.size === 0) continue;
        let shared = 0;
        for (const t of at) if (bt.has(t)) shared += 1;
        const overlap = shared / Math.min(at.size, bt.size);
        if (overlap < 0.5) continue;
        if (NEGATION_RE.test(a.text) !== NEGATION_RE.test(b.text)) {
          notes.add(
            `Sources [${a.sourceId}] and [${b.sourceId}] appear to disagree on a related point.`,
          );
        }
      }
    }
    return [...notes];
  }

  /** Narrow deny-list response — the only path that withholds an answer. */
  private deniedResponse(
    query: string,
    category: DeniedCategory,
    reason: string,
    startedAt: number,
  ): AnswerResponse {
    return {
      query,
      answer: deniedAnswerText(category),
      claims: [],
      sources: [],
      confidence: 'none',
      confidenceReason: reason,
      identityConfidence: 0,
      sourceQuality: 0,
      synthesizer: 'extractive',
      disclaimer: reason,
      warnings: [],
      searchGaps: [],
      generatedAt: this.now().toISOString(),
      tookMs: roundMs(startedAt),
      cached: false,
      denied: true,
      denyCategory: category,
    };
  }

  private async weaveEvidence(
    query: string,
    extracts: SynthesisExtract[],
    warnings: string[],
    signal?: AbortSignal,
  ): Promise<{ prose: string; synthesizer: Synthesizer } | null> {
    const input: SynthesisInput = { query, extracts };
    for (const llm of this.resolveSynthesizers()) {
      try {
        const prose = await llm.weave(input, signal);
        if (
          !prose.trim() ||
          prose.toLowerCase().replace(/[.\s]+$/, '') === LLM_SENTINEL ||
          looksLikeModelRefusal(prose)
        ) {
          warnings.push(`${llm.name} returned a non-answer; trying next synthesizer if any`);
          continue;
        }
        return { prose, synthesizer: llm.kind };
      } catch (error) {
        warnings.push(
          `${llm.name} synthesis failed (${error instanceof Error ? error.message : String(error)}); trying next synthesizer if any`,
        );
      }
    }
    return null;
  }

  private buildExtracts(sources: RetrievedSource[], grounded: GroundedClaim[]): SynthesisExtract[] {
    return sources.flatMap((s) => {
      const own = grounded.filter((g) => g.sourceId === s.id).map((g) => g.text);
      return own.length
        ? [{ id: s.id, source: `${s.trust} · ${s.domain ?? s.origin}`, text: own.join(' ') }]
        : [];
    });
  }

  private verify(prose: string, grounded: GroundedClaim[]): AnswerClaim[] {
    const key = (text: string) => normalizeWhitespace(text).replace(/[.!?]+$/, '');
    return splitSentences(prose).map((raw) => {
      const ids = [...new Set([...raw.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])))];
      const text = key(raw.replace(/\s*\[\d+\]/g, ''));
      const supported = ids.length > 0 && ids.every((id) =>
        grounded.some((claim) => claim.sourceId === id && key(claim.text) === text),
      );
      return {
        text: supported ? `${text} ${ids.map((id) => `[${id}]`).join('')}.` : text,
        sourceIds: supported ? ids : [],
        supported,
      };
    });
  }

  private disclaimerFor(sources: RetrievedSource[]): string {
    const tiers = new Map<string, number>();
    for (const s of sources) tiers.set(s.trust, (tiers.get(s.trust) ?? 0) + 1);
    const mix = [...tiers.entries()].map(([tier, n]) => `${n} ${tier}`).join(', ') || 'no sources';
    return `Based on ${sources.length} source${sources.length === 1 ? '' : 's'} (${mix}). Check the cited sources before relying on this.`;
  }

  private toPublicSource(
    query: string,
    source: RetrievedSource,
    grounded: GroundedClaim[],
    citedIds: Set<number>,
  ): AnswerSource {
    const own = grounded.filter((g) => g.sourceId === source.id).map((g) => g.text);
    const quote =
      own[0] ??
      (source.usableForAnswer
        ? this.bestSentenceFor(query, source)
        : `${source.reason.charAt(0).toUpperCase()}${source.reason.slice(1)}.`);
    return {
      id: source.id,
      title: source.title,
      url: source.url,
      origin: source.origin,
      domain: source.domain,
      trust: source.trust,
      trustReason: source.trustReason,
      retrievedAt: source.retrievedAt,
      publishedAt: source.publishedAt,
      live: source.live,
      quote,
      usedInAnswer: citedIds.has(source.id),
      matchType: source.entityMatchType,
    };
  }
}
