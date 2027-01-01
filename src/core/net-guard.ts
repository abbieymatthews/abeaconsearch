import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';

function ipv4IsPrivate(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function ipv6IsPrivate(ip: string): boolean {
  // WHATWG URL parsing canonicalizes expanded and IPv4-mapped IPv6 literals.
  let normalized: string;
  try {
    normalized = new URL('http://[' + ip.replace(/^\[|\]$/g, '') + ']/').hostname.replace(/^\[|\]$/g, '');
  } catch {
    return true;
  }
  // Reject non-global-unicast ranges, including mapped IPv4 in hexadecimal.
  if (!/^[23][0-9a-f]{3}:/i.test(normalized)) return true;
  if (/^2001:db8:|^2002:/i.test(normalized)) return true;
  if (normalized === '::1' || normalized === '::') return true;
  if (normalized.startsWith('fe80')) return true; // link-local
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // unique local
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
  if (mapped?.[1]) return ipv4IsPrivate(mapped[1]);
  return false;
}

export function addressIsPrivate(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return ipv4IsPrivate(ip);
  if (kind === 6) return ipv6IsPrivate(ip);
  return true;
}

/**
 * Resolve `hostname` and report whether it (or any address it resolves to) is a
 * loopback / private / link-local address. Used to block SSRF via the crawler.
 */
export async function hostIsPrivate(hostname: string, signal?: AbortSignal | null): Promise<boolean> {
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(bare)) return addressIsPrivate(bare);
  if (bare === 'localhost' || bare.endsWith('.localhost') ||
    bare === 'invalid' || bare.endsWith('.invalid')) return true;
  if (signal?.aborted) return true;
  let cancel: (() => void) | undefined;
  try {
    const request = lookup(bare, { all: true });
    const records = signal ? await Promise.race([
      request,
      new Promise<never>((_resolve, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
      }),
    ]) : await request;
    return records.length === 0 || records.some((r) => addressIsPrivate(r.address));
  } catch {
    return true; // fail closed
  } finally {
    if (cancel) signal?.removeEventListener('abort', cancel);
  }
}

/** Follow redirects explicitly, checking every destination before sending a
 * request. DNS pinning at the connection layer remains a separate concern. */
export function guardedFetch(
  fetchImpl: typeof fetch = fetch,
  options: { allowPrivateHosts?: boolean; beforeRequest?: (url: URL, signal?: AbortSignal | null) => Promise<void> } = {},
): typeof fetch {
  return async (input, init) => {
    let target = new URL(input instanceof Request ? input.url : input.toString());
    for (let hop = 0; hop <= 5; hop++) {
      init?.signal?.throwIfAborted();
      if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password ||
          (!options.allowPrivateHosts && await hostIsPrivate(target.hostname, init?.signal))) {
        throw new Error('private, invalid or loopback redirect destination (blocked)');
      }
      await options.beforeRequest?.(target, init?.signal);
      init?.signal?.throwIfAborted();
      const response = await fetchImpl(target.toString(), { ...init, redirect: 'manual' });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('redirect without Location header');
      target = new URL(location, target);
    }
    throw new Error('too many redirects');
  };
}
