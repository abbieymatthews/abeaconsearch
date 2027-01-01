import { normalizeName, isInitial, nameWords } from './names.js';
import { isIP } from 'node:net';
import { recogniseEntities, type EntityHypothesis } from '../entities/recognition.js';
import { containsName, matchKey } from '../entities/resolution.js';
import type { WebResult } from '../answer/providers/web-search.js';
import { CALCULATION_RE, DOMAIN_RE, NETWORK_QUERY_RE, PLATE_RE } from '../query-patterns.js';
import { isFunctionWord } from './relevance.js';
import { primarySourceHosts, primarySubject } from './primary-source.js';
import type { InvestigationOptions, SearchAction, SearchIntent } from './types.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+?[\d(][\d\s().-]{6,}\d$/;
const USERNAME_RE = /^[@/][A-Za-z0-9._-]{2,32}$/;
const QUESTION_RE =
  /^(who|what|whats|when|where|why|how|is|are|was|were|does|do|did|can|could|should|would|will|which|whom|whose|define|explain|tell)\b/i;
const COMPANY_RE = /\b(inc|llc|ltd|gmbh|corp|corporation|company|plc|limited)\b\.?$/i;
const IMAGE_RE =
  /\b(images?|photos?|pictures?|pics?|wallpapers?|logos?|screenshots?|diagrams?|illustrations?|memes?|gif|gifs|svg|png|jpeg|jpg)\b/i;
const NAVIGATION_RE =
  /^(?:open|go to|visit|navigate to|take me to)\b|\b(?:login|log in|sign in|homepage|official site|official website)\b/i;
const IP_IN_QUERY_RE =
  /(?:\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}\b)/gi;
const LOCATION_RE =
  /\b(near|nearby|nearest|closest|outside|around me|from me|postcode|zip code|postal code|located in|based in)\b/i;
const UK_POSTCODE_RE = /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i;

/** Words that make a short query read as a topic, not a person's name. */
const NOT_A_NAME = new Set([
  'ai',
  'hackbot',
  'chatbot',
  'cybersecurity',
  'software',
  'security',
  'history',
  'technology',
  'hooks',
  'guide',
  'guides',
  'tutorial',
  'tutorials',
  'docs',
  'documentation',
  'api',
  'apis',
  'setup',
  'config',
  'configuration',
  'framework',
  'frameworks',
  'library',
  'libraries',
  'basics',
  'overview',
  'introduction',
  'intro',
  'review',
  'reviews',
  'news',
  'weather',
  'recipe',
  'recipes',
  'search',
  'index',
  'ranking',
  'crawler',
  'server',
  'react',
  'nodejs',
  'node',
  'fastify',
  'typescript',
  'javascript',
  'python',
  'minisearch',
  'beacon',
  'battery',
  'bread',
  'linux',
  'windows',
  'github',
  'http',
  'https',
]);

export function stripQuotes(query: string): string {
  return query
    .trim()
    .replace(/["“”]+/g, '')
    .trim();
}

/** Quoted phrases, preserving their order and without surrounding quote marks. */
export function quotedPhrases(query: string): string[] {
  const phrases: string[] = [];
  const pattern = /"([^"]+)"|“([^”]+)”/g;
  for (const match of query.matchAll(pattern)) {
    const phrase = (match[1] ?? match[2] ?? '').replace(/\s+/g, ' ').trim();
    if (phrase) phrases.push(phrase);
  }
  return phrases;
}

/** Scholarly / archive sources (OpenAlex, arXiv, …) are useful for these queries. */
const SCHOLARLY_RE =
  /\b(arxiv|doi|paper|papers|journal|journals|research|study|studies|pubmed|scholar|citation|citations|thesis|preprint|preprints|meta-?analysis|systematic review|openalex|crossref|pmc|bibliograph)\b/i;

/**
 * Whether the deep keyless tier (OpenAlex, Crossref, arXiv, …) should run on
 * the first wave. Everyday person / company / site lookups stay on the fast
 * tier so slow scholarly APIs do not gate the result list.
 */
