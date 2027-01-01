import { createHash } from 'node:crypto';
import { readBounded } from '../readable.js';
import type { PublicEntityGraph } from './relationships.js';

export interface EntityRepository {
  record(graph: PublicEntityGraph, signal?: AbortSignal): Promise<void>;
}

const UPSERT = `
UNWIND $rows AS row
MERGE (subject:BeaconEntity {id: row.subject.id})
SET subject.label = row.subject.label, subject.kind = row.subject.kind
MERGE (object:BeaconEntity {id: row.object.id})
SET object.label = row.object.label, object.kind = row.object.kind
MERGE (claim:BeaconEvidence {id: row.id})
ON CREATE SET claim.firstVerifiedAt = row.verifiedAt
SET claim.url = row.url, claim.passage = row.passage, claim.publishedAt = row.publishedAt,
    claim.lastVerifiedAt = CASE WHEN claim.lastVerifiedAt IS NULL OR claim.lastVerifiedAt < row.verifiedAt
                                THEN row.verifiedAt ELSE claim.lastVerifiedAt END,
    claim.kind = row.kind
MERGE (subject)-[:HAS_EVIDENCE]->(claim)
MERGE (claim)-[:DESCRIBES]->(object)
`;

export interface Neo4jRepositoryOptions {
  transactionUrl: string;
  authorization?: string;
  allowedHosts: readonly string[];
  fetchImpl?: typeof fetch;
}

export class Neo4jEntityRepository implements EntityRepository {
  private readonly url: URL;

  constructor(private readonly options: Neo4jRepositoryOptions) {
    this.url = new URL(options.transactionUrl);
    if (
      !['http:', 'https:'].includes(this.url.protocol) ||
      this.url.username ||
      this.url.password ||
      this.url.search ||
      this.url.hash ||
      !/^\/db\/[\w.-]+\/tx\/commit$/.test(this.url.pathname)
    )
      throw new Error('Expected a Neo4j transaction commit URL without credentials');
    if (
      options.authorization &&
      this.url.protocol !== 'https:' &&
      !['localhost', '127.0.0.1', '[::1]'].includes(this.url.hostname)
    )
      throw new Error('Neo4j authorization requires HTTPS or a loopback address');
  }

  async record(graph: PublicEntityGraph, parent?: AbortSignal): Promise<void> {
    const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
    const rows = graph.edges
      .flatMap((edge) => {
        const subject = nodes.get(edge.from);
        const object = nodes.get(edge.to);
        if (!subject || !object) return [];
        return edge.evidence.flatMap(({ url, passage, publishedAt, verifiedAt }) => {
          const source = new URL(url);
          if (
            source.protocol !== 'https:' ||
            source.username ||
            source.password ||
            source.search ||
            source.hash ||
            !verifiedAt ||
            !this.options.allowedHosts.includes(source.hostname)
          )
            return [];
          const id = createHash('sha256')
            .update(JSON.stringify([edge.from, edge.to, url, passage]))
            .digest('hex');
          return [
            {
              id,
              subject,
              object,
              kind: edge.kind,
              url,
              passage,
              publishedAt: publishedAt ?? null,
              verifiedAt,
            },
          ];
        });
      })
      .slice(0, 100);
    if (!rows.length) return;
    const deadline = AbortSignal.timeout(1500);
    const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
    const response = await (this.options.fetchImpl ?? fetch)(this.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.options.authorization ? { authorization: this.options.authorization } : {}),
      },
      body: JSON.stringify({ statements: [{ statement: UPSERT, parameters: { rows } }] }),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Neo4j returned HTTP ${response.status}`);
    }
    const body = JSON.parse((await readBounded(response, 64 * 1024, signal)).toString('utf8')) as {
      errors?: unknown[];
    };
    if (!Array.isArray(body.errors) || body.errors.length)
      throw new Error('Neo4j rejected the evidence transaction');
  }
}
