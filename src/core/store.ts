import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomic } from './fs-atomic.js';
import type { Logger } from './logger.js';
import { SearchEngine, type IndexMutation } from './search-engine.js';
import { SqliteIndexStore } from './sqlite-store.js';
import type { BeaconDocument, IndexSnapshot, SearchQuery, SearchResponse, SearchHit } from './types.js';
import { highlight, makeSnippet, tokenize } from './text.js';
import { quotedPhrases } from './search/intent.js';

export interface PersistentEngineOptions {
  indexFile: string;
  debounceMs?: number;
  logger?: Logger;
  /** Extra listener fired whenever the in-memory index mutates. */
  onIndexChange?: () => void;
}

function isSnapshot(value: unknown): value is IndexSnapshot {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { version?: unknown }).version === 1 &&
    Array.isArray((value as { documents?: unknown }).documents)
  );
}

function coerceDocument(raw: unknown): BeaconDocument | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.title !== 'string') return null;
  const now = new Date().toISOString();
  return {
    id: r.id,
    title: r.title,
    body: typeof r.body === 'string' ? r.body : '',
    url: typeof r.url === 'string' ? r.url : undefined,
    tags: Array.isArray(r.tags) ? r.tags.filter((t): t is string => typeof t === 'string') : [],
    source: typeof r.source === 'string' ? r.source : undefined,
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : now,
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : now,
  };
}

/**
 * A {@link SearchEngine} that loads from and transparently persists to a JSON
 * snapshot file. Writes are debounced and atomic (write-temp-then-rename).
 */
export class PersistentEngine extends SearchEngine {
  private readonly indexFile: string;
  private readonly debounceMs: number;
  private readonly logger?: Logger;
  private readonly onIndexChange?: () => void;
  private timer: NodeJS.Timeout | null = null;
  private writing: Promise<void> = Promise.resolve();
  private dirty = false;
  private sqlite?: SqliteIndexStore;
  private restoring = false;
  private readonly sqlitePath?: string;
  /** Last persist failure message, cleared on a successful write. */
  lastPersistError: string | null = null;

  constructor(options: PersistentEngineOptions) {
    super({
      onChange: (mutation) => {
        if (this.restoring) return;
        if (this.sqlite) this.persistMutation(mutation);
        else this.scheduleSave();
        this.onIndexChange?.();
      },
    });
    this.indexFile = path.resolve(options.indexFile);
    const sqlitePath = process.env.BEACON_SQLITE_PATH || process.env.SQLITE_PATH;
    this.sqlitePath = sqlitePath?.trim() ? path.resolve(sqlitePath) : undefined;
    this.debounceMs = options.debounceMs ?? 750;
    this.logger = options.logger;
    this.onIndexChange = options.onIndexChange;
  }

  async load(): Promise<void> {
    if (!this.sqlitePath) return this.loadJson();
    if (this.sqlite) throw new Error('SQLite index already loaded');
    if (this.sqlitePath === this.indexFile) throw new Error('SQLite path must differ from the JSON snapshot');
    const database = new SqliteIndexStore(this.sqlitePath);
    this.restoring = true;
    try {
      if (database.initialized) {
        super.replaceAll(database.documents());
      } else {
        // First migration retains the original JSON snapshot unchanged.
        await this.loadJson();
        database.apply({ kind: 'replace', documents: this.toSnapshot().documents });
      }
      this.sqlite = database;
      this.dirty = false;
      this.lastPersistedAt = database.lastSaved;
      this.lastPersistError = null;
    } catch (error) {
      database.close();
      throw error;
    } finally {
      this.restoring = false;
    }
  }

  private persistMutation(mutation: IndexMutation): void {
    const database = this.sqlite!;
    try {
      this.lastPersistedAt = database.apply(mutation);
      this.lastPersistError = null;
    } catch (error) {
      this.lastPersistError = error instanceof Error ? error.message : String(error);
      this.restoring = true;
      try {
        super.replaceAll(database.documents());
      } finally {
        this.restoring = false;
      }
      throw error;
    }
  }

  /** Available only on the optional SQLite backend. */
  sqliteKeywordIds(query: string, limit?: number): string[] | undefined {
    return this.sqlite?.keywordIds(query, limit);
  }

