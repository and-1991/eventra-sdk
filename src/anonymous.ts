// The anonymous id: who a visitor is before they sign in. The browser SDK makes one per browser, keeps it in
// localStorage and in a first-party cookie, and sends it with every event; the first event that carries it
// together with a userId tells Eventra who that visitor is. The cookie is what lets a server (or a serverless
// function) name the same visitor: it reads the id from the request, see `anonymousIdFromRequest()`.

/** The cookie that holds the anonymous id in the browser, readable by your own server on the same site. */
export const ANONYMOUS_COOKIE_NAME = "eventra_aid";

const ANONYMOUS_COOKIE_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;
// the same rule as the ingest API: anything else is dropped there, so it is not sent
const ANONYMOUS_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/** The id when it is a usable anonymous id (8-64 characters of A-Z a-z 0-9 _ -), otherwise `undefined`. */
export function validAnonymousId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return ANONYMOUS_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

export function createAnonymousId(uuid: () => string): string {
  return `anon_${uuid()}`;
}

function parseCookies(header: string): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 1) continue;
    const name = part.slice(0, eq).trim();
    if (cookies.has(name)) continue; // the first one, as a server framework reads it
    let value = part.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      value = decodeURIComponent(value);
    } catch {
      /* keep the raw text */
    }
    cookies.set(name, value);
  }
  return cookies;
}

/** The anonymous id kept in this browser's cookie, if there is a usable one. */
export function readAnonymousCookie(): string | undefined {
  try {
    if (typeof document === "undefined") return undefined;
    return validAnonymousId(parseCookies(document.cookie).get(ANONYMOUS_COOKIE_NAME));
  } catch {
    return undefined;
  }
}

/** Keeps the id in a first-party cookie (a year, `SameSite=Lax`, `Secure` on https). Never throws. */
export function writeAnonymousCookie(id: string): void {
  try {
    if (typeof document === "undefined") return;
    const secure = typeof location !== "undefined" && location.protocol === "https:" ? "; Secure" : "";
    document.cookie = `${ANONYMOUS_COOKIE_NAME}=${encodeURIComponent(id)}; Max-Age=${ANONYMOUS_COOKIE_MAX_AGE_SECONDS}; Path=/; SameSite=Lax${secure}`;
  } catch {
    /* cookies blocked */
  }
}

/**
 * Removes the cookie an earlier visit wrote, when there is one (same `Path=/`, so the browser drops that cookie).
 * Used when the page no longer wants it kept: `anonymousIdCookie: false`, `persistQueue: false` or
 * `anonymousId: false`. Writes nothing when there is no such cookie. Never throws.
 */
export function clearAnonymousCookie(): void {
  try {
    if (typeof document === "undefined") return;
    if (!parseCookies(document.cookie).has(ANONYMOUS_COOKIE_NAME)) return;
    const secure = typeof location !== "undefined" && location.protocol === "https:" ? "; Secure" : "";
    document.cookie = `${ANONYMOUS_COOKIE_NAME}=; Max-Age=0; Path=/; SameSite=Lax${secure}`;
  } catch {
    /* cookies blocked */
  }
}

function headerValue(headers: unknown, name: string): string | undefined {
  if (headers === null || typeof headers !== "object") return undefined;
  const h = headers as { get?: unknown } & Record<string, unknown>;
  // a Fetch `Headers` (Next.js, Hono, Workers, Deno, Bun)
  if (typeof h.get === "function") {
    const v = (h.get as (n: string) => unknown).call(headers, name);
    return typeof v === "string" ? v : undefined;
  }
  // Node's IncomingMessage and Express: lower-case names
  const v = h[name] ?? h[name.toLowerCase()];
  if (typeof v === "string") return v;
  return Array.isArray(v) && typeof v[0] === "string" ? v.join("; ") : undefined;
}

/**
 * The anonymous id of the visitor who made a request, from the `eventra_aid` cookie the browser SDK keeps.
 * Takes what your framework gives you: a Node `IncomingMessage`, an Express request (also with `cookie-parser`),
 * a Fetch `Request` or `Headers`, a Next.js `cookies()` store (awaited in Next.js 15 and later), or the raw `Cookie` header text. Returns
 * `undefined` when there is no usable id, and never throws.
 */
let warnedPromise = false;

const isThenable = (value: unknown): boolean =>
  value !== null &&
  (typeof value === "object" || typeof value === "function") &&
  typeof (value as { then?: unknown }).then === "function";

// Next.js 15 made `cookies()` async: passing it without `await` used to give no id, silently, on every request
function warnPromise() {
  if (warnedPromise || typeof console === "undefined") return;
  warnedPromise = true;
  console.warn(
    "Eventra: anonymousIdFromRequest() / withRequest() got a Promise, so the visitor's anonymous id is not read - in Next.js 15 and later pass `await cookies()`",
  );
}

export function anonymousIdFromRequest(request: unknown): string | undefined {
  try {
    if (isThenable(request)) {
      warnPromise();
      return undefined;
    }
    if (typeof request === "string") {
      return validAnonymousId(parseCookies(request).get(ANONYMOUS_COOKIE_NAME));
    }
    if (request === null || typeof request !== "object") return undefined;
    const r = request as { cookies?: unknown; headers?: unknown; get?: unknown };

    // a parsed cookies object (cookie-parser, Next.js `cookies()`, Hono, Fastify)
    const jar = r.cookies;
    if (isThenable(jar)) warnPromise();
    else if (jar !== null && typeof jar === "object") {
      const j = jar as { get?: unknown } & Record<string, unknown>;
      const v = typeof j.get === "function" ? (j.get as (n: string) => unknown).call(jar, ANONYMOUS_COOKIE_NAME) : j[ANONYMOUS_COOKIE_NAME];
      // Next.js returns { name, value }
      const text = typeof v === "object" && v !== null ? (v as { value?: unknown }).value : v;
      const id = validAnonymousId(text);
      if (id) return id;
    }

    const header = headerValue(r.headers, "cookie") ?? (typeof r.get === "function" ? headerValue(request, "cookie") : undefined);
    if (header) return validAnonymousId(parseCookies(header).get(ANONYMOUS_COOKIE_NAME));

    // a bare cookie store, which is what Next.js `cookies()` gives (`await` it first in Next.js 15 and later):
    // `get(name)` returns `{ name, value }`, not the `Cookie` header text
    if (typeof r.get === "function") {
      const v = (r.get as (n: string) => unknown).call(request, ANONYMOUS_COOKIE_NAME);
      return validAnonymousId(typeof v === "object" && v !== null ? (v as { value?: unknown }).value : v);
    }
    return undefined;
  } catch {
    return undefined;
  }
}
