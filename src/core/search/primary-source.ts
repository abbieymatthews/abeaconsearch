/** First-party documentation and standards routing. These hosts are authoritative
 * for their own products or standards, not for arbitrary unrelated claims. */
const PRIMARY_SOURCES: readonly { topic: RegExp; hosts: readonly string[] }[] = [
  { topic: /\bpython\b/i, hosts: ['docs.python.org'] },
  { topic: /\b(?:node\.?js|nodejs)\b/i, hosts: ['nodejs.org'] },
  { topic: /\btypescript\b/i, hosts: ['typescriptlang.org'] },
  { topic: /\breact\b/i, hosts: ['react.dev'] },
  { topic: /\bfastify\b/i, hosts: ['fastify.dev'] },
  { topic: /\b(?:rust|cargo)\b/i, hosts: ['doc.rust-lang.org'] },
  { topic: /\b(?:golang|go programming)\b/i, hosts: ['go.dev'] },
  { topic: /\b(?:javascript|css|html|web api)\b/i, hosts: ['developer.mozilla.org'] },
  { topic: /\b(?:http|https|rfc|ietf)\b/i, hosts: ['rfc-editor.org', 'datatracker.ietf.org'] },
  { topic: /\b(?:kubernetes|k8s)\b/i, hosts: ['kubernetes.io'] },
  { topic: /\bdocker\b/i, hosts: ['docs.docker.com'] },
  { topic: /\bpostgres(?:ql)?\b/i, hosts: ['postgresql.org'] },
  { topic: /\bcloudflare\b/i, hosts: ['developers.cloudflare.com'] },
];

export function primarySourceHosts(query: string): readonly string[] {
  if (!/\b(?:official|documentation|docs|standards?|specifications?|rfc|reference)\b/i.test(query)) {
    return [];
  }
  return [...new Set(PRIMARY_SOURCES.filter((entry) => entry.topic.test(query)).flatMap((entry) => entry.hosts))];
}

export function isPrimarySource(query: string, url: string | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return primarySourceHosts(query).some((domain) => host === domain || host.endsWith('.' + domain));
  } catch {
    return false;
  }
}

export function primarySubject(query: string): string {
  return query
    .replace(/\b(?:according to|official|documentation|docs|standards?|specifications?|reference)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