  /** Explicit FTS5 retrieval. Legacy fuzzy/strict keyword mode is unchanged. */
  searchFts(query: SearchQuery): SearchResponse | undefined {
    if (!this.sqlite) return undefined;
    if (!query.q.trim() || query.sort !== 'relevance' || query.combineWith === 'AND' ||
        !query.allowPartialMatch || quotedPhrases(query.q).length) {
      return { ...this.search(query), retrieval: 'keyword' };
    }
    const started = performance.now();
    const terms = tokenize(query.q);
    const facets = { tags: {} as Record<string, number>, sources: {} as Record<string, number> };
    const hits: SearchHit[] = [];
    for (const [index, id] of this.sqlite.keywordIds(query.q, 500).entries()) {
      const doc = this.get(id);
      if (!doc || (query.source && doc.source !== query.source) ||
          !query.tags.every((tag) => doc.tags.includes(tag))) continue;
      hits.push({
        id, title: highlight(doc.title, terms), snippet: highlight(makeSnippet(doc.body, terms), terms),
        url: doc.url, tags: doc.tags, source: doc.source, terms,
        score: Number((1 / (index + 1)).toFixed(6)),
      });
      for (const tag of doc.tags) facets.tags[tag] = (facets.tags[tag] ?? 0) + 1;
      if (doc.source) facets.sources[doc.source] = (facets.sources[doc.source] ?? 0) + 1;
    }
    return {
      query: query.q.trim(), total: hits.length, offset: query.offset, limit: query.limit,
      hits: hits.slice(query.offset, query.offset + query.limit), facets, retrieval: 'fts',
      tookMs: Math.round(performance.now() - started),
    };
  }

  cachedEmbedding(docId: string, key: string): number[] | undefined {
    return this.sqlite?.embedding(docId, key);
  }

  saveEmbedding(docId: string, key: string, vector: number[]): void {
    this.sqlite?.saveEmbedding(docId, key, vector);
  }

  private async loadJson(): Promise<void> {
    if (!existsSync(this.indexFile)) {
      this.logger?.info({ indexFile: this.indexFile }, 'no existing index; starting empty');
      return;
    }
    try {
      const rawText = await readFile(this.indexFile, 'utf8');
      const parsed: unknown = JSON.parse(rawText);
      if (!isSnapshot(parsed) && !Array.isArray(parsed)) {
        const trimmed = rawText.trim();
        if (trimmed.length > 0) {
          throw new Error(
            `index file has an unrecognised shape (expected version:1 snapshot or a document array); refusing to load and overwrite "${this.indexFile}"`,
          );
        }
      }
      const rawDocs = isSnapshot(parsed) ? parsed.documents : Array.isArray(parsed) ? parsed : [];
      const documents: BeaconDocument[] = [];
      let dropped = 0;
      for (const raw of rawDocs) {
        const doc = coerceDocument(raw);
        if (doc) documents.push(doc);
        else dropped += 1;
      }
      if (dropped > 0) {
        this.logger?.warn(
          { indexFile: this.indexFile, dropped, kept: documents.length },
          'dropped unreadable documents while loading index',
        );
      }
      this.replaceAll(documents);
      this.dirty = false;
      this.lastPersistedAt = isSnapshot(parsed) ? parsed.savedAt : new Date().toISOString();
      this.lastPersistError = null;
      this.logger?.info({ indexFile: this.indexFile, documents: documents.length }, 'index loaded');
    } catch (error) {
      this.logger?.error({ err: error, indexFile: this.indexFile }, 'failed to load index');
      throw new Error(`Could not read index file "${this.indexFile}": ${(error as Error).message}`);
    }
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.debounceMs);
    // Do not keep the event loop alive solely for a pending write.
    this.timer.unref?.();
  }

  /** Force any pending write to disk and wait for it to complete. */
  async flush(): Promise<void> {
    if (this.sqlite) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.dirty) {
      await this.writing;
      return;
    }
    this.dirty = false;
    const snapshot = this.toSnapshot();
    this.writing = this.writing
      .catch(() => undefined)
      .then(() => this.writeSnapshot(snapshot))
      .catch((error: unknown) => {
        // Keep dirty so a later flush retries; surface the failure for health/diagnostics.
        this.dirty = true;
        this.lastPersistError = error instanceof Error ? error.message : String(error);
        this.logger?.error({ err: error, indexFile: this.indexFile }, 'failed to persist index');
        throw error instanceof Error ? error : new Error(String(error));
      });
    await this.writing;
  }

  private async writeSnapshot(snapshot: IndexSnapshot): Promise<void> {
    await writeJsonAtomic(this.indexFile, snapshot);
    this.lastPersistedAt = snapshot.savedAt;
    this.lastPersistError = null;
    this.logger?.debug(
      { indexFile: this.indexFile, documents: snapshot.documents.length },
      'index persisted',
    );
  }

  async close(): Promise<void> {
    await this.flush();
    this.sqlite?.close();
    this.sqlite = undefined;
  }
}
