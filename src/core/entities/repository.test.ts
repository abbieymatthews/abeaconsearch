import { expect, it, vi } from 'vitest';
import { Neo4jEntityRepository } from './repository.js';
import type { PublicEntityGraph } from './relationships.js';

it('records conflicting professional evidence separately and excludes non-allowlisted or parameterized sources', async () => {
  const url = 'https://archive.example/source';
  const verifiedAt = '2026-01-01T00:00:00.000Z';
  const graph: PublicEntityGraph = {
    nodes: [
      { id: 'entity:abc', label: 'Alex Rivera', kind: 'candidate' },
      { id: 'attribute:abc', label: 'University of Example', kind: 'affiliation' },
    ],
    edges: [
      {
        from: 'entity:abc',
        to: 'attribute:abc',
        kind: 'affiliation',
        evidence: [
          { sourceId: 1, url, verifiedAt, passage: 'Alex Rivera works at University of Example.' },
          {
            sourceId: 2,
            url,
            verifiedAt,
            passage: 'Alex Rivera previously worked at University of Example.',
          },
          { sourceId: 3, url: `${url}?private=value`, verifiedAt, passage: 'Do not store this.' },
          {
            sourceId: 4,
            url: 'https://other.example/source',
            verifiedAt,
            passage: 'Do not store this.',
          },
        ],
      },
    ],
  };
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ errors: [] }));
  const repository = new Neo4jEntityRepository({
    transactionUrl: 'http://localhost:7474/db/neo4j/tx/commit',
    allowedHosts: ['archive.example'],
    fetchImpl,
  });
  await repository.record(graph);
  const transaction = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body));
  const rows = transaction.statements[0].parameters.rows;
  expect(rows.map((row: { passage: string }) => row.passage)).toEqual(
    graph.edges[0]!.evidence.slice(0, 2).map(({ passage }) => passage),
  );
  expect(new Set(rows.map((row: { id: string }) => row.id)).size).toBe(2);
  fetchImpl.mockResolvedValueOnce(Response.json({ errors: [{ code: 'Neo.DatabaseError' }] }));
  await expect(repository.record(graph)).rejects.toThrow('rejected');
});
