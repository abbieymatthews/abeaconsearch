import { createHash } from 'node:crypto';
import { quotedPhrases } from './search/intent.js';
import { highlight, makeSnippet, tokenize } from './text.js';
import type { SearchEngine } from './search-engine.js';
import type { SearchHit, SearchQuery, SearchResponse } from './types.js';

export type RetrievalMode = 'keyword' | 'semantic' | 'hybrid';
type Embed = (text: string) => Promise<number[]>;
type EmbeddingStore = SearchEngine & {
  cachedEmbedding?(docId: string, key: string): number[] | undefined;
  saveEmbedding?(docId: string, key: string, vector: number[]): void;
};
type VectorRow = { key: string; docId: string; text: string; embedding: number[] };
type VectorHit = { document: VectorRow; score: number };
interface VectorApi {
  create(options: { schema: Record<string, string> }): unknown | Promise<unknown>;
  insert(db: unknown, row: VectorRow): string | Promise<string>;
  remove(db: unknown, id: string): unknown | Promise<unknown>;
  search(db: unknown, options: Record<string, unknown>): Promise<{ hits: VectorHit[] }> | { hits: VectorHit[] };
}

// Optional runtime packages are deliberately loaded only on explicit use.
async function optionalImport(name: string): Promise<unknown> {
  return import(name);
}

const MODEL = 'Xenova/all-MiniLM-L6-v2';
const DIMENSIONS = 384;
const MAX_DOCUMENTS = 1000;
const MAX_CHUNKS_PER_DOCUMENT = 32;
const CANDIDATES = 500;

/** Paragraph-friendly approximate word chunks; overlap reduces boundary loss. */
export function chunkText(text: string, size = 150, overlap = 30): string[] {
  if (!Number.isInteger(size) || !Number.isInteger(overlap) || size < 1 || overlap < 0 || overlap >= size) {
    throw new Error('Invalid chunk size or overlap');
  }
  const words = text.trim().split(/\s+/u).filter(Boolean);
  const chunks: string[] = [];
  for (let start = 0; start < words.length; start += size - overlap) {
    chunks.push(words.slice(start, start + size).join(' '));
    if (start + size >= words.length) break;
  }
  return chunks;
}

/** RRF uses ranks rather than incomparable keyword and cosine scores. */
export function reciprocalRankFusion(rankings: readonly (readonly string[])[], k = 60) {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    [...new Set(ranking)].forEach((id, index) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + index + 1));
    });
  }
  return [...scores].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

async function loadEmbedder(): Promise<Embed> {
  const library = (await optionalImport('@huggingface/transformers')) as {
    pipeline(task: string, model: string, options: Record<string, unknown>): Promise<
      (text: string, options: Record<string, unknown>) => Promise<{ data: ArrayLike<number> }>
    >;
  };
  const extractor = await library.pipeline('feature-extraction', MODEL, {
    dtype: 'q8',
    ...(process.env.BEACON_MODEL_CACHE ? { cache_dir: process.env.BEACON_MODEL_CACHE } : {}),
    ...(process.env.BEACON_MODEL_OFFLINE === 'true' ? { local_files_only: true } : {}),
  });
  return async (text) => {
    const result = await extractor(text, { pooling: 'mean', normalize: true });
    const vector = Array.from(result.data);
    if (vector.length !== DIMENSIONS || !vector.every(Number.isFinite)) {
      throw new Error('Invalid embedding output');
    }
    return vector;
  };
}

export class SemanticSearch {
  private pending: Promise<unknown> = Promise.resolve();
  private embedder?: Promise<Embed>;
  private vectorApi?: Promise<VectorApi>;
  private db?: unknown;
  private readonly indexed = new Map<string, { hash: string; ids: string[] }>();

  constructor(
    private readonly engine: EmbeddingStore,
    private readonly loadModel: () => Promise<Embed> = loadEmbedder,
    private readonly loadVectors: () => Promise<VectorApi> = async () =>
      (await optionalImport('@orama/orama')) as VectorApi,
  ) {}

  search(query: SearchQuery, mode: RetrievalMode): Promise<SearchResponse> {
    if (mode === 'keyword' || !query.q.trim() || !query.allowPartialMatch ||
        query.combineWith === 'AND' || quotedPhrases(query.q).length > 0 || query.sort !== 'relevance') {
      return Promise.resolve({ ...this.engine.search(query), retrieval: 'keyword' });
    }
    // Serialize updates and retrieval to avoid duplicate inserts and stale vectors.
    const task = this.pending.then(() => this.run(query, mode));
    this.pending = task.catch(() => undefined);
    return task;
  }

