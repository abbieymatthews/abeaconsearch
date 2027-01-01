import { describe, expect, it } from 'vitest';
import { AnswerService } from '../answer/answer-service.js';
import { clusterCandidates, evaluateSource } from '../answer/evidence.js';
import type { WebResult } from '../answer/providers/web-search.js';
import { loadConfig } from '../config.js';
import { SearchEngine } from '../search-engine.js';
import { searchQuerySchema } from '../types.js';
import { runUniversalSearch } from './orchestrator.js';
import { canonicalUrl } from './relevance.js';

type JudgedResult = WebResult & { grade: number };

const row = (id: string, title: string, grade: number, snippet?: string): JudgedResult => ({
  title,
  grade,
  snippet,
  url: `https://${id}.example/document`,
});

const cases = [
  {
    query: 'Jaguar',
    rows: [
      row('animal', 'Jaguar animal fact sheet', 3),
      row('car', 'Jaguar cars', 3),
      row('weather', 'January temperatures', 0),
    ],
  },
  {
    query: 'Alex Rivera',
    rows: [
      row('physics', 'Alex Rivera', 3, 'Alex Rivera teaches physics.'),
      row('music', 'Alex Rivera', 3, 'Alex Rivera publishes classical recordings.'),
      row('unrelated', 'Alex Murray', 0),
    ],
  },
  {
    query: 'minisearh ranking',
    rows: [row('software', 'MiniSearch ranking', 3), row('movies', 'Film rankings', 0)],
  },
  {
    query: 'Antikythera mechanism 1902 archive',
    rows: [
      row('archive', 'Antikythera mechanism 1902 archive', 3),
      row('unrelated', 'Greek holiday packages', 0),
    ],
  },
  {
    query: 'small independent web archives',
    rows: [
      row('indie', 'Small independent web archives', 3),
      row('popular', 'Web hosting plans', 0),
    ],
  },
  {
    query: 'latest coastal election results',
    rows: [
      row('election-office', 'Latest coastal election results', 3),
      row('unrelated', 'Coastal weather outlook', 0),
    ],
  },
  {
    query: 'Bibliothèque nationale du Québec',
    rows: [
      row('library', 'Bibliothèque nationale du Québec', 3),
      row('unrelated', 'Restaurant reservations', 0),
    ],
  },
  {
    query: 'polysomnography calibration standards',
    rows: [
      row('standard', 'Polysomnography calibration standards', 3),
      row('retail', 'Discount mattresses', 0),
    ],
  },
];

const average = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const dcg = (grades: number[]) =>
  grades
    .slice(0, 10)
    .reduce((sum, grade, index) => sum + (2 ** grade - 1) / Math.log2(index + 2), 0);

