import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';

export type SsrfErrorCode =
  | 'INVALID_URL'
  | 'NON_HTTPS'
  | 'EMBEDDED_CREDENTIALS'
  | 'BLOCKED_HOST'
  | 'BLOCKED_IP'
  | 'INVALID_PORT'
  | 'DNS_RESOLUTION_FAILED'
  | 'DNS_PRIVATE_IP';

export class SsrfBlockedError extends Error {
  readonly statusCode = 400;
  readonly code: SsrfErrorCode;

  constructor(message: string, code: SsrfErrorCode) {
    super(message);
    this.name = 'SsrfBlockedError';
    this.code = code;
  }
}

export type UrlValidationResult =
  | {
      ok: true;
      url: URL;
      normalized: string;
      hostname: string;
    }
  | {
      ok: false;
      error: string;
      code: SsrfErrorCode;
    };

export interface UrlValidationOptions {
  maxLength?: number;
  allowedPorts?: readonly number[];
}

export interface DnsLookupAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true; verbatim?: boolean },
) => Promise<DnsLookupAddress[]>;

export interface AssertPublicHttpsOptions extends UrlValidationOptions {
  /** Custom DNS lookup function (for unit tests). Defaults to node:dns/promises lookup. */
  lookup?: DnsLookupFn;
}

export interface VerifiedPublicUrl {
  url: URL;
  normalized: string;
  hostname: string;
  resolvedAddresses: string[];
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;

  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 RFC 6598 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast

  return false;
}

/**
 * Expands an IPv6 address (including compressed `::` and dotted-quad tail) into 8 16-bit words.
 * Returns null if the address cannot be parsed.
 */
function parseIpv6Words(rawIp: string): number[] | null {
  const ip = rawIp.toLowerCase();
  // Zone identifiers (e.g. fe80::1%eth0) are always non-public / local
  if (ip.includes('%')) return null;

  let working = ip;
  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) to two hex groups
  const lastColon = working.lastIndexOf(':');
  const tail = lastColon >= 0 ? working.slice(lastColon + 1) : '';
  if (tail.includes('.')) {
    if (net.isIP(tail) !== 4) return null;
    const octets = tail.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const groups = part.split(':');
    const nums: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      nums.push(parseInt(g, 16));
    }
    return nums;
  };

  if (halves.length === 1) {
    const groups = parseGroups(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseGroups(halves[0]);
  const right = parseGroups(halves[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function wordsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const words = parseIpv6Words(ip);
  if (!words) return true;

  const allZeroPrefix6 =
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0;

  // :: (unspecified) and ::1 (loopback)
  if (allZeroPrefix6 && words[6] === 0 && (words[7] === 0 || words[7] === 1)) {
    return true;
  }

  // IPv4-compatible IPv6 ::a.b.c.d (deprecated)
  if (allZeroPrefix6 && (words[6] !== 0 || words[7] > 1)) {
    return true;
  }

  // IPv4-mapped IPv6 ::ffff:0:0/96
  if (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0xffff
  ) {
    return isPrivateOrReservedIpv4(wordsToIpv4(words[6], words[7]));
  }

  // IPv4-translated ::ffff:0:0:0/96
  if (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0xffff &&
    words[5] === 0
  ) {
    return isPrivateOrReservedIpv4(wordsToIpv4(words[6], words[7]));
  }

  // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48
  if (words[0] === 0x0064 && words[1] === 0xff9b) {
    if (words[2] === 1) return true;
    if (words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) {
      return isPrivateOrReservedIpv4(wordsToIpv4(words[6], words[7]));
    }
  }

  // Discard prefix 100::/64
  if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) {
    return true;
  }

  // 2001:0000::/32 (Teredo), 2001:db8::/32 (documentation), 2001:10::/28 & 2001:20::/28
  if (words[0] === 0x2001) {
    if (words[1] === 0x0000 || words[1] === 0x0db8) return true;
    if (words[1] === 0x0002 && words[2] === 0x0000) return true; // benchmarking
  }

  // 6to4 2002::/16 embeds IPv4 in words[1], words[2]
  if (words[0] === 0x2002) {
    return isPrivateOrReservedIpv4(wordsToIpv4(words[1], words[2]));
  }

  // Unique local addresses fc00::/7
  if ((words[0] & 0xfe00) === 0xfc00) return true;

  // Link-local fe80::/10
  if ((words[0] & 0xffc0) === 0xfe80) return true;

  // Deprecated site-local fec0::/10
  if ((words[0] & 0xffc0) === 0xfec0) return true;

  // Multicast ff00::/8
  if ((words[0] & 0xff00) === 0xff00) return true;

  return false;
}

/**
 * Returns true if the given IPv4 or IPv6 address is loopback, private (RFC 1918 / ULA),
 * link-local, CGNAT, cloud metadata, multicast, reserved, or unparseable.
 */
export function isPrivateOrReservedIp(ipRaw: string): boolean {
  const ip = ipRaw.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return true;

  // Reject zone IDs like fe80::1%eth0 immediately
  if (ip.includes('%')) return true;

  const version = net.isIP(ip);
  if (version === 4) return isPrivateOrReservedIpv4(ip);
  if (version === 6) return isPrivateOrReservedIpv6(ip);
  return true;
}

const BLOCKED_EXACT_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'broadcasthost',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
  'kubernetes.default',
  'kubernetes.default.svc',
]);

