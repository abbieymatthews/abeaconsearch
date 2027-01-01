import { matchKey } from './resolution.js';
import { readBounded } from '../readable.js';

export type EntityKind = 'person' | 'organisation' | 'institution' | 'product' | 'location';

export interface EntityHypothesis {
  kind: EntityKind;
  name: string;
  /** Classification score, not evidence that the entity exists. */
  score: number;
}

// Seed examples train a small local Naive Bayes classifier. Feature-based
// rather than a name lookup, so classification doesn't require a network call.
const examples: Record<EntityKind, readonly string[]> = {
  person: [
    'Émilie du Châtelet',
    'A. P. Rao',
    'Jean-Paul Sartre',
    'Nadia Hernández',
    'Marie Curie',
    'Katherine Johnson',
  ],
  organisation: [
    'Acme Corporation',
    'European Space Agency',
    'Neptune Foundation',
    'Redwood Ltd',
    'World Health Organization',
  ],
  institution: [
    'University of Edinburgh',
    'Queensland Museum',
    'National Library of Spain',
    'Imperial College London',
    'Pasteur Institute',
  ],
  product: [
    'Nikon Z9 camera',
    'Samsung Galaxy S23',
    'iPhone 15 Pro',
    'Pixel 8',
    'Model 3 electric vehicle',
  ],
  location: [
    'Lake Baikal',
    'Mount Fuji',
    'New York City',
    'Great Sandy Desert',
    'Port of Rotterdam',
  ],
};

const markers = {
  organisation:
    /\b(?:inc|llc|ltd|gmbh|corp|corporation|company|plc|limited|foundation|agency|organisation|organization|association)\b/i,
  institution:
    /\b(?:universit\p{L}*|college|institute|institut|museum|museo|musée|library|biblioteca|bibliothèque|academy)\b/iu,
  product: /\b(?:model|iphone|pixel|camera|vehicle|edition|galaxy)\b/i,
  location: /\b(?:lake|mount|city|desert|port|island|river|île|lago)\b/i,
};

function features(raw: string): string[] {
  const words = raw.trim().split(/\s+/);
  return [
    ...Object.entries(markers)
      .filter(([, pattern]) => pattern.test(raw))
      .map(([name]) => name),
    ...(words.some((word) => /^\p{L}\.?$/u.test(word)) ? ['initial'] : []),
    ...(words.some((word) => /[-’']/.test(word)) ? ['name-punctuation'] : []),
    ...(words.some((word) => /\d/.test(word)) ? ['number'] : []),
    ...(words.length === 2 ? ['pair'] : []),
    ...(words.length >= 4 ? ['long'] : []),
  ];
}

const model = (Object.keys(examples) as EntityKind[]).map((kind) => {
  const counts = new Map<string, number>();
  for (const sample of examples[kind]) {
    for (const feature of features(sample)) counts.set(feature, (counts.get(feature) ?? 0) + 1);
  }
  return { kind, counts, size: examples[kind].length };
});

export function recogniseEntities(raw: string, allowPerson: boolean): EntityHypothesis[] {
  const name = raw.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (!name || !matchKey(name) || name.length > 120 || name.split(' ').length > 8) return [];
  const active = features(name);
  const marked = Object.entries(markers).filter(([kind]) => active.includes(kind));
  if (!marked.length && !allowPerson) return [];
  const likelihoods = model.map(({ kind, counts, size }) => ({
    kind,
    value:
      active.reduce(
        (value, feature) => (value * ((counts.get(feature) ?? 0) + 1)) / (size + 2),
        1,
      ) *
      (marked.some(([marker]) => marker === kind) ? 4 : 1) *
      (!marked.length && kind === 'person' ? 3 : 1),
  }));
  const total = likelihoods.reduce((sum, row) => sum + row.value, 0);
  return likelihoods
    .sort((a, b) => b.value - a.value)
    .filter((row, index, ordered) => index === 0 || row.value >= (ordered[0]?.value ?? 1) * 0.35)
    .slice(0, 3)
    .map(({ kind, value }) => ({ kind, name, score: value / total }));
}

/** Grouped Hugging Face token classification. Model output is a routing hint, not evidence. */
export async function recogniseWithModel(
  endpoint: string,
  query: string,
  parent?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<EntityHypothesis[]> {
  if (!query || query.length > 256 || /@|https?:\/\/|\d(?:[\s().-]*\d){7,}/i.test(query)) return [];
  try {
    const deadline = AbortSignal.timeout(650);
    const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ inputs: query, parameters: { aggregation_strategy: 'simple' } }),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return [];
    }
    const results: unknown = JSON.parse(
      (await readBounded(response, 64 * 1024, signal)).toString('utf8'),
    );
    if (!Array.isArray(results)) return [];
    const kinds = new Map<string, EntityKind>([
      ['PER', 'person'],
      ['PERSON', 'person'],
      ['ORG', 'organisation'],
      ['INSTITUTION', 'institution'],
      ['LOC', 'location'],
      ['GPE', 'location'],
      ['PRODUCT', 'product'],
    ]);
    const offsets = Array.from(query);
    return results
      .flatMap(
        (row: { entity_group?: string; start?: number; end?: number; score?: number } | null) => {
          const kind = kinds.get(row?.entity_group ?? '');
          if (
            !kind ||
            typeof row?.start !== 'number' ||
            typeof row.end !== 'number' ||
            !Number.isInteger(row.start) ||
            !Number.isInteger(row.end) ||
            row.start < 0 ||
            row.end <= row.start ||
            row.end > offsets.length ||
            typeof row.score !== 'number' ||
            !Number.isFinite(row.score) ||
            row.score < 0.8 ||
            row.score > 1
          )
            return [];
          const name = offsets.slice(row.start, row.end).join('').trim();
          if (!/^[\p{L}\p{N}\p{M} .’'·・-]{2,120}$/u.test(name)) return [];
          return [
            {
              kind:
                kind === 'organisation' && markers.institution.test(name)
                  ? ('institution' as const)
                  : kind,
              name,
              score: row.score,
            },
          ];
        },
      )
      .sort((a, b) => b.score - a.score)
      .slice(0, 4);
  } catch {
    return [];
  }
}