describe('labeled search quality fixtures', () => {
  it('measures the full provider-to-results path against independent relevance labels', async () => {
    const config = loadConfig({ answer: { keylessWebSearch: false } }).answer;
    const engine = new SearchEngine();
    const metrics = await Promise.all(
      cases.map(async ({ query, rows }, index) => {
        const relevant = rows.filter(({ grade }) => grade > 0);
        const gold = new Map(rows.map(({ url, grade }) => [canonicalUrl(url), grade]));
        const repeated = { ...rows[0]!, url: `${rows[0]!.url}?utm_source=fixture` };
        const result = await runUniversalSearch({
          query,
          engine,
          config,
          search: searchQuerySchema.parse({ q: query, limit: 50 }),
          backends: [
            {
              id: `quality-fixture-${index}`,
              label: 'Fixture',
              missingEnv: [],
              provider: {
                name: 'Fixture',
                configured: true,
                search: async () => [...rows, repeated],
              },
            },
          ],
        });
        const urls = result.results.map(({ url }) => canonicalUrl(url ?? ''));
        const grades = urls.map((url) => gold.get(url) ?? 0);
        const top = grades.slice(0, 10);
        return {
          precisionAt10: top.filter((grade) => grade > 0).length / Math.max(1, top.length),
          recallAt50: grades.filter((grade) => grade > 0).length / relevant.length,
          ndcgAt10: dcg(grades) / dcg(rows.map(({ grade }) => grade).sort((a, b) => b - a)),
          zero: Number(urls.length === 0),
          duplicate: (urls.length - new Set(urls).size) / Math.max(1, urls.length),
          latencyMs: result.tookMs,
        };
      }),
    );
    const latency = metrics.map(({ latencyMs }) => latencyMs).sort((a, b) => a - b);
    const report = {
      precisionAt10: average(metrics.map((metric) => metric.precisionAt10)),
      recallAt50: average(metrics.map((metric) => metric.recallAt50)),
      ndcgAt10: average(metrics.map((metric) => metric.ndcgAt10)),
      zeroResultRate: average(metrics.map((metric) => metric.zero)),
      duplicateRate: average(metrics.map((metric) => metric.duplicate)),
      p95Ms: latency[Math.ceil(latency.length * 0.95) - 1],
    };
    expect(report.precisionAt10).toBeGreaterThanOrEqual(0.9);
    expect(report.recallAt50).toBeGreaterThanOrEqual(0.9);
    expect(report.ndcgAt10).toBeGreaterThanOrEqual(0.9);
    expect(report.zeroResultRate).toBe(0);
    expect(report.duplicateRate).toBe(0);
    expect(report.p95Ms).toBeLessThan(5_000);
  });

  it('measures same-name false merges without rewarding a resolver that never links sources', () => {
    const fixtures = [
      {
        name: 'Alex Rivera',
        gold: 'physics',
        text: 'Alex Rivera is a physicist at North Valley University.',
      },
      {
        name: 'Alex Rivera',
        gold: 'music',
        text: 'Alex Rivera is a composer at West Valley Conservatory.',
      },
      {
        name: 'Alex Rivera',
        gold: 'physics',
        text: 'Alex Rivera is a physicist at North Valley University. The institute published a new report.',
      },
      { name: 'Alex Rivera', gold: 'unidentified', text: 'Alex Rivera appeared in the directory.' },
    ];
    const records = fixtures.map(({ name, text }, id) => ({
      id,
      title: name,
      ...evaluateSource(name, name, text, 'established'),
    }));
    const membership = new Map(
      clusterCandidates(records).flatMap((cluster) =>
        cluster.sourceIds.map((id) => [id, cluster.entityId] as const),
      ),
    );
    const pairs = fixtures.flatMap((left, i) =>
      fixtures.slice(i + 1).map((right, offset) => ({
        same: left.gold === right.gold,
        linked: membership.get(i) === membership.get(i + offset + 1),
      })),
    );
    const falseMergeRate = average(
      pairs.filter(({ same }) => !same).map(({ linked }) => Number(linked)),
    );
    const linkRecall = average(
      pairs.filter(({ same }) => same).map(({ linked }) => Number(linked)),
    );
    expect(falseMergeRate).toBe(0);
    expect(linkRecall).toBe(1);
  });

  it('measures the accuracy of emitted citation links against labeled passages', async () => {
    const passages = [
      {
        title: 'Antarctic ice survey',
        text: 'The Antarctic ice survey measured sea ice thickness using radar.',
        url: 'https://survey.example/ice',
      },
      {
        title: 'Antarctic weather station',
        text: 'The Antarctic weather station measured air pressure using a barometer.',
        url: 'https://station.example/weather',
      },
    ];
    const engine = new SearchEngine();
    for (const { title, text, url } of passages)
      engine.upsert({ title, body: text, url, tags: [] });
    const service = new AnswerService({
      engine,
      config: loadConfig({ answer: { keylessWebSearch: false } }).answer,
      userAgent: 'fixture',
      webSearch: null,
      synthesizers: [],
    });
    const gold = new Map(passages.map(({ text, url }) => [text.replace(/\.$/, ''), url]));
    const answer = await service.answer('what did the Antarctic ice survey measure', {
      urls: passages.map(({ url }) => url),
    });
    const links = answer.claims.flatMap((claim) => {
      expect(claim.sourceIds.length).toBeGreaterThan(0);
      return claim.sourceIds.map((id) => ({
        actual: answer.sources.find((source) => source.id === id)?.url,
        expected: gold.get(claim.text.replace(/(?:\s+\[\d+\])+\.$/, '')),
      }));
    });
    expect(links.length).toBeGreaterThan(0);
    expect(
      average(links.map(({ actual, expected }) => Number(Boolean(actual) && actual === expected))),
    ).toBe(1);
  });
});
