/**
 * Authority text handling for `intec web`.
 *
 * The same string is a `--public-host` value, a `Host` header, or the host part of an
 * `Origin`. One canonical form on both sides keeps the allowlist comparable, and one
 * validator rejects anything a browser would never send.
 */

export interface SplitAuthority {
  /** Host part as written, brackets included for an IPv6 literal. */
  host: string;
  /** Digits after the last colon, or null when there is no port. */
  port: string | null;
}

/** `[::1]:4317` keeps its brackets; `host.:443` keeps its trailing dot until normalized. */
export function splitAuthority(value: string): SplitAuthority {
  const trimmed = value.trim();
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end > 0) {
      const rest = trimmed.slice(end + 1);
      return { host: trimmed.slice(0, end + 1), port: rest.startsWith(':') ? rest.slice(1) : null };
    }
  }
  const colon = trimmed.lastIndexOf(':');
  if (colon < 0) return { host: trimmed, port: null };
  return { host: trimmed.slice(0, colon), port: trimmed.slice(colon + 1) };
}

/** Lowercase, then drop at most one trailing dot on the host, with or without a port. */
export function normalizeAuthority(value: string): string {
  const { host, port } = splitAuthority(value);
  const lowered = host.toLowerCase().replace(/\.$/, '');
  return port === null ? lowered : `${lowered}:${port.trim()}`;
}

function canonicalHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, '');
}

/** True for `1..65535`; a number out of range or a non-numeric port is not a port. */
function canonicalPort(port: string): string | null {
  const digits = port.trim();
  if (!/^\d+$/.test(digits)) return null;
  const numeric = Number(digits);
  if (!Number.isInteger(numeric) || numeric < 1 || numeric > 65535) return null;
  return String(numeric);
}

/**
 * The comparable form of a public authority. `:443` is the https default, so it is the
 * same authority as the bare host and both sides drop it; any other port is kept.
 */
export function canonicalPublicAuthority(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const { host, port } = splitAuthority(trimmed);
  const name = canonicalHost(host);
  if (name === '') return null;
  if (port === null) return name;
  const digits = canonicalPort(port);
  if (digits === null) return null;
  return digits === '443' ? name : `${name}:${digits}`;
}

/** A `Host` header matches a public authority only through the canonical form. */
export function publicHostAllowedIn(publicAllowed: Set<string>, hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const canonical = canonicalPublicAuthority(hostHeader);
  return canonical !== null && publicAllowed.has(canonical);
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function validIpv4(host: string): boolean {
  const match = IPV4.exec(host);
  if (!match) return false;
  return match.slice(1).every((part) => {
    if (part.length > 1 && part.startsWith('0')) return false;
    return Number(part) <= 255;
  });
}

/** ASCII DNS name: `<= 253` characters, labels of `[a-z0-9-]` that start and end alphanumeric. */
function validHostname(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  return host.split('.').every((label) => LABEL.test(label));
}

/** Anything a shell, URL parser or browser would reinterpret is refused before it is stored. */
const FORBIDDEN = /[\s"'\\$%?#@*/[\]:]/;

function invalid(value: string): Error {
  // Escaped, so a value carrying a newline or a quote still prints as exactly one line.
  return new Error(
    `--public-host ${JSON.stringify(value)} không hợp lệ: chỉ nhận host hoặc host:port (ví dụ intec.example.com hoặc intec.example.com:8443), không nhận scheme, path, IPv6 hay ký tự lạ`,
  );
}

/** Fail fast at the CLI edge: the value is printed, never a stack trace. */
export function assertPublicHosts(values: string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    // Whitespace anywhere is refused instead of trimmed away, so a pasted URL prefix cannot hide.
    if (value === '' || /\s/.test(value)) throw invalid(value);
    const trimmed = value.trim();
    // `:port` is the only colon a value may contain, so split first and validate the host.
    const split = splitAuthority(trimmed);
    const host = split.host.trim().toLowerCase().replace(/\.$/, '');
    if (host === '' || split.host.includes('[') || split.host.includes(']')) throw invalid(value);
    if (FORBIDDEN.test(host)) throw invalid(value);
    if (!validIpv4(host) && !validHostname(host)) throw invalid(value);
    if (split.port !== null) {
      if (split.port.trim() === '' || canonicalPort(split.port) === null) throw invalid(value);
    }
    const canonical = canonicalPublicAuthority(trimmed);
    if (canonical === null || out.includes(canonical)) continue;
    out.push(canonical);
  }
  return out;
}

/** Server side: canonicalize whatever reached this process, and keep the first of a repeat. */
export function normalizePublicHosts(values: string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    const canonical = canonicalPublicAuthority(value);
    if (canonical === null || out.includes(canonical)) continue;
    out.push(canonical);
  }
  return out;
}
