import { mkdtemp, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { CrawlQueue } from './crawl-queue.js';

it('persists canonical crawl jobs across restarts, reschedules success and forgets removed jobs', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'beacon-crawl-queue-'));
  const file = path.join(folder, 'jobs.json');
  const run = vi.fn(async () => true);
  try {
    const queue = new CrawlQueue(file, run);
    const input = {
      url: 'https://example.org/start?utm_source=test#section',
      tags: [],
      sameOriginOnly: true,
    };
    await queue.schedule(input, 2);
    const restored = new CrawlQueue(file, run);
    await restored.load();
    await restored.processOne();
    expect(run).toHaveBeenCalledExactlyOnceWith(
      { ...input, url: 'https://example.org/start' },
      expect.any(AbortSignal),
    );
    await restored.processOne(Date.now() + 86_400_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(await restored.remove(input.url)).toBe(true);
    const afterDeletion = new CrawlQueue(file, run);
    await afterDeletion.load();
    await afterDeletion.processOne(Date.now() + 4 * 86_400_000);
    expect(run).toHaveBeenCalledTimes(1);
    await afterDeletion.close();
  } finally {
    await unlink(file).catch(() => undefined);
    await rmdir(folder);
  }
});
