import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { writeJsonAtomic } from './fs-atomic.js';
import type { Logger } from './logger.js';
import { stripTrackingParams } from './search/relevance.js';
import { crawlInputSchema, type CrawlInput } from './types.js';

const DAY = 86_400_000;
const MAX_JOBS = 64;
const jobSchema = z.object({
  input: crawlInputSchema,
  intervalDays: z.number().int().min(1).max(90),
  dueAt: z.number().int().nonnegative(),
  failures: z.number().int().nonnegative(),
});
type CrawlJob = z.infer<typeof jobSchema>;

export function crawlUrlKey(url: string): string {
  const parsed = new URL(stripTrackingParams(url));
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
    throw new Error('scheduled crawl URLs must be HTTP(S) without credentials');
  parsed.hash = '';
  return parsed.toString();
}

/** Single-consumer queue on a persistent data volume. Jobs are replayed after a process crash. */
export class CrawlQueue {
  private readonly jobs = new Map<string, CrawlJob>();
  private timer?: ReturnType<typeof setInterval>;
  private active?: { url: string; controller: AbortController; work: Promise<void> };
  private write = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly run: (input: CrawlInput, signal: AbortSignal) => Promise<boolean>,
    private readonly logger?: Logger,
  ) {}

  async load(): Promise<void> {
    try {
      const records = z
        .array(jobSchema)
        .max(MAX_JOBS)
        .parse(JSON.parse(await readFile(this.file, 'utf8')));
      for (const job of records) this.jobs.set(crawlUrlKey(job.input.url), job);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.processOne(), 15_000);
    this.timer.unref();
    void this.processOne();
  }

  async schedule(input: CrawlInput, intervalDays: number) {
    const url = crawlUrlKey(input.url);
    if (this.jobs.size >= MAX_JOBS && !this.jobs.has(url)) return null;
    const job = jobSchema.parse({
      input: { ...input, url },
      intervalDays,
      dueAt: Date.now(),
      failures: 0,
    });
    this.jobs.set(url, job);
    await this.persist();
    return { url, intervalDays, dueAt: new Date(job.dueAt).toISOString() };
  }

  async remove(url: string) {
    const key = crawlUrlKey(url);
    if (!this.jobs.delete(key)) return false;
    if (this.active?.url === key) this.active.controller.abort();
    await this.persist();
    return true;
  }

  processOne(now = Date.now()): Promise<void> {
    if (this.active) return this.active.work;
    const due = [...this.jobs.entries()]
      .filter(([, job]) => job.dueAt <= now)
      .sort((a, b) => a[1].dueAt - b[1].dueAt)[0];
    if (!due) return Promise.resolve();
    const [url, job] = due;
    const controller = new AbortController();
    const work = Promise.resolve()
      .then(() => this.run(job.input, controller.signal))
      .catch((error: unknown) => {
        this.logger?.warn({ err: error }, 'scheduled crawl failed');
        return false;
      })
      .then(async (ok) => {
        if (controller.signal.aborted || this.jobs.get(url) !== job) return;
        const failures = ok ? 0 : job.failures + 1;
        const delay = ok
          ? job.intervalDays * DAY
          : Math.min(DAY, 60_000 * 2 ** Math.min(failures, 10));
        this.jobs.set(url, { ...job, failures, dueAt: Math.max(now, Date.now()) + delay });
        await this.persist();
      })
      .catch((error: unknown) => this.logger?.error({ err: error }, 'could not save crawl queue'))
      .finally(() => {
        this.active = undefined;
      });
    this.active = { url, controller, work };
    return work;
  }

  async close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.active?.controller.abort();
    await this.active?.work;
    await this.write;
  }

  private persist() {
    const snapshot = [...this.jobs.values()];
    this.write = this.write.catch(() => undefined).then(() => writeJsonAtomic(this.file, snapshot));
    return this.write;
  }
}