export function wantsDeepWebSources(query: string, intent: SearchIntent): boolean {
  if (intent === 'research') return true;
  if (intent === 'person' || intent === 'company' || intent === 'domain' || intent === 'ip') {
    return SCHOLARLY_RE.test(query);
  }
  if (
    intent === 'email' ||
    intent === 'username' ||
    intent === 'phone' ||
    intent === 'location' ||
    intent === 'network' ||
    intent === 'navigation' ||
    intent === 'image'
  ) {
    return false;
  }
  // Ownership questions are DNS/RDAP lookups. Scholarly APIs do not answer them.
  if (/\b(who owns|whois|rdap)\b/i.test(query) && !SCHOLARLY_RE.test(query)) return false;
  return SCHOLARLY_RE.test(query) || intent === 'question' || intent === 'factual';
}

function looksLikePerson(query: string): boolean {
  const words = nameWords(stripQuotes(query));
  if (words.length < 2 || words.length > 6 || words.every(isInitial)) return false;
  if (words.some((word) => /^(?:AI|API|CPU|GPU|VPN|DNS|SQL)$/i.test(word))) return false;
  return words.every((word) => {
    if (isInitial(word)) return true;
    if (!/^[\p{L}][\p{L}\p{M}'’-]+$/u.test(word)) return false;
    const lower = word.toLowerCase();
    return !isFunctionWord(lower) && !NOT_A_NAME.has(lower);
  });
}

/** Classify a search-box query so providers and fallbacks can be chosen without a manual source picker. */
export function detectIntent(raw: string): SearchIntent {
  const q = raw.trim();
  if (!q) return 'general';
  if (PLATE_RE.test(q)) return 'plate';
  if (EMAIL_RE.test(q)) return 'email';
  if (PHONE_RE.test(q)) return 'phone';
  if (USERNAME_RE.test(q)) return 'username';
  if (isIP(q)) return 'ip';
  if ((q.match(IP_IN_QUERY_RE) ?? []).some((match) => isIP(match))) return 'ip';
  if (DOMAIN_RE.test(q)) return 'domain';
  if (CALCULATION_RE.test(q)) return 'calculation';
  if (COMPANY_RE.test(q)) return 'company';
  if (NETWORK_QUERY_RE.test(q)) return 'network';
  if (IMAGE_RE.test(q)) return 'image';
  if (SCHOLARLY_RE.test(q)) return 'research';
  if (q.includes('?') || QUESTION_RE.test(q)) return 'question';
  if (NAVIGATION_RE.test(q)) return 'navigation';
  if (LOCATION_RE.test(q) || UK_POSTCODE_RE.test(q)) return 'location';
  switch (queryEntities(q)[0]?.kind) {
    case 'person': return 'person';
    case 'organisation':
    case 'institution': return 'company';
    case 'location': return 'location';
  }
  return 'general';
}

export function queryEntities(raw: string) {
  if (quotedPhrases(raw).length > 0 && !/^["“][^"“”]+["”]$/.test(raw.trim())) return [];
  const subject = questionCore(stripQuotes(raw)) ?? stripQuotes(raw);
  return recogniseEntities(subject, looksLikePerson(subject));
}

export function describeQuery(raw: string) {
  const normalized = stripQuotes(raw).normalize('NFKC').replace(/\s+/g, ' ');
  return { original: raw, normalized, entities: queryEntities(raw) };
}

const SPELLING_FIXES: Record<string, string> = {
  adress: 'address',
  definately: 'definitely',
  documant: 'document',
  enviroment: 'environment',
  goverment: 'government',
  imge: 'image',
  minisearh: 'minisearch',
  occurence: 'occurrence',
  perfrmance: 'performance',
  recieve: 'receive',
  seach: 'search',
  seperate: 'separate',
  teh: 'the',
  wierd: 'weird',
  wrod: 'word',
};

function correctedToken(token: string): string {
  const match = /^(\W*)([\p{L}-]+)(\W*)$/u.exec(token);
  if (!match) return token;
  const [, leading, word, trailing] = match;
  if (!word) return token;
  const lower = word.toLowerCase();
  const fixed = SPELLING_FIXES[lower];
  if (fixed) return `${leading ?? ''}${fixed}${trailing ?? ''}`;
  if (/iey$/i.test(word) && word.length > 4) {
    return `${leading ?? ''}${word.slice(0, -3)}ey${trailing ?? ''}`;
  }
  if (/ey$/i.test(word) && word.length > 4) {
    return `${leading ?? ''}${word.slice(0, -2)}ie${trailing ?? ''}`;
  }
  return token;
}

/** Light alternate spelling. Returns null when the query does not change. */
export function spellingVariant(raw: string): string | null {
  const plain = stripQuotes(raw);
  const next = plain
    .split(/\s+/)
    .filter(Boolean)
    .map(correctedToken)
    .join(' ');
  if (!next || next.toLowerCase() === plain.toLowerCase()) return null;
  return next;
}

function reorderedName(plain: string): string | null {
  const parts = plain.split(/\s+/).filter(Boolean);
  if (parts.length < 2 || parts.length > 4) return null;
  const last = parts[parts.length - 1];
  if (!last) return null;
  const next = [last, ...parts.slice(0, -1)].join(' ');
  return next.toLowerCase() === plain.toLowerCase() ? null : next;
}

// Remove only a leading request for access. Keep the subject, identifiers and dates intact.
function lookupSubject(plain: string): string | null {
  const subject = plain
    .replace(
      /^(?:(?:where|how) (?:can|could|do) I (?:find|download|get|see|access|listen to)|where can I read|can I download|(?:does|can) anyone (?:have|point me to|know how to)|which (?:archive|library) (?:has|holds)|is there(?: a way to)?)\s+/i,
      '',
    );
  if (subject === plain) return null;
  const focused = subject
    .replace(/^(?:a (?:scan|digitised copy|copy) of )?(?:the |an? )?/i, '')
    .replace(/[?!]+$/, '')
    .trim();
  const terms = focused.split(/\s+/).filter((term) => !isFunctionWord(term));
  return terms.length >= 3 ? focused : null;
}

function questionCore(plain: string): string | null {
  const stripped = plain
    .replace(
      /^(?:what(?:'s| is| are)?|who(?: is| are)?|where(?: is| are)?|when(?: is| are)?|why(?: is| are)?|how (?:do|does|did|can|to)|define|explain|tell me about)\s+/i,
      '',
    )
    .replace(/[?!]+$/g, '')
    .trim();
  return stripped && stripped.toLowerCase() !== plain.toLowerCase() ? stripped : null;
}

function intentExpansion(plain: string, intent: SearchIntent): string | null {
  switch (intent) {
    case 'navigation':
      return /\bofficial (?:site|website)\b/i.test(plain) ? null : `${plain} official website`;
    case 'research':
      return /\b(?:paper|study|evidence|journal|research)\b/i.test(plain)
        ? null
        : `${plain} research paper evidence`;
    case 'image':
      return /\b(?:image|photo|picture|illustration)\b/i.test(plain)
        ? plain
        : `${plain} images`;
    case 'question':
      return questionCore(plain);
    case 'location':
      return /\b(?:map|directions|hours)\b/i.test(plain) ? null : `${plain} map directions hours`;
    default:
      return null;
  }
}

/** A bounded keyword rewrite for verbose requests; keep identifiers and dates. */
export function compactQuery(raw: string): string | null {
  if (quotedPhrases(raw).length > 0) return null;
  const words = raw.match(/[\p{L}\p{N}]+(?:[-'][\p{L}\p{N}]+)*/gu) ?? [];
  const fillers = /^(?:find|show|explain|tell|give|list|please|information|details|sources|research|original|digitised|digitized|discovery|developers)$/i;
  const seen = new Set<string>();
  const content = words.filter((word) => {
    const lower = word.toLowerCase();
    if (seen.has(lower) || isFunctionWord(lower) || fillers.test(word)) return false;
    seen.add(lower);
    return true;
  });
  if (words.length < 6 || content.length < 3) return null;
  const anchors = content.filter((word) => /\d|^[A-Z]{2,}[A-Za-z0-9]*$/.test(word));
  const selected = new Set([...anchors, ...content.filter((word) => !anchors.includes(word)).slice(0, Math.max(0, 6 - anchors.length))]);
  const focused = content.filter((word) => selected.has(word)).join(' ');
  return focused.toLowerCase() !== raw.trim().toLowerCase() ? focused : null;
}

/**
 * Progressive query plan.
 * Person/company: exact quoted name → normalized name → reordered name → spelling variant.
 * Other intents stay on the normalized query, plus a quoted form when it adds something.
 */
export function queryVariants(
  raw: string,
  intent: SearchIntent,
  investigation?: InvestigationOptions,
): string[] {
  const { normalized: plain, entities } = describeQuery(raw);
  const out: string[] = [];
  const push = (value: string) => {
    const next = value.trim();
    if (!next) return;
    if (out.some((existing) => existing.normalize('NFKC').toLowerCase() === next.normalize('NFKC').toLowerCase())) return;
    out.push(next);
  };

  if (
    investigation?.preferPrimarySources ||
    investigation?.seekCounterEvidence ||
    investigation?.searchArchives
  ) {
    push(
      ['person', 'company', 'email', 'username', 'domain', 'ip'].includes(intent)
        ? `"${plain}"`
        : plain,
    );
    if (investigation.preferPrimarySources) {
      push(`${plain} primary source original document official record`);
    }
    if (investigation.seekCounterEvidence) {
      push(`${plain} counterevidence criticism opposing view alternative explanation`);
    }
    if (investigation.searchArchives) {
      push(`${plain} archive historical record Internet Archive Wayback`);
    }
    return out;
  }

  const explicitPhrase = quotedPhrases(raw).length > 0;
  if (explicitPhrase) {
    push(raw.replace(/[“”]/g, '"'));
    push(plain);
  } else if (intent === 'person' || intent === 'company' || entities[0]?.kind === 'product') {
    push(`"${plain}"`);
    push(plain);
    const folded = plain.normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC');
    if (folded !== plain) push(folded);
    if (intent === 'person') {
      const normalized = normalizeName(plain);
      push(normalized);
      push(normalized.replace(/\.(?=\s|$)/gu, ''));
    }
    const reordered = reorderedName(plain);
    if (reordered) push(reordered);
    const spelled = spellingVariant(plain);
    if (spelled) push(spelled);
  } else if (
    intent === 'email' ||
    intent === 'username' ||
    intent === 'phone' ||
    intent === 'domain' ||
    intent === 'ip'
  ) {
    push(`"${plain}"`);
    push(plain);
  } else {
    // Single-attempt archive providers only see the first variant.
    const subject = lookupSubject(plain);
    if (subject) push(subject);
    // Try a focused official-source query before broad search can fill the
    // provider quota with secondary pages.
    const primaryHosts = primarySourceHosts(plain).slice(0, 2);
    for (const host of primaryHosts) {
      push(`${primarySubject(plain)} site:${host}`);
    }
    push(plain);
    const expansion = subject ? null : intentExpansion(plain, intent);
    if (expansion) push(expansion);
    const compact = compactQuery(raw);
    if (compact) push(compact);
    if (plain.split(/\s+/).length > 1) push(`"${plain}"`);
    const spelled = spellingVariant(plain);
    if (spelled) push(spelled);
  }
  return out.slice(0, 4);
}

/** Internal retrieval strategy; never requires a UI mode selector. */
export function wantsLongtailSources(query: string, intent: SearchIntent): boolean {
  if (intent === 'research') return true;
  if (['email', 'phone', 'username', 'ip', 'network', 'location', 'navigation', 'domain'].includes(intent)) return false;
  return /\b(?:ai|software|cybersecurity|hackbot|chatbot|history|historical|archive|forum|community|open.source|evidence|controversy|criticism|debate|research|independent)\b/i.test(query);
}

/** Provider text can suggest a source tier, but never supplies an employer or identity claim. */
export function specialistNeeds(raw: string, intent: SearchIntent, initial: readonly WebResult[], model: readonly EntityHypothesis[] = []) {
  const analysis = describeQuery(raw);
  const singleModelEntity = model.length === 1;
  const best = singleModelEntity ? model[0] : analysis.entities[0];
  const named = ['person', 'company'].includes(intent) ||
    singleModelEntity ||
    (intent === 'general' && best?.kind === 'product') ||
    (intent === 'question' && /^(?:who[ '?]|tell me about )/i.test(raw) && best?.kind === 'person');
  const exactHits = named
    ? initial.filter((hit) => containsName(hit.title, best?.name ?? analysis.normalized))
    : [];
  const subject = best?.name ?? analysis.normalized;
  const scholarly = exactHits.some((hit) =>
    SCHOLARLY_RE.test(hit.snippet ?? '') ||
    /\b(?:professor|physicist|mathematician|historian|scientist|university)\b/i.test(hit.snippet ?? ''),
  );
  const archival = exactHits.some((hit) => /\b(?:archive|historical|manuscript|biography|obituary)\b/i.test(hit.snippet ?? ''));
  return { named, subject, scholarly, archival, kind: best?.kind };
}

export function documentedAliasVariants(subject: string, hits: readonly WebResult[], requestedLanguage?: string): string[] {
  const exact = hits.map((hit) => hit.entityRecord).filter((record) =>
    record && matchKey(record.matchedLabel) === matchKey(subject),
  );
  if (new Set(exact.map((record) => record?.id)).size !== 1) return [];
  const language = requestedLanguage?.toLowerCase().split('-')[0];
  const record = exact[0];
  const names = record?.names ?? [];
  const labels = [...(language ? names.filter((name) => name.language === language).map((name) => name.text) : []),
    record?.label ?? '', ...names.filter((name) => name.language === 'en').map((name) => name.text)];
  const seen = new Set([subject.normalize('NFKC').toLowerCase()]);
  return labels.flatMap((label) => {
    const text = label.trim();
    const key = text.normalize('NFKC').toLowerCase();
    if (seen.has(key) || text.length > 120 || !/^[\p{L}\p{N}\p{M} .’'·・-]+$/u.test(text)) return [];
    seen.add(key);
    return [`"${text}"`];
  }).slice(0, 3);
}

export function buildSearchActions(query: string, intent: SearchIntent): SearchAction[] {
  const plain = stripQuotes(query);
  const actions: SearchAction[] = [];
  if (intent !== 'calculation' && intent !== 'plate') {
    actions.push({ id: 'web', label: 'Search web', query: plain });
  }
  const broader = intent === 'person' || intent === 'company' ? reorderedName(plain) : null;
  if (broader) actions.push({ id: 'broaden', label: 'Broaden search', query: broader });
  const expansion = intentExpansion(plain, intent);
  if (expansion && expansion !== plain) {
    actions.push({ id: 'broaden', label: 'Use a more useful form', query: expansion });
  }
  if (!/^["“]/.test(query.trim()) && plain.split(/\s+/).filter(Boolean).length > 1) {
    actions.push({ id: 'exact', label: 'Exact phrase', query: `"${plain}"` });
  }
  const spelled = spellingVariant(plain);
  if (spelled) actions.push({ id: 'spelling', label: 'Try alternate spelling', query: spelled });
  actions.push({ id: 'add', label: 'Add source URL' });
  return actions;
}

/**
 * Concrete query rewrites for empty / failed searches — shorter, quoted, and
 * alternate spellings the UI can offer without another round-trip.
 */
export function buildQueryRewrites(query: string, intent: SearchIntent): string[] {
  const plain = stripQuotes(query);
  const out: string[] = [];
  const push = (value: string) => {
    const next = value.trim();
    if (!next || next.toLowerCase() === plain.toLowerCase()) return;
    if (out.some((existing) => existing.toLowerCase() === next.toLowerCase())) return;
    out.push(next);
  };

  const words = plain.split(/\s+/).filter(Boolean);
  const compact = compactQuery(query);
  if (compact) push(compact);
  if (words.length > 2) push(words.slice(0, 2).join(' '));
  if (words.length > 1) push(`"${plain}"`);
  const broader = intent === 'person' || intent === 'company' ? reorderedName(plain) : null;
  if (broader) push(broader);
  const expansion = intentExpansion(plain, intent);
  if (expansion) push(expansion);
  const spelled = spellingVariant(plain);
  if (spelled) push(spelled);
  return out.slice(0, 5);
}
