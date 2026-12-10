import http from "node:http";
import os from "node:os";
import { SESSION_COOKIE, parseCookies, verifySession } from "./auth.js";
import { normalizeAuthority, publicHostAllowedIn } from "./authority.js";
import { isLoopback } from "./daemon.js";

function withPort(address: string, port: number): string {
  const clean = address.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  return clean.includes(':') ? `[${clean}]:${port}` : `${clean}:${port}`;
}

/** `127.0.0.1:<port>`, `localhost:<port>` and `[::1]:<port>` always pass. */
export function loopbackAuthorities(port: number): string[] {
  return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
}

/** True when the socket peers with this machine, including the IPv4-mapped form. */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const value = address.trim().toLowerCase();
  return value === '::1' || value === '::ffff:127.0.0.1' || value.startsWith('127.');
}

/** A tunnel or reverse proxy always names the client; a local call never does. */
export function isProxyForwarded(req: http.IncomingMessage): boolean {
  return Boolean(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.headers.forwarded);
}

function localAddresses(): string[] {
  const out: string[] = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (!entry.internal) out.push(entry.address);
    }
  }
  return out;
}

export interface AuthorityOptions {
  host: string;
  port: number;
  /** Injected in tests so the allowlist does not depend on the machine running them. */
  addresses?: string[];
  hostname?: string;
}

/**
 * The local Host allowlist follows the bind address: loopback names, then the concrete LAN
 * address, or every local address plus the machine name for a wildcard bind. A tunnel or
 * reverse proxy adds its own authorities through `--public-host`, kept in a separate set so
 * the two can never widen each other.
 */
export function allowedAuthorities(options: AuthorityOptions): Set<string> {
  const { host, port } = options;
  const allowed = new Set(loopbackAuthorities(port));
  const bind = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const wildcard = bind === '0.0.0.0' || bind === '::' || bind === '*' || bind === '';
  // Binding loopback keeps the strict list: a machine name there only invites rebinding.
  if (isLoopback(bind)) return allowed;
  if (!wildcard) {
    allowed.add(normalizeAuthority(withPort(bind, port)));
    return allowed;
  }
  for (const address of options.addresses ?? localAddresses()) {
    allowed.add(normalizeAuthority(withPort(address, port)));
  }
  const name = (options.hostname ?? os.hostname()).trim().toLowerCase();
  if (name) {
    allowed.add(`${name}:${port}`);
    allowed.add(`${name}.local:${port}`);
  }
  return allowed;
}

/** A DNS-rebinding request carries a foreign Host, so only authorities we own pass. */
export function hostAllowedIn(allowed: Set<string>, hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  return allowed.has(normalizeAuthority(hostHeader));
}

export function hostAllowed(hostHeader: string | undefined, port: number): boolean {
  return hostAllowedIn(new Set(loopbackAuthorities(port)), hostHeader);
}

/**
 * A cross-site POST carries its own Origin; a missing Origin (curl, tests) is fine.
 * `https:` belongs to a public authority and `http:` to a local one, so a public host cannot
 * be posted to over plain http and a loopback address cannot pretend to be https.
 */
export function originAllowedIn(
  allowed: Set<string>,
  originHeader: string | undefined,
  publicAllowed?: Set<string>,
): boolean {
  if (!originHeader) return true;
  let parsed: URL;
  try {
    parsed = new URL(originHeader.trim());
  } catch {
    return false;
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return false;
  if (parsed.protocol === 'https:') {
    return publicAllowed ? publicHostAllowedIn(publicAllowed, parsed.host) : false;
  }
  if (parsed.protocol !== 'http:') return false;
  return hostAllowedIn(allowed, parsed.host);
}

/** A Host is acceptable when either allowlist owns it, each through its own canonical form. */
export function hostAllowedFor(
  allowed: Set<string>,
  publicAllowed: Set<string> | undefined,
  hostHeader: string | undefined,
): boolean {
  if (hostAllowedIn(allowed, hostHeader)) return true;
  return publicAllowed ? publicHostAllowedIn(publicAllowed, hostHeader) : false;
}

export function originAllowed(originHeader: string | undefined, port: number): boolean {
  return originAllowedIn(new Set(loopbackAuthorities(port)), originHeader);
}

export interface AuthorizeInput {
  method: string;
  host: string | undefined;
  origin: string | undefined;
  /** Raw `Cookie` header. */
  cookie: string | undefined;
  /** Secret from `web.json`; null when no password was ever set. */
  secret: string | null;
  allowed: Set<string>;
  /** Authorities a tunnel forwards for; absent keeps the loopback-only behaviour. */
  publicAllowed?: Set<string>;
  now?: number;
}

export interface AuthorizeResult {
  ok: boolean;
  status: number;
  reason: string;
}

/** Host first, then Origin, then the signed session cookie. */
export function authorize(input: AuthorizeInput): AuthorizeResult {
  if (!hostAllowedFor(input.allowed, input.publicAllowed, input.host)) {
    return { ok: false, status: 403, reason: `host "${input.host ?? ''}" không phải địa chỉ intec web bind` };
  }
  if (input.method !== 'GET' && input.method !== 'HEAD'
    && !originAllowedIn(input.allowed, input.origin, input.publicAllowed)) {
    return { ok: false, status: 403, reason: `origin "${input.origin ?? ''}" không phải dashboard này` };
  }
  if (!input.secret) {
    return { ok: false, status: 401, reason: 'intec web chưa đặt mật khẩu: chạy `intec web passwd`' };
  }
  const session = parseCookies(input.cookie)[SESSION_COOKIE];
  if (!session) return { ok: false, status: 401, reason: 'cần đăng nhập: mở /login' };
  if (!verifySession(input.secret, session, input.now)) {
    return { ok: false, status: 401, reason: 'phiên không hợp lệ hoặc đã hết hạn: đăng nhập lại ở /login' };
  }
  return { ok: true, status: 200, reason: '' };
}