const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.home.arpa',
  '.corp',
  '.lan',
  '.intranet',
  '.svc.cluster.local',
];

function extractRawAuthorityHost(rawUrl: string): string | null {
  const schemeIdx = rawUrl.indexOf('://');
  if (schemeIdx === -1) return null;
  const afterScheme = rawUrl.slice(schemeIdx + 3);
  const endIdx = afterScheme.search(/[/?#]/);
  const authority = endIdx === -1 ? afterScheme : afterScheme.slice(0, endIdx);
  if (authority.includes('@')) return null; // caller checks credentials separately
  if (authority.startsWith('[')) {
    const closeBracket = authority.indexOf(']');
    return closeBracket === -1 ? null : authority.slice(1, closeBracket);
  }
  const colonIdx = authority.indexOf(':');
  return colonIdx === -1 ? authority : authority.slice(0, colonIdx);
}

/**
 * Strict synchronous validation of an outbound URL against SSRF vectors:
 * - Requires https://
 * - Rejects embedded username/password credentials
 * - Rejects localhost, internal/local domains, cloud metadata hosts
 * - Rejects loopback, RFC1918, link-local, CGNAT, multicast, IPv6 ULA/mapped private IPs
 * - Rejects numeric/hex/octal shorthand IP encodings and single-label intranet hostnames
 */
export function validatePublicHttpsUrl(
  rawUrl: string,
  options?: UrlValidationOptions,
): UrlValidationResult {
  if (typeof rawUrl !== 'string') {
    return { ok: false, error: 'URL must be a string.', code: 'INVALID_URL' };
  }

  const trimmed = rawUrl.trim();
  const maxLength = options?.maxLength ?? 2048;

  if (!trimmed) {
    return { ok: false, error: 'URL is required.', code: 'INVALID_URL' };
  }
  if (trimmed.length > maxLength) {
    return {
      ok: false,
      error: `URL exceeds maximum allowed length of ${maxLength} characters.`,
      code: 'INVALID_URL',
    };
  }
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    return {
      ok: false,
      error: 'URL contains whitespace or control characters.',
      code: 'INVALID_URL',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'URL is not syntactically valid.', code: 'INVALID_URL' };
  }

  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: 'Only https:// URLs are permitted.',
      code: 'NON_HTTPS',
    };
  }

  // Reject embedded credentials (including empty-password forms like https://user@host)
  const rawAuthoritySection = trimmed.slice(trimmed.indexOf('://') + 3).split(/[/?#]/, 1)[0];
  if (parsed.username || parsed.password || rawAuthoritySection.includes('@')) {
    return {
      ok: false,
      error: 'Embedded credentials in URLs are not permitted.',
      code: 'EMBEDDED_CREDENTIALS',
    };
  }

  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { ok: false, error: 'Invalid URL port.', code: 'INVALID_PORT' };
    }
    if (options?.allowedPorts && !options.allowedPorts.includes(portNum)) {
      return {
        ok: false,
        error: `Port ${portNum} is not in the allowed port list.`,
        code: 'INVALID_PORT',
      };
    }
  } else if (options?.allowedPorts && !options.allowedPorts.includes(443)) {
    return {
      ok: false,
      error: 'Port 443 is not in the allowed port list.',
      code: 'INVALID_PORT',
    };
  }

  const rawHost = extractRawAuthorityHost(trimmed)?.toLowerCase() ?? '';
  // Reject integer / hex / octal shorthand IP encodings before or after URL parsing
  if (
    rawHost &&
    (/^(0x[0-9a-f]+|\d+)$/i.test(rawHost) || /^0[0-7]+\.[0-9.]+$/.test(rawHost))
  ) {
    return {
      ok: false,
      error: 'Numeric, hex, or octal IP encodings are not permitted.',
      code: 'BLOCKED_IP',
    };
  }

  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');

  if (!host) {
    return { ok: false, error: 'URL hostname is missing.', code: 'INVALID_URL' };
  }

  if (
    BLOCKED_EXACT_HOSTS.has(host) ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    return {
      ok: false,
      error: 'Localhost, internal, and cloud metadata hostnames are not permitted.',
      code: 'BLOCKED_HOST',
    };
  }

  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    return {
      ok: false,
      error: 'Numeric IP encodings are not permitted.',
      code: 'BLOCKED_IP',
    };
  }

  const ipVersion = net.isIP(host);
  if (ipVersion !== 0) {
    if (isPrivateOrReservedIp(host)) {
      return {
        ok: false,
        error: 'Private, loopback, link-local, CGNAT, and reserved IP addresses are not permitted.',
        code: 'BLOCKED_IP',
      };
    }
  } else {
    if (!host.includes('.')) {
      return {
        ok: false,
        error: 'Hostname must be a fully qualified public domain name.',
        code: 'BLOCKED_HOST',
      };
    }
    // Validate domain labels (punycode / ASCII LDH)
    const labels = host.split('.');
    if (
      labels.some(
        (label) =>
          label.length === 0 ||
          label.length > 63 ||
          !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
      )
    ) {
      return {
        ok: false,
        error: 'Hostname contains invalid DNS labels.',
        code: 'INVALID_URL',
      };
    }
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  const normalized = `${parsed.origin}${normalizedPath}${parsed.search}`;

  return {
    ok: true,
    url: parsed,
    normalized,
    hostname: host,
  };
}

