import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { crawlUrlKey } from './crawl-queue.js';
import { writeJsonAtomic } from './fs-atomic.js';
import type { Logger } from './logger.js';
import { SearchEngine } from './search-engine.js';
import type { BeaconDocument, DocumentInput, IndexSnapshot } from './types.js';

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
    publishedAt: typeof r.publishedAt === 'string' ? r.publishedAt : undefined,
    language: typeof r.language === 'string' ? r.language : undefined,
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
  private crawlRevisions: BeaconDocument[] = [];
  /** Last persist failure message, cleared on a successful write. */
  lastPersistError: string | null = null;

  constructor(options: PersistentEngineOptions) {
    super({
      onChange: () => {
        this.scheduleSave();
        this.onIndexChange?.();
      },
    });
    this.indexFile = path.resolve(options.indexFile);
    this.debounceMs = options.debounceMs ?? 750;
    this.logger = options.logger;
    this.onIndexChange = options.onIndexChange;
  }

  async load(): Promise<void> {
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
      if (isSnapshot(parsed) && Array.isArray(parsed.crawlRevisions)) {
        const current = new Map(documents.map((doc) => [doc.id, doc.url]));
        this.crawlRevisions = parsed.crawlRevisions.slice(-128)
          .flatMap((value) => {
            const doc = coerceDocument(value);
            return doc?.url && current.get(doc.id) === doc.url && doc.body.length <= 131_072 ? [doc] : [];
          });
      }
      this.dirty = false;
      this.lastPersistedAt = isSnapshot(parsed) ? parsed.savedAt : new Date().toISOString();
      this.lastPersistError = null;
      this.logger?.info({ indexFile: this.indexFile, documents: documents.length }, 'index loaded');
    } catch (error) {
      this.logger?.error({ err: error, indexFile: this.indexFile }, 'failed to load index');
      throw new Error(`Could not read index file "${this.indexFile}": ${(error as Error).message}`);
    }
  }

  upsertCrawled(input: DocumentInput, retainRevision = false): BeaconDocument {
    if (!input.url) return this.upsert(input);
    const url = crawlUrlKey(input.url);
    const id = `crawl:${createHash('sha256').update(url).digest('hex')}`;
    const existing = this.get(id) ?? this.list().find((doc) => doc.url === url || doc.url === input.url);
    if (existing && existing.title === input.title && existing.body === input.body &&
      existing.publishedAt === input.publishedAt && existing.language === input.language &&
      existing.tags.join('\u0000') === input.tags.join('\u0000')) return existing;
    const next = this.upsert({ ...input, id: existing?.id ?? id, url });
    if (retainRevision && existing?.id === id && existing.url === url && existing.body.length <= 131_072) {
      const sameId = this.crawlRevisions.filter((revision) => revision.id === id);
      const expired = new Set(sameId.slice(0, Math.max(0, sameId.length - 2)));
      this.crawlRevisions = [...this.crawlRevisions.filter((revision) => !expired.has(revision)), existing].slice(-128);
    }
    return next;
  }

  crawlHistory(id: string): BeaconDocument[] {
    return this.crawlRevisions.filter((revision) => revision.id === id).reverse();
  }

  override upsert(input: DocumentInput): BeaconDocument {
    const previous = input.id ? this.get(input.id) : undefined;
    const result = super.upsert(input);
    if (previous && previous.url !== result.url)
      this.crawlRevisions = this.crawlRevisions.filter(({ id }) => id !== result.id);
    return result;
  }

  override remove(id: string): boolean {
    const removed = super.remove(id);
    if (removed) this.crawlRevisions = this.crawlRevisions.filter((doc) => doc.id !== id);
    return removed;
  }

  override clear(): void {
    this.crawlRevisions = [];
    super.clear();
  }

  override replaceAll(documents: BeaconDocument[]): void {
    this.crawlRevisions = [];
    super.replaceAll(documents);
  }

  override toSnapshot(): IndexSnapshot {
    return { ...super.toSnapshot(), ...(this.crawlRevisions.length > 0 ? { crawlRevisions: this.crawlRevisions } : {}) };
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
    await this.flushSemanticIndex();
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
  }
}
