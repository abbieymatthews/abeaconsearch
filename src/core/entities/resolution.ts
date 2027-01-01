import { normalizeWhitespace } from '../text.js';
import type { ProfessionalAttribute } from './types.js';

export function matchKey(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function containsName(value: string, name: string): boolean {
  const key = matchKey(name);
  return key !== '' && ` ${matchKey(value)} `.includes(` ${key} `);
}

// Restrict prose parsing to explicit statements whose grammatical subject is the
// candidate. Publishers, quoted speakers, and other names nearby aren't evidence.
const JOB =
  '(?:software engineer|civil engineer|mechanical engineer|research scientist|computer scientist|data scientist|professor|physicist|historian|archaeologist|agronomist|physician|surgeon|architect|journalist|novelist|composer|carpenter|mathematician|librarian|economist)';
const ROLE = new RegExp(`^(?:is |was )?(?:an? |the )?(${JOB})(?=\\b|,)`, 'i');
const ORG = String.raw`([\p{Lu}\p{N}][\p{L}\p{M}\d'&’-]*(?:\s+(?:of|the|and|for|[\p{Lu}\p{N}][\p{L}\p{M}\d'&’-]*)){1,8})`;
const AFFILIATION = new RegExp(
  `^(?:works?|worked|teaches|taught|researches) (?:at|for) ${ORG}`,
  'u',
);
const PUBLICATION = /^(?:wrote|authored|co-authored|published) ["“]([^"”]{5,160})["”]/u;

export function professionalAttributes(name: string, text: string): ProfessionalAttribute[] {
  const nameKey = matchKey(name);
  if (!nameKey) return [];
  const attributes: ProfessionalAttribute[] = [];
  const seen = new Set<string>();
  const add = (kind: ProfessionalAttribute['kind'], value: string | undefined, passage: string) => {
    if (!value) return;
    const key = `${kind}:${matchKey(value)}`;
    if (seen.has(key)) return;
    seen.add(key);
    attributes.push({ kind, value, passage });
  };
  for (const passage of normalizeWhitespace(text).split(
    /(?<!\b\p{Lu}\.)(?<=[.!?])\s+(?=[\p{Lu}\p{N}])/u,
  )) {
    if (passage.length > 600 || /^[“"‘']/.test(passage)) continue;
    const words = [...passage.matchAll(/[\p{L}\p{M}][\p{L}\p{M}’']*/gu)];
    const nameWords = nameKey.split(' ').length;
    const end = words[nameWords - 1];
    if (!end || matchKey(passage.slice(0, end.index + end[0].length)) !== nameKey) continue;
    const rest = passage.slice(end.index + end[0].length).trim();
    if (
      !/^(?:, |is |was |works? |worked |teaches |taught |researches |wrote |authored |co-authored |published )/.test(
        rest,
      )
    )
      continue;
    const afterName = rest.replace(/^,\s*/, '');
    const role = ROLE.exec(afterName);
    add('occupation', role?.[1], passage);
    const tail = role ? afterName.slice(role[0].length).trim() : afterName;
    add('affiliation', AFFILIATION.exec(tail)?.[1], passage);
    if (role && /^at /.test(tail)) {
      add('affiliation', new RegExp(`^at ${ORG}`, 'u').exec(tail)?.[1], passage);
    }
    add('publication', PUBLICATION.exec(afterName)?.[1], passage);
  }
  return attributes;
}

export interface IdentityObservation {
  name?: string;
  attributes: readonly ProfessionalAttribute[];
}

export const LINK_THRESHOLD = 0.9;

/**
 * Field-wise likelihood ratios (Fellegi–Sunter style) with conservative
 * initial priors. These are model scores, not empirically calibrated probabilities.
 * Name agreement is a blocking condition, never corroboration.
 */
export function identityLinkScore(a: IdentityObservation, b: IdentityObservation): number {
  if (!a.name || !b.name || matchKey(a.name) !== matchKey(b.name)) return 0;
  const compare = (kind: ProfessionalAttribute['kind']): 'agree' | 'disagree' | 'unknown' => {
    const left = a.attributes.filter((attribute) => attribute.kind === kind);
    const right = b.attributes.filter((attribute) => attribute.kind === kind);
    if (!left.length || !right.length) return 'unknown';
    return left.some((l) => right.some((r) => matchKey(l.value) === matchKey(r.value)))
      ? 'agree'
      : 'disagree';
  };
  const occupation = compare('occupation');
  const affiliation = compare('affiliation');
  const publication = compare('publication');
  if (occupation === 'disagree' || affiliation === 'disagree') return 0;
  let odds = 0.05;
  if (occupation === 'agree') odds *= 4;
  if (affiliation === 'agree') odds *= 60;
  if (publication === 'agree') odds *= 240;
  return odds / (1 + odds);
}