/**
 * Validates that a URL is a public HTTPS endpoint AND resolves its DNS records
 * to confirm every returned IP address is publicly routable (defends against DNS rebinding
 * and internal split-horizon aliases). Throws SsrfBlockedError on violation.
 */
export async function assertPublicHttpsUrl(
  rawUrl: string,
  options?: AssertPublicHttpsOptions,
): Promise<VerifiedPublicUrl> {
  const staticResult = validatePublicHttpsUrl(rawUrl, options);
  if (!staticResult.ok) {
    throw new SsrfBlockedError(staticResult.error, staticResult.code);
  }

  const { url, normalized, hostname } = staticResult;

  if (net.isIP(hostname) !== 0) {
    return {
      url,
      normalized,
      hostname,
      resolvedAddresses: [hostname],
    };
  }

  const lookupFn: DnsLookupFn =
    options?.lookup ?? ((h, opts) => dns.lookup(h, opts));

  let records: DnsLookupAddress[];
  try {
    records = await lookupFn(hostname, { all: true, verbatim: true });
  } catch {
    throw new SsrfBlockedError(
      `Unable to resolve hostname "${hostname}".`,
      'DNS_RESOLUTION_FAILED',
    );
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new SsrfBlockedError(
      `Hostname "${hostname}" resolved to no IP addresses.`,
      'DNS_RESOLUTION_FAILED',
    );
  }

  const resolvedAddresses: string[] = [];
  for (const record of records) {
    if (!record?.address || isPrivateOrReservedIp(record.address)) {
      throw new SsrfBlockedError(
        `Hostname "${hostname}" resolved to a private or restricted IP address.`,
        'DNS_PRIVATE_IP',
      );
    }
    resolvedAddresses.push(record.address);
  }

  return {
    url,
    normalized,
    hostname,
    resolvedAddresses,
  };
}

/** Non-throwing wrapper around assertPublicHttpsUrl for route handlers. */
export async function checkPublicHttpsUrl(
  rawUrl: string,
  options?: AssertPublicHttpsOptions,
): Promise<
  | ({ ok: true } & VerifiedPublicUrl)
  | { ok: false; error: string; code: SsrfErrorCode }
> {
  try {
    const verified = await assertPublicHttpsUrl(rawUrl, options);
    return { ok: true, ...verified };
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      return { ok: false, error: err.message, code: err.code };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'URL validation failed.',
      code: 'INVALID_URL',
    };
  }
}

// ============================================================================
// Connect-time enforcement (DNS rebinding + redirect hops)
// ============================================================================

export interface SafeFetchOptions {
  /** Max redirect hops followed (each hop is fully re-validated). Default 3. */
  maxRedirects?: number;
  /** Max response bytes read before the socket is destroyed. Default 5 MiB. */
  maxBytes?: number;
  /** DNS lookup override (tests). */
  lookup?: DnsLookupFn;
  /** Request timeout in ms when init.signal is absent. Default 15s. */
  timeoutMs?: number;
}

