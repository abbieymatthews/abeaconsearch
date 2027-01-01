import { tokenize } from '../text.js';

export function normalizeName(value: string): string {
  return value.normalize('NFC').replace(/[’ʼ]/gu, "'").replace(/[‐‑]/gu, '-')
    .replace(/(\p{L})\.(?=\p{L}\.)/gu, '$1. ').trim().replace(/\s+/gu, ' ');
}

export function nameWords(value: string): string[] {
  return normalizeName(value).split(' ');
}

export function hasName(value: string, field: string): boolean {
  const terms = tokenize(normalizeName(value));
  const words = tokenize(normalizeName(field));
  return terms.length > 0 && words.some((_, index) =>
    terms.every((term, offset) => words[index + offset] === term));
}

export function isInitial(word: string): boolean {
  return /^\p{L}\.$/u.test(word);
}