  private async run(query: SearchQuery, mode: RetrievalMode): Promise<SearchResponse> {
    const started = performance.now();
    const docs = this.engine.list();
    const snapshot = new Map(docs.map((doc) => [doc.id, doc]));
    if (docs.length === 0) return { ...this.engine.search(query), retrieval: mode };
    if (docs.length > MAX_DOCUMENTS) throw new Error('Semantic index exceeds the initial 1000-document limit');
    const embed = await (this.embedder ??= this.loadModel().catch((error: unknown) => {
      this.embedder = undefined;
      throw error;
    }));
    const api = await (this.vectorApi ??= this.loadVectors().catch((error: unknown) => {
      this.vectorApi = undefined;
      throw error;
    }));
    if (!this.db) this.db = await api.create({
      schema: { key: 'string', docId: 'string', text: 'string', embedding: 'vector[384]' },
    });
    const db = this.db;
    try {
      const current = new Set(docs.map((doc) => doc.id));
      for (const [id, entry] of this.indexed) {
        if (current.has(id)) continue;
        for (const key of entry.ids) await api.remove(db, key);
        this.indexed.delete(id);
      }
      for (const doc of docs) {
        const hash = createHash('sha256').update(JSON.stringify([doc.title, doc.body, doc.tags])).digest('hex');
        const previous = this.indexed.get(doc.id);
        if (previous?.hash === hash) continue;
        if (previous) {
          for (const key of previous.ids) await api.remove(db, key);
          this.indexed.delete(doc.id);
        }
        const chunks = chunkText(doc.body).slice(0, MAX_CHUNKS_PER_DOCUMENT);
        if (!chunks.length) chunks.push(doc.title);
        const ids: string[] = [];
        for (const [index, text] of chunks.entries()) {
          const key = createHash('sha256').update(JSON.stringify([doc.id, index])).digest('hex');
          const input = doc.title.slice(0, 160) + '\n' + text;
          const cacheKey = createHash('sha256').update(MODEL + ':q8:v1:' + input).digest('hex');
          const cached = this.engine.cachedEmbedding?.(doc.id, cacheKey);
          const embedding = cached ?? await embed(input);
          if (!cached && this.engine.get(doc.id) === doc) {
            this.engine.saveEmbedding?.(doc.id, cacheKey, embedding);
          }
          ids.push(await api.insert(db, { key, docId: doc.id, text, embedding }));
        }
        this.indexed.set(doc.id, { hash, ids });
      }
    } catch (error) {
      // A partial mutation cannot be reused safely.
      this.db = undefined;
      this.indexed.clear();
      throw error;
    }
    const vector = await embed(query.q);
    const vectorResult = await api.search(db, {
      mode: 'vector', vector: { value: vector, property: 'embedding' },
      similarity: 0.35, limit: CANDIDATES, includeVectors: false,
    });
    const matched = new Map<string, VectorHit>();
    for (const item of vectorResult.hits) {
      const id = item.document.docId;
      const doc = this.engine.get(id);
      if (!doc || snapshot.get(id) !== doc) continue;
      if (query.source && doc.source !== query.source) continue;
      if (!query.tags.every((tag) => doc.tags.includes(tag))) continue;
      if (!matched.has(id)) matched.set(id, item);
    }
    const keyword = mode === 'hybrid'
      ? this.engine.search({ ...query, offset: 0, limit: CANDIDATES }).hits
      : [];
    const keywords = new Map(keyword.map((hit) => [hit.id, hit]));
    const ranked = mode === 'hybrid'
      ? reciprocalRankFusion([keyword.map((hit) => hit.id), [...matched.keys()]])
      : [...matched].map(([id, hit]): [string, number] => [id, hit.score]);
    const terms = tokenize(query.q);
    const facets = { tags: {} as Record<string, number>, sources: {} as Record<string, number> };
    const hits: SearchHit[] = [];
    for (const [id, score] of ranked) {
      const doc = this.engine.get(id);
      if (!doc) continue;
      const keywordHit = keywords.get(id);
      const passage = matched.get(id)?.document.text ?? doc.body;
      const hit: SearchHit = {
        id, score: Number(score.toFixed(6)), title: keywordHit?.title ?? highlight(doc.title, terms),
        url: doc.url, tags: doc.tags, source: doc.source,
        snippet: keywordHit?.snippet ?? highlight(makeSnippet(passage, terms), terms),
        terms: keywordHit?.terms ?? terms,
      };
      hits.push(hit);
      for (const tag of doc.tags) facets.tags[tag] = (facets.tags[tag] ?? 0) + 1;
      if (doc.source) facets.sources[doc.source] = (facets.sources[doc.source] ?? 0) + 1;
    }
    return {
      query: query.q.trim(), total: hits.length, limit: query.limit, offset: query.offset,
      tookMs: Math.round(performance.now() - started), hits: hits.slice(query.offset, query.offset + query.limit),
      facets, retrieval: mode,
    };
  }
}