/**
 * net/tls `lookup` hook that resolves the name and refuses private/reserved results.
 * Because the socket connects to the exact address validated here, a hostname cannot
 * resolve to a public IP for the pre-check and a private one at connect time.
 */
export function createSsrfSafeLookup(base?: DnsLookupFn) {
  const resolver: DnsLookupFn = base ?? ((h, o) => dns.lookup(h, o));
  return (
    hostname: string,
    _options: unknown,
    callback: (err: Error | null, address?: string | Array<{ address: string; family: number }>, family?: number) => void,
  ): void => {
    resolver(hostname, { all: true, verbatim: true }).then(
      (records) => {
        if (!records.length || records.some((r) => !r?.address || isPrivateOrReservedIp(r.address))) {
          callback(new SsrfBlockedError(`Hostname "${hostname}" resolved to a private or restricted IP address.`, 'DNS_PRIVATE_IP'));
          return;
        }
        callback(null, records.map((r) => ({ address: r.address, family: r.family })));
      },
      () => callback(new SsrfBlockedError(`Unable to resolve hostname "${hostname}".`, 'DNS_RESOLUTION_FAILED')),
    );
  };
}

/**
 * fetch() replacement for user-influenced URLs. https only, validated per hop, redirects
 * followed manually (max 3) with re-validation, addresses checked at connect time, body capped.
 * shortcut: string/Buffer request bodies only (all current callers); no HTTP proxy support.
 */
export async function ssrfSafeFetch(
  input: string | URL | Request,
  init: RequestInit = {},
  options: SafeFetchOptions = {},
): Promise<Response> {
  const maxRedirects = options.maxRedirects ?? 3;
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  let url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  let method = (init.method ?? 'GET').toUpperCase();
  let body = typeof init.body === 'string' || Buffer.isBuffer(init.body) ? init.body : undefined;
  if (init.body != null && body === undefined) {
    throw new SsrfBlockedError('Unsupported request body type for safe fetch.', 'INVALID_URL');
  }
  const headers = new Headers(init.headers);
  const lookup = createSsrfSafeLookup(options.lookup);
  const signal = init.signal ?? AbortSignal.timeout(options.timeoutMs ?? 15_000);

  for (let hop = 0; ; hop += 1) {
    const checked = validatePublicHttpsUrl(url);
    if (!checked.ok) throw new SsrfBlockedError(checked.error, checked.code);

    const res = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const req = https.request(
        checked.url,
        { method, headers: Object.fromEntries(headers), lookup: lookup as never, signal },
        resolve,
      );
      req.on('error', reject);
      if (body !== undefined) req.write(body);
      req.end();
    });

    const status = res.statusCode ?? 502;
    const location = res.headers.location;
    if (status >= 300 && status < 400 && location) {
      res.resume();
      if (init.redirect === 'error') throw new SsrfBlockedError('Redirects are not permitted.', 'INVALID_URL');
      if (init.redirect === 'manual' || hop >= maxRedirects) {
        if (hop >= maxRedirects && init.redirect !== 'manual') {
          throw new SsrfBlockedError('Too many redirects.', 'INVALID_URL');
        }
      } else {
        url = new URL(location, checked.url).toString();
        if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
          method = 'GET';
          body = undefined;
        }
        // Never forward credentials to a different origin.
        if (new URL(url).origin !== checked.url.origin) {
          headers.delete('authorization');
          headers.delete('cookie');
          headers.delete('x-api-key');
        }
        continue;
      }
    }

    let received = 0;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        res.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received > maxBytes) {
            controller.error(new SsrfBlockedError('Response exceeds the size limit.', 'INVALID_URL'));
            res.destroy();
            return;
          }
          controller.enqueue(new Uint8Array(chunk));
        });
        res.on('end', () => controller.close());
        res.on('error', (err) => controller.error(err));
      },
      cancel() {
        res.destroy();
      },
    });
    const responseHeaders = new Headers();
    for (const [k, v] of Object.entries(res.headers)) {
      if (Array.isArray(v)) for (const item of v) responseHeaders.append(k, item);
      else if (v !== undefined) responseHeaders.set(k, v);
    }
    const nullBody = status === 204 || status === 205 || status === 304 || method === 'HEAD';
    if (nullBody) res.resume();
    return new Response(nullBody ? null : stream, {
      status,
      statusText: res.statusMessage,
      headers: responseHeaders,
    });
  }
}
