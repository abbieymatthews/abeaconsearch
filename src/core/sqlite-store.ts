import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { BeaconDocument } from './types.js';
import type { IndexMutation } from './search-engine.js';

type Value = string | number | null | Uint8Array;
interface Statement {
  run(...args: Value[]): unknown;
  all(...args: Value[]): Array<Record<string, unknown>>;
  get(...args: Value[]): Record<string, unknown> | undefined;
}
interface Database {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}

/** Optional Node 22+ SQLite storage. No native npm addon on the Node 20 path. */
export class SqliteIndexStore {
  private readonly db: Database;

  constructor(filename: string) {
    const require = createRequire(import.meta.url);
    let sqlite: { DatabaseSync: new (filename: string) => Database };
    try {
      sqlite = require('node:sqlite') as typeof sqlite;
    } catch {
      throw new Error('BEACON_SQLITE_PATH requires Node.js 22.13+ with node:sqlite');
    }
    mkdirSync(path.dirname(filename), { recursive: true });
    this.db = new sqlite.DatabaseSync(filename);
    try {
      this.db.exec(
        'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;' +
        'CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS documents(id TEXT PRIMARY KEY, payload TEXT NOT NULL);' +
        'CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(id UNINDEXED, title, body, tags);' +
        'CREATE TABLE IF NOT EXISTS embeddings(doc_id TEXT NOT NULL, cache_key TEXT NOT NULL, vector BLOB NOT NULL, PRIMARY KEY(doc_id,cache_key));',
      );
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  get initialized(): boolean {
    return this.db.prepare("SELECT value FROM metadata WHERE key='initialized'").get()?.value === '1';
  }

  documents(): BeaconDocument[] {
    return this.db.prepare('SELECT payload FROM documents ORDER BY rowid').all()
      .map((row) => JSON.parse(String(row.payload)) as BeaconDocument);
  }

  get lastSaved(): string | null {
    const value = this.db.prepare("SELECT value FROM metadata WHERE key='saved'").get()?.value;
    return typeof value === 'string' ? value : null;
  }

  private transaction(action: () => void): string {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      action();
      const saved = new Date().toISOString();
      this.db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)').run('initialized', '1');
      this.db.prepare('INSERT OR REPLACE INTO metadata(key,value) VALUES (?,?)').run('saved', saved);
      this.db.exec('COMMIT');
      return saved;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private upsert(doc: BeaconDocument): void {
    // REPLACE intentionally places the updated document last in insertion order.
    this.db.prepare('INSERT OR REPLACE INTO documents(id,payload) VALUES (?,?)')
      .run(doc.id, JSON.stringify(doc));
    this.db.prepare('DELETE FROM documents_fts WHERE id=?').run(doc.id);
    this.db.prepare('DELETE FROM embeddings WHERE doc_id=?').run(doc.id);
    this.db.prepare('INSERT INTO documents_fts(id,title,body,tags) VALUES (?,?,?,?)')
      .run(doc.id, doc.title, doc.body, doc.tags.join(' '));
  }

  apply(mutation: IndexMutation): string {
    return this.transaction(() => {
      switch (mutation.kind) {
        case 'upsert':
          this.upsert(mutation.document);
          break;
        case 'remove':
          this.db.prepare('DELETE FROM documents WHERE id=?').run(mutation.id);
          this.db.prepare('DELETE FROM documents_fts WHERE id=?').run(mutation.id);
          this.db.prepare('DELETE FROM embeddings WHERE doc_id=?').run(mutation.id);
          break;
        case 'replace':
          this.db.exec('DELETE FROM documents; DELETE FROM documents_fts; DELETE FROM embeddings;');
          for (const doc of mutation.documents) this.upsert(doc);
          break;
      }
    });
  }

  /** FTS5 candidate ranking; MiniSearch stays the compatible public keyword engine. */
  keywordIds(query: string, limit = 100): string[] {
    const terms = query.match(/[\p{L}\p{N}]+/gu) ?? [];
    if (!terms.length) return [];
    const expression = terms.map((term) => '"' + term + '"').join(' OR ');
    return this.db.prepare(
      'SELECT id FROM documents_fts WHERE documents_fts MATCH ? ORDER BY bm25(documents_fts,0,3,1,2),id LIMIT ?',
    ).all(expression, Math.max(1, Math.min(500, Math.trunc(limit)))).map((row) => String(row.id));
  }

  embedding(docId: string, key: string): number[] | undefined {
    const value = this.db.prepare('SELECT vector FROM embeddings WHERE doc_id=? AND cache_key=?')
      .get(docId, key)?.vector;
    if (!(value instanceof Uint8Array) || value.byteLength !== 384 * 4) return undefined;
    const bytes = Buffer.from(value);
    const vector = Array.from({ length: 384 }, (_v, index) => bytes.readFloatLE(index * 4));
    return vector.every(Number.isFinite) ? vector : undefined;
  }

  saveEmbedding(docId: string, key: string, vector: number[]): void {
    if (vector.length !== 384 || !vector.every(Number.isFinite)) throw new Error('Invalid embedding');
    const bytes = Buffer.alloc(384 * 4);
    vector.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
    this.db.prepare('INSERT OR REPLACE INTO embeddings(doc_id,cache_key,vector) VALUES (?,?,?)')
      .run(docId, key, bytes);
  }

  close(): void {
    this.db.close();
  }
}
