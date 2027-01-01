import { readBounded } from './readable.js';

/**
 * Minimal robots.txt matcher. Understands `User-agent`, `Disallow` and `Allow`
 * for the `*` group and for an explicitly named bot. Longest-match wins, which
 * matches the de-facto behaviour of major crawlers.
 */
export class RobotsRules {
  private readonly rules: Array<{ allow: boolean; path: string }> = [];

  constructor(body: string, userAgent: string) {
    const uaToken = userAgent.toLowerCase().split('/')[0] ?? userAgent.toLowerCase();
    let groupAgents: string[] = [];
    let capturing = false;
    const collected: Array<{ agents: string[]; rules: Array<{ allow: boolean; path: string }> }> =
      [];
    let current: { agents: string[]; rules: Array<{ allow: boolean; path: string }> } | null = null;

    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (line === '') continue;
      const sepAt = line.indexOf(':');
      if (sepAt === -1) continue;
      const field = line.slice(0, sepAt).trim().toLowerCase();
      const value = line.slice(sepAt + 1).trim();

      if (field === 'user-agent') {
        if (capturing && current) {
          collected.push(current);
          current = null;
        }
        groupAgents.push(value.toLowerCase());
        capturing = false;
      } else if (field === 'allow' || field === 'disallow') {
        if (!current) {
          current = { agents: groupAgents, rules: [] };
          groupAgents = [];
        }
        capturing = true;
        if (value !== '' || field === 'disallow') {
          current.rules.push({ allow: field === 'allow', path: value });
        }
      }
    }
    if (current) collected.push(current);

    const relevant = collected.filter(
      (g) => g.agents.includes('*') || g.agents.some((a) => a !== '' && uaToken.includes(a)),
    );
    const specific = collected.filter((g) => g.agents.some((a) => a !== '' && uaToken.includes(a)));
    for (const group of specific.length > 0 ? specific : relevant) {
      this.rules.push(...group.rules);
    }
  }

  isAllowed(pathname: string): boolean {
    let decision = true;
    let matchLength = -1;
    for (const rule of this.rules) {
      if (rule.path === '') continue;
      if (pathname.startsWith(rule.path) && rule.path.length > matchLength) {
        matchLength = rule.path.length;
        decision = rule.allow;
      }
    }
    return decision;
  }
}

export type RobotsFetchStatus = 'ok' | 'missing' | 'error';

export interface RobotsFetchResult {
  rules: RobotsRules;
  status: RobotsFetchStatus;
}

export async function fetchRobots(
  origin: string,
  userAgent: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RobotsFetchResult> {
  try {
    const deadline = AbortSignal.timeout(timeoutMs);
    const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const response = await fetchImpl(`${origin}/robots.txt`, {
      headers: { 'user-agent': userAgent },
      signal: bounded,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { rules: new RobotsRules('', userAgent), status: [404, 410].includes(response.status) ? 'missing' : 'error' };
    }
    const body = await readBounded(response, 512 * 1024, bounded);
    return { rules: new RobotsRules(body.toString('utf8'), userAgent), status: 'ok' };
  } catch {
    return { rules: new RobotsRules('', userAgent), status: 'error' };
  }
}

export function originRobots(userAgent: string, fetchImpl: typeof fetch, timeoutMs: number, signal?: AbortSignal) {
  const cache = new Map<string, Promise<RobotsFetchResult>>();
  return (origin: string) => {
    let entry = cache.get(origin);
    if (!entry) {
      entry = fetchRobots(origin, userAgent, fetchImpl, timeoutMs, signal);
      cache.set(origin, entry);
    }
    return entry;
  };
}
