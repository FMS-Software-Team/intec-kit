import crypto from "node:crypto";
import http from "node:http";
import {
  SESSION_COOKIE, SESSION_TTL_MS, issueSession, loadAuth, parseCookies,
  sessionCookie, verifyPassword, verifySession, type LoginLimiter,
} from "./auth.js";
import { type WebMode } from "./daemon.js";
import { originAllowedIn } from "./origin.js";
import { safeJsonParse } from "./snapshot.js";

export const STATIC_SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex",
};

export interface LoginDeps {
  home: string;
  limiter: LoginLimiter;
  localAllowed: Set<string>;
  publicAllowed: Set<string>;
  hostAllowedNow: (hostHeader: string | undefined) => boolean;
  secureLogin: (req: http.IncomingMessage) => boolean;
  readText: (req: http.IncomingMessage) => Promise<string>;
}

export async function handleLoginRequest(req: http.IncomingMessage, res: http.ServerResponse, deps: LoginDeps): Promise<void> {
  // The login form is the only page a stranger can reach, so the Host is checked first.
  if (!deps.hostAllowedNow(req.headers.host)) {
    res.writeHead(403, {
      ...STATIC_SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store",
    }).end("forbidden");
    return;
  }
  const ip = req.socket.remoteAddress ?? "unknown";
  const config = loadAuth(deps.home);
  if ((req.method ?? "GET") === "GET") {
    if (config) {
      const session = parseCookies(req.headers.cookie)[SESSION_COOKIE] ?? "";
      if (session && verifySession(config.secret, session)) {
        res.writeHead(303, { location: "/", "cache-control": "no-store" }).end();
        return;
      }
    }
    sendLoginPage(res, 200, { passwordSet: config !== null });
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { allow: "GET, POST", "content-type": "text/plain; charset=utf-8" }).end("method not allowed");
    return;
  }
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
  if (!originAllowedIn(deps.localAllowed, origin, deps.publicAllowed)) {
    // A login POST is a state change; a foreign origin must not pick the session.
    sendLoginPage(res, 403, { passwordSet: config !== null, error: "origin không phải dashboard này" });
    return;
  }
  if (!config) {
    sendLoginPage(res, 503, { passwordSet: false });
    return;
  }
  if (!deps.limiter.allow(ip)) {
    sendLoginPage(res, 429, {
      passwordSet: true,
      error: `quá nhiều lần đăng nhập sai; thử lại sau ${deps.limiter.retryAfterSeconds(ip)} giây`,
    });
    return;
  }
  let password: string;
  try {
    const text = await deps.readText(req);
    const type = String(req.headers["content-type"] ?? "");
    password = type.includes("application/json")
      ? String((safeJsonParse(text) as { password?: unknown }).password ?? "")
      : new URLSearchParams(text).get("password") ?? "";
  } catch (e) {
    sendLoginPage(res, 400, { passwordSet: true, error: e instanceof Error ? e.message : String(e) });
    return;
  }
  if (!verifyPassword(config, password)) {
    deps.limiter.fail(ip);
    sendLoginPage(res, 401, { passwordSet: true, error: "mật khẩu không đúng" });
    return;
  }
  deps.limiter.succeed(ip);
  res.writeHead(303, {
    location: "/",
    "set-cookie": sessionCookie(issueSession(config.secret), SESSION_TTL_MS, { secure: deps.secureLogin(req) }),
    "cache-control": "no-store",
  });
  res.end();
}

/** `INTEC_WEB_MODE` is set by the detached launcher and by the installed service unit. */
export function modeFromEnv(value = process.env.INTEC_WEB_MODE): WebMode {
  if (value === 'detached') return 'detached';
  if (value === 'service') return 'service';
  return 'foreground';
}

/** The control key is a bearer secret, so compare without leaking its prefix. */
export function sameControlKey(provided: string, expected: string): boolean {
  const left = Buffer.from(provided, 'utf-8');
  const right = Buffer.from(expected, 'utf-8');
  if (left.length !== right.length || right.length === 0) return false;
  return crypto.timingSafeEqual(left, right);
}

export interface LoginPageOptions {
  error?: string;
  passwordSet: boolean;
}

const LOGIN_STYLE = `
  :root { color-scheme: dark }
  * { box-sizing: border-box }
  html, body { background:#101218 }
  body { margin:0; min-height:100vh; display:grid; place-items:center;
    padding: calc(1.5rem + env(safe-area-inset-top, 0px)) max(1.5rem, env(safe-area-inset-right, 0px))
      calc(1.5rem + env(safe-area-inset-bottom, 0px)) max(1.5rem, env(safe-area-inset-left, 0px));
    background:#101218; color:#e9eaee; font:16px/1.5 ui-sans-serif, system-ui, sans-serif }
  form { width:min(92vw, 22rem); padding:1.5rem; border:1px solid #2d3342; border-radius:10px; background:#161a22 }
  h1 { margin:0 0 .35rem; font-size:1.05rem }
  p { margin:0 0 1rem; color:#a8adb8; font-size:.85rem }
  label { display:block; margin-bottom:.35rem; font-size:.8rem; color:#a8adb8 }
  input { width:100%; min-height:44px; padding:.6rem .7rem; border-radius:6px; border:1px solid #2d3342;
    background:#101218; color:inherit; font:inherit; font-size:16px }
  button { margin-top:1rem; width:100%; min-height:44px; padding:.6rem .7rem; border-radius:6px; border:0;
    background:#5ce0a8; color:#101218; font:inherit; font-weight:600; cursor:pointer }
  .error { margin:.85rem 0 0; color:#f87171; font-size:.85rem }
  code { background:#101218; border:1px solid #2d3342; border-radius:4px; padding:.1rem .3rem; font-size:.78rem }
`;

/** Server-rendered so the SPA never loads before a password is accepted. */
export function renderLoginPage(options: LoginPageOptions): string {
  const body = options.passwordSet
    ? `<form method="post" action="/login">
      <h1>intec web</h1>
      <p>Nhập mật khẩu đã đặt bằng <code>intec web passwd</code>.</p>
      <label for="password">Mật khẩu</label>
      <input id="password" name="password" type="password" autocomplete="current-password" autofocus required>
      <button type="submit">Đăng nhập</button>
      ${options.error ? `<p class="error">${escapeHtml(options.error)}</p>` : ''}
    </form>`
    : `<form method="post" action="/login">
      <h1>Chưa đặt mật khẩu</h1>
      <p>Chạy <code>intec web passwd</code> trong terminal để đặt mật khẩu, rồi tải lại trang này.</p>
      ${options.error ? `<p class="error">${escapeHtml(options.error)}</p>` : ''}
    </form>`;
  return `<!doctype html>
<html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#101218">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="intec web">
<title>intec web · Đăng nhập</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>${LOGIN_STYLE}</style></head>
<body>${body}</body></html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function sendLoginPage(res: http.ServerResponse, status: number, options: LoginPageOptions): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-robots-tag': 'noindex',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    // No script at all: the form posts, and only the manifest and icons load beside it.
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; manifest-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
  res.end(renderLoginPage(options));
}
