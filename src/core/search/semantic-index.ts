import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { writeJsonAtomic } from '../fs-atomic.js';
import type { BeaconDocument } from '../types.js';

export interface SemanticModels {
  embed(text: string[], signal: AbortSignal): Promise<number[][]>;
  rerank?(query: string, documents: string[], signal: AbortSignal): Promise<number[]>;
}

export function semanticText(doc: BeaconDocument): string {
  return `${doc.title}\n${doc.body.slice(0, 2400)}`;
}

function contentKey(doc: BeaconDocument): string {
  return createHash('sha256').update(semanticText(doc)).digest('hex');
}

export interface SemanticPersistence {
  file: string;
  modelKey: string;
  onError?: (error: unknown) => void;
}

function unitVector(values: unknown): number[] {
  if (
    !Array.isArray(values) ||
    values.length === 0 ||
    values.length > 4096 ||
    values.some((value) => typeof value !== 'number' || !Number.isFinite(value))
  )
    throw new Error('invalid embedding');
  const norm = Math.hypot(...values);
  if (!Number.isFinite(norm) || norm === 0) throw new Error('invalid embedding norm');
  return values.map((v: number) => v / norm);
}

export class SemanticIndex {
  private readonly vectors = new Map<string, { document: BeaconDocument; vector: number[] }>();
  private indexing?: Promise<void>;
  private dirty = false;
  private writing = Promise.resolve();

  constructor(
    readonly models: SemanticModels,
    private readonly persistence?: SemanticPersistence,
  ) {}

  async load(get: (id: string) => BeaconDocument | undefined): Promise<void> {
    if (!this.persistence) return;
    try {
      const data = JSON.parse(await readFile(this.persistence.file, 'utf8')) as {
        modelKey?: string;
        format?: number;
        entries?: { id: string; content: string; vector: number[] }[];
      };
      if (
        data?.format !== 1 ||
        data.modelKey !== this.persistence.modelKey ||
        !Array.isArray(data.entries)
      )
        return;
      for (const entry of data.entries.slice(0, 10_000)) {
        if (typeof entry?.id !== 'string') continue;
        const document = get(entry.id);
        if (document && contentKey(document) === entry.content) {
          try {
            this.vectors.set(entry.id, { document, vector: unitVector(entry.vector) });
          } catch {
            // A malformed vector can be regenerated independently.
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.persistence.onError?.(error);
    }
  }

  async flush(): Promise<void> {
    const persistence = this.persistence;
    if (!persistence || !this.dirty) return this.writing;
    this.dirty = false;
    const entries = [...this.vectors.values()].map(({ document, vector }) => ({
      id: document.id,
      content: contentKey(document),
      vector,
    }));
    this.writing = this.writing
      .then(() =>
        writeJsonAtomic(persistence.file, {
          format: 1,
          modelKey: persistence.modelKey,
          entries,
        }),
      )
      .catch((error: unknown) => {
        this.dirty = true;
        persistence.onError?.(error);
      });
    await this.writing;
  }

  remove(id: string) {
    if (this.vectors.delete(id)) this.dirty = true;
  }

  clear() {
    if (this.vectors.size) this.dirty = true;
    this.vectors.clear();
  }

  async nearest(
    query: string,
    documents: BeaconDocument[],
    get: (id: string) => BeaconDocument | undefined,
    limit: number,
    signal: AbortSignal,
  ): Promise<string[]> {
    if (!this.indexing && this.vectors.size < 10_000) {
      const missing = documents
        .filter((doc) => this.vectors.get(doc.id)?.document !== doc)
        .slice(0, Math.min(32, 10_000 - this.vectors.size));
      if (missing.length) {
        this.indexing = this.models
          .embed(missing.map(semanticText), signal)
          .then((embeddings) => {
            if (embeddings.length !== missing.length) throw new Error('incomplete embedding batch');
            const normalized = embeddings.map(unitVector);
            for (const [index, doc] of missing.entries()) {
              const vector = normalized[index];
              if (vector && get(doc.id) === doc) {
                this.vectors.set(doc.id, { document: doc, vector });
                this.dirty = true;
              }
            }
            void this.flush();
          })
          .finally(() => {
            this.indexing = undefined;
          });
      }
    }
    const [embeddings] = await Promise.all([this.models.embed([query], signal), this.indexing]);
    const q = unitVector(embeddings[0]);
    const candidates: { id: string; score: number }[] = [];
    for (const doc of documents) {
      const indexed = this.vectors.get(doc.id);
      if (indexed?.document !== doc || get(doc.id) !== doc || indexed.vector.length !== q.length)
        continue;
      const score = indexed.vector.reduce((sum, value, index) => sum + value * (q[index] ?? 0), 0);
      if (score >= 0.35) candidates.push({ id: doc.id, score });
    }
    return candidates
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ id }) => id);
  }
}

export function httpSemanticModels(
  embedUrl: string,
  model: string,
  rerankUrl?: string,
): SemanticModels {
  async function post(url: string, payload: object, signal: AbortSignal): Promise<unknown> {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`semantic model returned HTTP ${response.status}`);
    }
    return response.json();
  }
  return {
    async embed(input, signal) {
      const output = (await post(embedUrl, { model, input }, signal)) as {
        embeddings?: number[][];
      };
      if (!Array.isArray(output?.embeddings)) throw new Error('missing embeddings');
      return output.embeddings;
    },
    ...(rerankUrl && {
      async rerank(query: string, texts: string[], signal: AbortSignal) {
        const output = (await post(rerankUrl, { query, texts }, signal)) as Array<{
          index: number;
          score: number;
        }>;
        if (!Array.isArray(output)) throw new Error('missing reranker scores');
        const scores = Array.from({ length: texts.length }, () => NaN);
        for (const { index, score } of output) {
          if (Number.isInteger(index) && index >= 0 && index < scores.length) scores[index] = score;
        }
        return scores;
      },
    }),
  };
}
