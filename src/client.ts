import { TrackerOptions, TrackEvent, SdkInfo, TrackOptions, EventraScope, FlushResult } from "./types";
import {
  Diagnostics,
  DiagnosticsReport,
  FailedReason,
  MemoryStore,
  SharedStore,
} from "./diagnostics";
import { joinProcessExit, type Proc } from "./process-exit";
import {
  anonymousIdFromRequest,
  clearAnonymousCookie,
  createAnonymousId,
  readAnonymousCookie,
  validAnonymousId,
  writeAnonymousCookie,
} from "./anonymous";

declare const __SDK_VERSION__: string | undefined;
declare const __EVENTRA_ENDPOINT__: string | undefined;

const SDK_NAME = "@eventra_dev/eventra-sdk";
// `__EVENTRA_ENDPOINT__`/`__SDK_VERSION__` are build-time constants substituted
// by the bundler (see tsup/vitest `define`). Under this package's test config
// (vitest.config.ts) they're always statically defined to a truthy string, so
// the `|| default` fallback below can't be exercised by any test - it only
// matters for a build that omits the define entirely.
/* v8 ignore next 3 */
const DEFAULT_ENDPOINT =
  (typeof __EVENTRA_ENDPOINT__ !== "undefined" && __EVENTRA_ENDPOINT__) ||
  "https://api.eventra.dev/api/v1/ingest/batch";
/* v8 ignore next 2 */
const SDK_VERSION =
  (typeof __SDK_VERSION__ !== "undefined" && __SDK_VERSION__) || "0.0.0-dev";

// Everything a tracker keeps in localStorage or shares between tabs is named per API key (the name ends with a
// hash of the key, never the key itself), so two Eventra projects on one site (an app and a third-party widget,
// say) never send each other's events, and never share a user, a leader tab or delivery counters.
const LEADER_KEY_PREFIX = "__eventra_leader__";
const LEADER_TTL_MS = 4000;
const QUEUE_KEY_PREFIX = "__eventra_q__";
const DIAGNOSTICS_KEY_PREFIX = "__eventra_d__";
// the user set by identify(), kept so a reload does not send the first events without it
const USER_KEY_PREFIX = "__eventra_u__";
// the anonymous id of this browser (see anonymous.ts), kept like the user: per project, shared by every tab
const ANON_KEY_PREFIX = "__eventra_a__";
const CHANNEL_NAME_PREFIX = "eventra-sdk:";
// up to SDK 2.1.0 one queue held the events of every API key of the site. The first tracker that loads takes
// what an earlier visit left there (whose key is unknown) and removes it, so those events are delivered once.
const LEGACY_QUEUE_KEY = "__eventra_q__";
const LEGACY_DIAGNOSTICS_KEY = "__eventra_d__";

const MAX_EVENT_NAME = 64;
const MAX_USER_ID = 120;
const MAX_PROPERTIES_JSON_BYTES = 32_000;
const MAX_PROPERTIES_DEPTH = 8;
const DEFAULT_MAX_PAYLOAD_BYTES = 60_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;
const FETCH_TIMEOUT_MS = 5000;
const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_COOLDOWN_MS = 5000;
const CIRCUIT_COOLDOWN_MAX_MS = 60_000;
const RETRY_AFTER_MAX_MS = 30_000;
// How long a burst of track() calls is coalesced into one localStorage write.
// A crash inside this window (not a normal tab close: pagehide, hidden and
// shutdown() write immediately) can lose the events tracked in it.
const PERSIST_DEBOUNCE_MS = 50;
// A queued event kept in localStorage longer than this is dropped when it is
// loaded again. The server only remembers idempotency keys for 30 days, so an
// event that was delivered during pagehide (whose response is never seen) and
// is re-sent by a visitor who returns after a long time could otherwise be
// accepted a second time.
const PERSISTED_EVENT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
// The most the queue may take in localStorage, in characters of JSON (browsers count the quota of about
// 5M per site in characters). The storage is shared with the host app, whose own writes must keep working:
// past this, only the newest events are written, the rest stay in the in-memory queue.
const PERSISTED_QUEUE_MAX_CHARS = 1_000_000;
// the most a keepalive request may carry: Chrome and Firefox refuse more than 64 KiB
const KEEPALIVE_MAX_BYTES = 60_000;
// Keys of events already delivered, remembered so a stale copy in
// localStorage or from another tab cannot put them back in the queue.
const DELIVERED_KEYS_MAX = 10_000;
// In the default `independent` mode every tab holds every tab's events (so the events of a tab that closes
// are not lost). An event another open tab just announced is left to that tab this long: it sends within
// its flush interval and tells the others it was delivered. Sent by everyone at once, each event went out
// once per open tab. Events read from storage (an earlier page, a closed tab) are sent at once, as before.
const LIVE_TAB_GRACE_MS = 15_000;
const LIVE_TAB_KEYS_MAX = 10_000;
// identifyHint: how many events without a user id, from the start, before the one warning
const IDENTIFY_HINT_AFTER = 50;

let activeInstances = 0;
let warnedMultipleInstances = false;

// one instance fewer; the warning above can come again once none is left
function instanceGone() {
  activeInstances = Math.max(0, activeInstances - 1);
  if (activeInstances === 0) warnedMultipleInstances = false;
}

// ================= RUNTIME =================
type Runtime = "browser" | "node" | "edge" | "serverless" | "unknown";

/**
 * Platforms that may freeze or throttle the process once a response is sent, so a batch waiting for the timer can
 * sit there until the next request: AWS Lambda, Google Cloud Run and Cloud Functions, Firebase Functions (both set `K_SERVICE`; 1st gen sets `FUNCTION_TARGET`) and Azure Functions.
 */
const SERVERLESS_ENV = ["AWS_LAMBDA_FUNCTION_NAME", "K_SERVICE", "FUNCTION_TARGET", "FUNCTIONS_WORKER_RUNTIME"] as const;

function detectRuntime(): Runtime {
  const g = globalThis as typeof globalThis & {
    EdgeRuntime?: unknown;
    process?: { env?: Record<string, string>; versions?: { node?: string } };
  };

  if (g.EdgeRuntime) return "edge";
  // Cloudflare Workers (workerd): no `EdgeRuntime`, and with nodejs_compat a `process.versions.node` as well
  if ((g as { navigator?: { userAgent?: unknown } }).navigator?.userAgent === "Cloudflare-Workers") return "edge";
  if (hasBrowserEvents()) return "browser";
  if (onServerlessPlatform(g.process?.env)) return "serverless";
  if (g.process?.versions?.node) return "node";

  return "unknown";
}

function onServerlessPlatform(env: Record<string, string> | undefined): boolean {
  try {
    return env !== undefined && SERVERLESS_ENV.some((name) => Boolean(env[name]));
  } catch {
    // Deno without --allow-env refuses to read the environment
    return false;
  }
}

/**
 * A global `window` alone does not make a browser: React Native defines `window` without `addEventListener`,
 * and Deno 1.x has `window` without `document`. The browser mode needs both event targets.
 */
function hasBrowserEvents(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      window !== null &&
      typeof window.addEventListener === "function" &&
      typeof document !== "undefined" &&
      document !== null &&
      typeof document.addEventListener === "function"
    );
  } catch {
    return false;
  }
}

/** Adds a listener and returns how to remove it; a target without the API is skipped instead of throwing. */
function listen(target: unknown, type: string, listener: (e: never) => void): () => void {
  const t = target as {
    addEventListener?: (type: string, listener: unknown) => void;
    removeEventListener?: (type: string, listener: unknown) => void;
  } | null | undefined;
  try {
    // only called for the targets the browser runtime was detected by, so this is a last guard
    /* v8 ignore next */
    if (!t || typeof t.addEventListener !== "function") return () => undefined;
    t.addEventListener(type, listener);
  } catch {
    return () => undefined;
  }
  return () => {
    try {
      t.removeEventListener?.(type, listener);
    } catch {
      /* nothing to remove */
    }
  };
}

// ================= HELPERS =================
function uuidV4(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }

  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  // No Web Crypto (Node 18 without the global, odd runtimes): `track()` must
  // never throw, so fall back to a random v4-shaped id. The key only has to be
  // unique per event for server-side dedup, it is not a secret.
  const bytes = new Uint8Array(16);
  // Stryker disable next-line EqualityOperator: equivalent, a Uint8Array ignores a write past its end
  for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  let t = Date.now();
  // Stryker disable next-line EqualityOperator: equivalent until the year 10889, when Date.now() first needs a 7th byte
  for (let i = 0; i < 6; i++) {
    bytes[i] ^= t & 0xff;
    t = Math.floor(t / 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const MAX_TIMER_MS = 2_147_483_647;
// delivery attempts per batch: a billion would be a way to never give up, not a setting
const MAX_RETRIES = 20;
// the ingest API refuses a batch of more than 500 events with 400, which would drop the whole batch
const MAX_BATCH_SIZE = 500;

function isUrl(value: string): boolean {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

function warn(message: string): void {
  if (typeof console !== "undefined") console.warn(message);
}

/**
 * A relative endpoint (`/eventra/ingest`, a first-party path that a reverse proxy forwards to Eventra, which also
 * keeps ad blockers away) made absolute against the page it runs on. Only in a browser: elsewhere there is
 * no page to resolve it against. Returns undefined when it cannot be resolved or is not http(s).
 */
function resolveRelativeEndpoint(value: string): string | undefined {
  try {
    if (typeof location === "undefined" || typeof location.href !== "string") return undefined;
    const url = new URL(value, location.href);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function warnOption(name: string, value: unknown, fallback: unknown): void {
  warn(`Eventra: option "${name}" is invalid (${String(value)}), using ${String(fallback)}`);
}

/**
 * A numeric option that must be a finite number of at least `min` (and at most `max`). Anything else
 * (NaN, a string, a negative number, Infinity) used to be accepted and silently stop delivery; it now
 * falls back to the default with one warning.
 */
function numberOption(name: string, value: unknown, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined) return fallback;
  if (typeof value === "number" && Number.isFinite(value) && value >= min && value <= max) return value;
  warnOption(name, value, fallback);
  return fallback;
}

/**
 * Runs a callback of the integrator. It must never break the SDK: a throw, or a rejected promise from an
 * async callback, is swallowed (the SDK keeps working and the batch is not retried because of it).
 */
function callSafely<A extends unknown[]>(callback: ((...args: A) => unknown) | undefined, ...args: A): void {
  if (!callback) return;
  try {
    const result = callback(...args);
    if (result && typeof (result as Promise<unknown>).catch === "function") {
      (result as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    /* an integrator's callback must not break delivery */
  }
}

/**
 * Rejects when `signal` aborts (it is fresh, not aborted yet) even if `fetch` itself ignores it: a custom `fetchImpl` that does not honour the
 * signal would otherwise hold the SDK forever, since the request deadline works only through the signal.
 */
function raceAbort<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(Object.assign(new Error("Eventra: request timed out"), { name: "AbortError" }));
    signal.addEventListener("abort", onAbort, { once: true });
    request.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Only the status and headers are used: close the body so the connection is not held by a large unread reply. */
function discardBody(res: Response): void {
  try {
    const closing = res.body?.cancel?.();
    if (closing && typeof closing.catch === "function") closing.catch(() => undefined);
  } catch {
    /* a reply without a readable body is fine */
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

// A cut must not leave half of a character outside the basic plane (an emoji, say): the server drops a lone
// surrogate, so the name or id it stores would differ from what was sent.
function cut(value: string, max: number): string {
  if (value.length <= max) return value;
  const end = value.charCodeAt(max - 1) >= 0xd800 && value.charCodeAt(max - 1) <= 0xdbff ? max - 1 : max;
  return value.slice(0, end);
}

/** A user id is a string; a number is written out, anything else (null, an object) means no user id. */
function normalizeUserId(value: unknown, max: number): string | undefined {
  // Stryker disable next-line ConditionalExpression: equivalent, Number.isFinite is false for anything but a number
  if (typeof value === "bigint" || (typeof value === "number" && Number.isFinite(value))) return cut(String(value), max);
  if (typeof value !== "string") return undefined;
  return cut(value, max);
}

/**
 * A user id that names someone: as in track(), not empty or only spaces, and not the text a missing id turns into
 * (`String(user?.id)` gives "undefined", JSON.stringify of a missing field "null").
 */
function identifiedUserId(value: unknown): string | undefined {
  const id = normalizeUserId(value, MAX_USER_ID);
  if (id === undefined) return undefined;
  const trimmed = id.trim();
  return trimmed && trimmed !== "undefined" && trimmed !== "null" ? id : undefined;
}

/** FNV-1a of the API key, in hex: names the stored user per project without putting the key itself in storage. */
function keyHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

/** React Native: one user per app, like a browser tab, though it has no `document`. */
// Stryker disable OptionalChaining,BlockStatement: equivalent here; a missing navigator throws into the catch, and
// the catch's undefined is as falsy as false for the one caller
function isReactNative(): boolean {
  try {
    return (globalThis as { navigator?: { product?: unknown } }).navigator?.product === "ReactNative";
  } catch {
    return false;
  }
}
// Stryker restore OptionalChaining,BlockStatement

/**
 * `process.env.NODE_ENV` is written out in full so bundlers (Vite, webpack, esbuild) replace it when the app is
 * built; without the replacement a browser has no `process` (null here).
 */
function nodeEnv(): string | undefined | null {
  try {
    return process.env.NODE_ENV;
  } catch {
    return null;
  }
}

/**
 * During development, for the identify hint. A browser bundle counts as development unless built for production
 * (the bundler sets NODE_ENV). A server often has no NODE_ENV in production (Lambda, plain Docker), so there only an
 * explicit "development" counts. Test runs never count.
 */
function isDevelopment(server: boolean): boolean {
  const env = nodeEnv();
  if (env === null || env === "test") return false;
  return server ? env === "development" : env !== "production";
}

/**
 * Never throws - `track()` is called fire-and-forget from arbitrary call sites,
 * so a malformed name must degrade gracefully instead of crashing the caller.
 * Returns `null` for an empty name (event should be dropped); otherwise trims
 * and truncates to `MAX_EVENT_NAME`, matching the documented behavior.
 */
// Characters that show nothing, or change how the text around them is shown, so two names that look the same
// would be two events: control characters (tab included), the soft hyphen, zero-width spaces and joiners other
// than ZWJ / ZWNJ (those build emoji like 👨‍👩‍👧 and are needed in Persian and Indic scripts), direction marks
// and overrides, the BOM, Hangul fillers and the tag characters (U+E0000-E007F, used to hide text). The same list
// is in packages/cli (eventraSdk.ts) and in the ingest API (ingest-sanitize.ts). No `u` flag and no lookbehind,
// for older browsers.
// eslint-disable-next-line no-control-regex, no-misleading-character-class
const INVISIBLE_IN_NAME = /[\u0000-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\u3164\uFEFF\uFFA0\uFFF9-\uFFFB]|\uDB40[\uDC00-\uDC7F]/g;

// What the server removes from a name before storing it: the invisible characters above and half of a surrogate
// pair. Removed here first, so a name made only of those is dropped on its own instead of reaching the server empty,
// where it fails the whole batch with a 400. A loop for the halves: lookbehind would be a syntax error in Safari
// before 16.4.
function stripUnsafeForName(raw: string): string {
  const value = raw.replace(INVISIBLE_IN_NAME, "");
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0 || code === 0x0a || code === 0x0d) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i] + value[i + 1];
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += value[i];
  }
  return out;
}

function normalizeEventName(name: string): string | null {
  // Stryker disable next-line ConditionalExpression: equivalent, a non-string falls out as an empty name below (or throws into track()'s catch)
  if (typeof name !== "string") return null;
  const trimmed = stripUnsafeForName(name).trim();
  if (!trimmed) return null;
  // trimmed again after the cut: the CLI catalog holds the name the same way, so a name cut in the middle of a
  // space is the same event in both
  return cut(trimmed, MAX_EVENT_NAME).trimEnd();
}

// `attempt` is the 0-based index of the attempt that just failed, so the first
// retry waits about `base`, the second about `base * 2`, and so on.
function backoffMs(attempt: number, base: number): number {
  const exp = Math.min(DEFAULT_MAX_RETRY_DELAY_MS, base * 2 ** attempt);
  const jitter = exp * (0.5 + Math.random() * 0.5);
  return jitter;
}

// one encoder, created on first use (the global is still checked on every call)
let textEncoder: TextEncoder | undefined;

function utf8ByteLength(value: string): number {
  // Stryker disable next-line ConditionalExpression,BlockStatement: equivalent where Buffer exists (Node, the test runtime), which counts UTF-8 the same way
  if (typeof TextEncoder !== "undefined") {
    textEncoder ??= new TextEncoder();
    return textEncoder.encode(value).length;
  }
  const g = globalThis as { Buffer?: { byteLength: (s: string, enc: string) => number } };
  if (g.Buffer) {
    // Stryker disable next-line StringLiteral: equivalent, Buffer.byteLength counts UTF-8 by default
    return g.Buffer.byteLength(value, "utf8");
  }
  return value.length;
}

function isStoredEvent(e: unknown): e is TrackEvent {
  // Stryker disable next-line ConditionalExpression: equivalent, a non-object has no idempotencyKey and fails the next check
  if (e === null || typeof e !== "object") return false;
  const ev = e as Partial<TrackEvent>;
  return (
    typeof ev.idempotencyKey === "string" &&
    ev.idempotencyKey.length > 0 &&
    ev.idempotencyKey.length <= 100 &&
    // Stryker disable next-line ConditionalExpression: equivalent, a name that is not a string has no length and fails the next check
    typeof ev.name === "string" &&
    ev.name.length > 0 &&
    ev.name.length <= MAX_EVENT_NAME &&
    typeof ev.timestamp === "string" &&
    // Stryker disable next-line ConditionalExpression: equivalent, a user id that is not a string has no length to pass the check
    (ev.userId === undefined || (typeof ev.userId === "string" && ev.userId.length <= MAX_USER_ID)) &&
    // an event stored by an SDK before the anonymous id has none; anything else must be a usable id
    (ev.anonymousId === undefined || validAnonymousId(ev.anonymousId) !== undefined) &&
    (ev.properties === undefined || (ev.properties !== null && typeof ev.properties === "object" && !Array.isArray(ev.properties)))
  );
}

function mergeQueues(...queues: TrackEvent[][]): TrackEvent[] {
  const seen = new Set<string>();
  const out: TrackEvent[] = [];

  for (const q of queues) {
    for (const e of q) {
      // storage and other tabs are untrusted input: skip anything that is not
      // an event instead of throwing out of the constructor
      if (!isStoredEvent(e)) continue;
      if (seen.has(e.idempotencyKey)) continue;
      seen.add(e.idempotencyKey);
      // an event whose time cannot be read is kept (its age cannot be judged), but it is not sent as it is: the
      // server would refuse it, and a 4xx drops the whole batch it is in
      out.push(Number.isNaN(Date.parse(e.timestamp)) ? { ...e, timestamp: new Date().toISOString() } : e);
    }
  }

  return out;
}

/** The newest events of the queue that fit in PERSISTED_QUEUE_MAX_CHARS, as a JSON array in queue order. */
function persistedQueueJson(queue: TrackEvent[]): string {
  const parts: string[] = [];
  let chars = 2; // the brackets
  for (let i = queue.length - 1; i >= 0; i--) {
    let json: string;
    try {
      json = JSON.stringify(queue[i]);
    } catch {
      continue;
    }
    const next = chars + json.length + (parts.length ? 1 : 0);
    if (next > PERSISTED_QUEUE_MAX_CHARS) break;
    parts.push(json);
    chars = next;
  }
  return `[${parts.reverse().join(",")}]`;
}

// The depth walk visits shared references again for each path, so a fan-out of shared objects would take
// time that grows with fanout^depth; past this many visits the properties are too large anyway.
const MAX_PROPERTIES_NODES = 50_000;

function validateProperties(
  properties: unknown,
): Record<string, unknown> {
  // Properties are an object of values: a number, a string, a list or null is not (it used to pass through as is).
  if (
    // Stryker disable next-line all: equivalent, track() passes `properties ?? {}`, and any other non-object fails the toString check below
    properties === null ||
    // Stryker disable next-line all: equivalent, see the line above
    typeof properties !== "object" ||
    Array.isArray(properties) ||
    // a Date, a Map, a Set, a RegExp: objects, but not a bag of named values
    Object.prototype.toString.call(properties) !== "[object Object]"
  ) {
    // Stryker disable next-line StringLiteral: the message is never read, track() catches it and drops the event
    throw new Error("Eventra: properties must be an object");
  }
  // Own keys are listed once per object with Object.keys (what JSON.stringify sends). Listing the keys of an
  // object costs time for each of them whatever is used (V8 builds the whole list even for a `for...in` that
  // stops at once), so a huge object is listed only once and refused right after: past the node budget it could
  // never fit in MAX_PROPERTIES_JSON_BYTES anyway.
  const topKeys = Object.keys(properties as object);
  // Nothing to walk or measure for an empty object (the common case), but it is still copied: the caller
  // keeps its own object and may fill it in later.
  // Stryker disable next-line ConditionalExpression: equivalent, an empty object is walked and copied to the same {}
  if (topKeys.length === 0) return {};

  let visited = 0;
  const depth = (obj: unknown, level: number, keys?: string[]): void => {
    if (level > MAX_PROPERTIES_DEPTH) {
      // Stryker disable next-line StringLiteral: the message is never read
      throw new Error(`Eventra: properties exceed max depth (${MAX_PROPERTIES_DEPTH})`);
    }
    // Stryker disable next-line all: a speed guard only; past 50,000 values the JSON is far over the size limit and refused there
    if (++visited > MAX_PROPERTIES_NODES) {
      throw new Error("Eventra: properties are too large to check");
    }
    if (obj === null || typeof obj !== "object") return;
    if (Array.isArray(obj)) {
      // Stryker disable next-line all: a speed guard only, as above
      if (visited + obj.length > MAX_PROPERTIES_NODES) {
        throw new Error("Eventra: properties are too large to check");
      }
      for (const item of obj) depth(item, level + 1);
      return;
    }
    const own = keys ?? Object.keys(obj);
    // Stryker disable next-line all: a speed guard only, as above
    if (visited + own.length > MAX_PROPERTIES_NODES) {
      throw new Error("Eventra: properties are too large to check");
    }
    for (const key of own) depth((obj as Record<string, unknown>)[key], level + 1);
  };

  depth(properties, 0, topKeys);

  const json = JSON.stringify(properties);
  // Stryker disable next-line ConditionalExpression: equivalent, a plain object always serializes
  if (json === undefined || utf8ByteLength(json) > MAX_PROPERTIES_JSON_BYTES) {
    throw new Error(
      `Eventra: properties exceed max size (${MAX_PROPERTIES_JSON_BYTES} bytes)`,
    );
  }

  // Snapshot: the caller keeps its own object and may change it (even make it
  // circular) before the event is sent. What was validated is what is sent.
  const copy: unknown = JSON.parse(json);
  // an object with a toJSON() can serialize to something that is not an object
  if (copy === null || typeof copy !== "object" || Array.isArray(copy)) {
    // Stryker disable next-line StringLiteral: the message is never read
    throw new Error("Eventra: properties must be an object");
  }
  return copy as Record<string, unknown>;
}

// Seconds ("120") or an HTTP date; anything else (or a past date) is ignored.
// Capped so one odd header cannot park the queue for a long time.
function parseRetryAfterMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  // Stryker disable next-line MethodExpression: equivalent with fetch, whose Headers already strip the spaces around a value
  const trimmed = value.trim();
  let ms: number;
  // Stryker disable next-line Regex: equivalent, a value with other characters becomes NaN and is refused below
  if (/^\d+$/.test(trimmed)) {
    ms = Number(trimmed) * 1000;
  } else {
    const at = Date.parse(trimmed);
    // Stryker disable next-line ConditionalExpression: equivalent, NaN minus now is NaN, refused by the check below
    if (Number.isNaN(at)) return undefined;
    ms = at - Date.now();
  }
  // Stryker disable next-line EqualityOperator: equivalent, a wait of 0 is ignored by both callers
  if (!(ms > 0)) return undefined;
  return Math.min(ms, RETRY_AFTER_MAX_MS);
}

type PreparedBatch = {
  events: TrackEvent[];
  // counters that travel with this batch (optional envelope metadata)
  diagnostics?: DiagnosticsReport;
  // each event serialized exactly once, joined into the payload by send()
  json: string[];
  bytes: number;
};

class RetryableDeliveryError extends Error {
  constructor(
    message = "retryable delivery error",
    readonly retryAfterMs?: number,
    readonly reason: FailedReason = "server_error",
  ) {
    super(message);
    this.name = "RetryableDeliveryError";
  }
}

// the SDK was destroyed between two attempts: stop retrying, the batch is neither failed nor delivered
class DeliveryStopped extends Error {
  constructor() {
    super("delivery stopped by destroy()");
    this.name = "DeliveryStopped";
  }
}

// ================= STORAGE =================
class Storage {
  private enabled = false;

  constructor() {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem("__t", "1");
        localStorage.removeItem("__t");
        this.enabled = true;
      }
    } catch {
      /* private mode / blocked storage */
    }
  }

  // localStorage works here (not in Node, a blocked or private-mode browser)
  get isEnabled(): boolean {
    return this.enabled;
  }

  get(key: string): unknown {
    if (!this.enabled) return null;
    try {
      return JSON.parse(localStorage.getItem(key) || "null");
    } catch {
      return null;
    }
  }

  set(key: string, value: unknown) {
    let json: string;
    try {
      json = JSON.stringify(value);
    } catch {
      // only the diagnostics counters are written here, plain numbers and strings
      /* v8 ignore next */
      return;
    }
    this.setRaw(key, json);
  }

  setRaw(key: string, json: string) {
    if (!this.enabled) return;
    try {
      localStorage.setItem(key, json);
    } catch {
      /* quota exceeded */
    }
  }

  remove(key: string) {
    if (!this.enabled) return;
    try {
      localStorage.removeItem(key);
    } catch {
      /* ignore */
    }
  }
}

// ================= LEADER =================
/** Whether `localStorage` can be used at all: in a sandboxed iframe even looking at it throws a SecurityError. */
function storageAvailable(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage !== null;
  } catch {
    return false;
  }
}

class Leader {
  private tabId = uuidV4();
  private isLeader = false;
  private heartbeat?: ReturnType<typeof setInterval>;
  private election?: ReturnType<typeof setInterval>;
  private offStorage?: () => void;

  constructor(
    private readonly key: string,
    private onLeadershipChange?: (isLeader: boolean) => void,
  ) {
    if (!storageAvailable()) {
      this.isLeader = true;
      return;
    }

    this.tick();

    this.election = setInterval(() => this.tick(), LEADER_TTL_MS / 2);

    // Leader is only constructed in the browser runtime, so `window` exists; listen() still never throws
    /* v8 ignore next */
    this.offStorage = listen(typeof window !== "undefined" ? window : undefined, "storage", (e: StorageEvent) => {
      if (e.key === this.key) this.tick();
    });
  }

  private tick() {
    const was = this.isLeader;

    if (this.isLeader) {
      if (!this.verifyLease()) {
        this.isLeader = false;
      } else {
        this.renew();
      }
    } else {
      this.isLeader = this.tryAcquire();
      if (this.isLeader) {
        // This branch is only reached when isLeader was just flipped from
        // false to true. Whenever a tick() ends with isLeader false, the
        // check below (`!this.isLeader && this.heartbeat`) always clears
        // `heartbeat` back to undefined in that same tick - so on entry
        // here it can never already be set.
        /* v8 ignore else */
        if (!this.heartbeat) {
          this.heartbeat = setInterval(() => this.renew(), LEADER_TTL_MS / 2);
        }
      }
    }

    if (!this.isLeader && this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }

    if (was !== this.isLeader) {
      this.onLeadershipChange?.(this.isLeader);
    }
  }

  private tryAcquire(): boolean {
    try {
      const now = Date.now();
      const raw = localStorage.getItem(this.key);
      if (!raw) {
        this.renew();
        return true;
      }
      const parsed = JSON.parse(raw) as { ts: number; tabId: string };
      if (now - parsed.ts > LEADER_TTL_MS) {
        this.renew();
        return true;
      }
      if (parsed.tabId === this.tabId) {
        this.renew();
        return true;
      }
      return false;
    } catch {
      return true;
    }
  }

  private verifyLease(): boolean {
    try {
      const raw = localStorage.getItem(this.key);
      if (!raw) return false;
      const parsed = JSON.parse(raw) as { ts: number; tabId: string };
      return (
        parsed.tabId === this.tabId && Date.now() - parsed.ts <= LEADER_TTL_MS
      );
    } catch {
      return false;
    }
  }

  private renew() {
    try {
      localStorage.setItem(
        this.key,
        JSON.stringify({ ts: Date.now(), tabId: this.tabId }),
      );
    } catch {
      /* ignore */
    }
  }

  canSend() {
    return this.isLeader;
  }

  destroy() {
    if (this.election) clearInterval(this.election);
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.offStorage?.();
    if (this.isLeader && storageAvailable()) {
      try {
        const raw = localStorage.getItem(this.key);
        if (raw) {
          const parsed = JSON.parse(raw) as { tabId: string };
          if (parsed.tabId === this.tabId) {
            localStorage.removeItem(this.key);
          }
        }
      } catch {
        /* ignore */
      }
    }
  }
}

// ================= SDK =================
// The key is sent with every batch, so a plain http endpoint exposes it on the
// network. Not an error (an internal http collector is a legitimate setup);
// loopback is exempt.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function warnIfInsecureEndpoint(endpoint: string): void {
  if (typeof console === "undefined") return;
  try {
    const url = new URL(endpoint);
    if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname)) {
      console.warn(
        "Eventra: endpoint uses plain http, the API key is sent unencrypted - use https",
      );
    }
  } catch {
    /* a relative or malformed endpoint is left for fetch to reject */
  }
}

// fetch with `redirect: "error"` rejects with a TypeError whose cause says so
// (undici: "unexpected redirect"). A browser only reports "Failed to fetch", so
// there a redirect cannot be told from any other network failure.
function isRedirectError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 3 && current instanceof Error; depth++) {
    if (/redirect/i.test(current.message)) return true;
    current = (current as Error & { cause?: unknown }).cause;
  }
  return false;
}

/**
 * The Eventra tracker. `Eventra<AppEvent>` with a union of your event names makes `track()` accept only those
 * (`new Eventra<"checkout.completed" | "signup.started">({ ... })`); the default takes any string.
 */
export class Eventra<E extends string = string> {
  private apiKey: string;
  private endpoint: string;
  private runtime: Runtime;
  private fetch: typeof fetch;

  private queue: TrackEvent[] = [];
  private sending: TrackEvent[] | null = null;
  // events other open tabs announced on the channel, by key, and until when they are theirs to send
  private liveTabEvents = new Map<string, number>();
  private inFlight = false;
  private destroyed = false;
  // events the API accepted, ever: flush() reports the difference over its own run
  private deliveredCount = 0;
  // sent with every event, under the event's own properties
  private defaultProperties: Record<string, unknown> = {};
  private shuttingDown = false;

  private maxBatch: number;
  private maxQueue: number;
  private maxPayloadBytes: number;
  private flushInterval: number;
  private retries: number;
  private retryDelay: number;
  private persistQueue: boolean;
  private diagnosticsEnabled: boolean;
  private diagnostics: Diagnostics;

  private timer?: ReturnType<typeof setInterval>;
  // edge runtimes refuse a timer made while a module loads (Cloudflare Workers): it starts with the first event
  private timerOnFirstEvent = false;

  private storage = new Storage();
  private leader: Leader | null = null;
  private channel?: BroadcastChannel;
  private offStorageQueue?: () => void;

  private failureCount = 0;
  private warnedRedirect = false;
  private warnedRejected = false;
  private circuitOpenUntil = 0;
  private circuitHalfOpen = false;
  // consecutive times the circuit opened without a success in between; drives
  // the exponential cooldown
  private circuitOpenCount = 0;

  private flushPromise: Promise<void> | null = null;
  private persistTimer?: ReturnType<typeof setTimeout>;
  private persistDirty = false;
  private deliveredKeys = new Set<string>();
  // a 429/5xx Retry-After that outlives the last attempt also delays the next
  // flush (timer, size trigger, manual); shutdown() ignores it
  private nextFlushAt = 0;
  // 0 = no limit; set by shutdown() so retries and sleeps cannot overrun it
  private shutdownDeadline = 0;
  private shutdownBudget = DEFAULT_SHUTDOWN_TIMEOUT_MS;
  private shutdownPromise?: Promise<void>;
  // the page is being left (`pagehide`)
  private leaving = false;

  private sdkInfo: SdkInfo;
  private options: TrackerOptions;

  private exitHandlers: Array<() => void> = [];

  // the user set by identify() (browser and other single-user runtimes), added to every event without its own
  private userId?: string;
  private warnedServerIdentify = false;
  private warnedInvalidIdentify = false;
  private warnedInvalidUser = false;
  // one user for the whole instance is safe only where the instance serves one person: a browser tab, a React
  // Native app. Everything else (Node, edge, Lambda, Deno, Cloudflare Workers) may serve many requests at once.
  private singleUser = false;
  private userKey = USER_KEY_PREFIX;
  private anonKey = ANON_KEY_PREFIX;
  // the anonymous id of this browser or app (single-user runtimes only; a server names the visitor per request)
  private anonymousId?: string;
  private useAnonymous = false;
  // an API answered 400 to the anonymous id and accepted the same events without it (see send())
  private serverRefusesAnonymousId = false;
  private useAnonymousCookie = false;
  private queueKey = QUEUE_KEY_PREFIX;
  private keySuffix = "";
  // identifyHint: events without a user id so far, and whether the check is over
  private eventsWithoutUser = 0;
  private identifyHintDone = false;

  constructor(options: TrackerOptions) {
    // `enabled: false`: a tracker that does nothing (development, tests, no key in this environment, no consent)
    if (options && typeof options === "object" && options.enabled === false) {
      this.options = options;
      this.apiKey = "";
      this.destroyed = true;
      // the fields every tracker has, set to what sends nothing: no method reaches a request on a destroyed tracker
      this.endpoint = DEFAULT_ENDPOINT;
      this.runtime = detectRuntime();
      // never called: a destroyed tracker sends nothing
      /* v8 ignore next */
      this.fetch = () => Promise.reject(new Error("Eventra: disabled"));
      this.maxBatch = 50;
      this.maxQueue = 0;
      this.maxPayloadBytes = DEFAULT_MAX_PAYLOAD_BYTES;
      this.flushInterval = 2000;
      this.retries = 0;
      this.retryDelay = 0;
      this.persistQueue = false;
      this.diagnosticsEnabled = false;
      this.diagnostics = new Diagnostics(new MemoryStore(), DIAGNOSTICS_KEY_PREFIX, uuidV4);
      this.sdkInfo = { name: SDK_NAME, version: SDK_VERSION, runtime: this.runtime };
      Object.defineProperty(this, "apiKey", { enumerable: false });
      Object.defineProperty(this, "options", { enumerable: false });
      return;
    }
    if (options && typeof options === "object" && options.enabled !== undefined && options.enabled !== true) {
      warnOption("enabled", options.enabled, "true");
    }
    if (!options || typeof options !== "object" || typeof options.apiKey !== "string" || !options.apiKey) {
      throw new Error("Eventra: apiKey required - new Eventra({ apiKey: \"...\" })");
    }
    // the key travels in an HTTP header: a character outside Latin-1 makes every request fail, and nothing says why
    if (/[^\u0020-\u00ff]/.test(options.apiKey)) {
      throw new Error("Eventra: apiKey has characters that cannot be sent in a header - copy it again from the dashboard");
    }
    if (options.fetchImpl !== undefined && typeof options.fetchImpl !== "function") {
      throw new Error("Eventra: fetchImpl must be a function");
    }

    activeInstances++;
    // once while several are alive, not for every new one (an app that makes one per request would print it
    // on every request); after all of them are gone, a new crowd is reported again
    if (activeInstances > 1 && !warnedMultipleInstances && typeof console !== "undefined") {
      warnedMultipleInstances = true;
      console.warn(
        "Eventra: multiple SDK instances detected - duplicate timers and sends are possible",
      );
    }

    try {
      this.options = options;
      this.apiKey = options.apiKey;
      if (options.endpoint !== undefined && (typeof options.endpoint !== "string" || !options.endpoint.trim())) {
        warnOption("endpoint", options.endpoint, DEFAULT_ENDPOINT);
      }
      this.endpoint =
        typeof options.endpoint === "string" && options.endpoint.trim() ? options.endpoint.trim() : DEFAULT_ENDPOINT;
      if (this.endpoint !== DEFAULT_ENDPOINT && !isUrl(this.endpoint)) {
        // a path on the site itself (a first-party proxy) is a valid endpoint in a browser: it must not be swapped
        // for Eventra's own address, which would send the events and the key to a host the site did not choose
        const resolved = resolveRelativeEndpoint(this.endpoint);
        if (resolved) {
          this.endpoint = resolved;
        } else {
          warnOption("endpoint", this.endpoint, DEFAULT_ENDPOINT);
          this.endpoint = DEFAULT_ENDPOINT;
        }
      }
      if (options.multiTabMode !== undefined && options.multiTabMode !== "independent" && options.multiTabMode !== "leader") {
        warnOption("multiTabMode", options.multiTabMode, "independent");
      }
      if (options.diagnostics !== undefined && typeof options.diagnostics !== "boolean") {
        warnOption("diagnostics", options.diagnostics, "true");
      }
      if (options.identifyHint !== undefined && typeof options.identifyHint !== "boolean") {
        warnOption("identifyHint", options.identifyHint, "true");
      }
      this.identifyHintDone = options.identifyHint === false;
      if (options.defaultProperties !== undefined) {
        try {
          this.defaultProperties = { ...validateProperties(options.defaultProperties) };
        } catch (error) {
          warn(`Eventra: defaultProperties ignored - ${(error as Error).message.replace(/^Eventra: /, "")}`);
        }
      }
      for (const name of ["anonymousId", "anonymousIdCookie"] as const) {
        if (options[name] !== undefined && typeof options[name] !== "boolean") warnOption(name, options[name], "true");
      }
      for (const name of ["maxBatchSize", "maxQueueSize"] as const) {
        const value = options[name];
        if (typeof value === "number" && Number.isFinite(value) && value >= 1 && !Number.isInteger(value)) {
          warnOption(name, value, Math.floor(value));
        }
      }
      this.runtime = detectRuntime();
      this.singleUser = this.runtime === "browser" || isReactNative();
      this.keySuffix = keyHash(options.apiKey);
      this.userKey = `${USER_KEY_PREFIX}${this.keySuffix}`;
      this.anonKey = `${ANON_KEY_PREFIX}${this.keySuffix}`;
      this.queueKey = `${QUEUE_KEY_PREFIX}${this.keySuffix}`;
      warnIfInsecureEndpoint(this.endpoint);

      this.fetch = options.fetchImpl ?? globalThis.fetch?.bind(globalThis);
      if (!this.fetch) {
        throw new Error("Eventra: fetch not available - provide fetchImpl");
      }

      if (typeof options.maxBatchSize === "number" && options.maxBatchSize > MAX_BATCH_SIZE && Number.isFinite(options.maxBatchSize)) {
        warnOption("maxBatchSize", options.maxBatchSize, MAX_BATCH_SIZE);
      }
      this.maxBatch = Math.min(MAX_BATCH_SIZE, Math.floor(numberOption("maxBatchSize", options.maxBatchSize, 50, 1)));
      this.maxQueue = Math.floor(numberOption("maxQueueSize", options.maxQueueSize, 10000, 1));
      this.maxPayloadBytes = numberOption("maxPayloadBytes", options.maxPayloadBytes, DEFAULT_MAX_PAYLOAD_BYTES, 1);
      this.flushInterval = numberOption("flushInterval", options.flushInterval, 2000, 1, MAX_TIMER_MS);
      this.retries = numberOption("maxRetries", options.maxRetries, 3, 0, MAX_RETRIES);
      this.retryDelay = numberOption("retryBaseDelayMs", options.retryBaseDelayMs, 300, 0);
      this.shutdownBudget = numberOption("shutdownTimeoutMs", options.shutdownTimeoutMs, DEFAULT_SHUTDOWN_TIMEOUT_MS, 0);
      // Queued events may carry userId/properties - default on for durability
      // across reloads, but let privacy-sensitive integrators opt out of ever
      // writing that data to localStorage.
      this.persistQueue = options.persistQueue ?? true;

      // Counters of what could not be delivered travel with the next successful
      // batch; numbers only, never event content. Off with `diagnostics: false`.
      this.diagnosticsEnabled = options.diagnostics !== false;
      const shared = this.runtime === "browser" && this.persistQueue;
      this.diagnostics = new Diagnostics(
        shared ? new SharedStore(this.storage) : new MemoryStore(),
        `${DIAGNOSTICS_KEY_PREFIX}${this.keySuffix}`,
        uuidV4,
        shared ? () => this.scheduleDiagnosticsSync() : undefined,
      );

      this.sdkInfo = {
        name: SDK_NAME,
        version: SDK_VERSION,
        runtime: this.runtime,
      };

      // only where one instance is one person; a server names the visitor of each request (withRequest)
      this.useAnonymous = this.singleUser && options.anonymousId !== false;
      this.useAnonymousCookie = this.useAnonymous && this.runtime === "browser" && options.anonymousIdCookie !== false;

      if (this.runtime === "browser") {
        if (this.persistQueue) {
          this.userId = this.loadStoredUser();
          this.loadAndMergeQueue();
          if (this.useAnonymous) this.anonymousId = this.loadOrCreateAnonymousId();
          // an id kept by an earlier visit must not outlive anonymousId: false
          else this.storage.remove(this.anonKey);
        } else {
          // a user kept by an earlier visit with persistence on must not outlive the switch to memory only
          this.storage.remove(this.userKey);
          // the same for the anonymous id: a stored one would be a persistent id the page asked not to keep
          this.storage.remove(this.anonKey);
        }
        // the cookie of an earlier visit goes too when the page no longer wants one (anonymousIdCookie: false,
        // persistQueue: false or anonymousId: false): left behind, it would still name the visitor to a server
        if (!(this.useAnonymousCookie && this.persistQueue)) clearAnonymousCookie();
        this.setupQueueSync();
      }

      if (this.runtime === "browser" && options.multiTabMode === "leader") {
        this.leader = new Leader(`${LEADER_KEY_PREFIX}${this.keySuffix}`, (isLeader) => {
          if (isLeader) void this.flushNow(false);
        });
      }

      if (!options.disableTimer) {
        if (this.runtime === "edge" || this.runtime === "unknown") this.timerOnFirstEvent = true;
        else this.startTimer();
      }

      if (this.runtime === "browser") {
        this.setupBrowserExit();
      }

      if (options.autoFlushOnExit !== false && this.runtime !== "browser") {
        this.setupProcessExit();
      }

      // the key must not show in `console.log(tracker)`, `util.inspect` or `JSON.stringify(tracker)`
      Object.defineProperty(this, "apiKey", { enumerable: false });
      Object.defineProperty(this, "options", { enumerable: false });
    } catch (error) {
      // a constructor that fails must leave nothing behind: not a counted instance, not an open channel,
      // not a timer or a listener (a BroadcastChannel keeps a Node process alive for good)
      this.destroyed = true;
      instanceGone();
      for (const undo of [
        () => clearInterval(this.timer),
        () => this.leader?.destroy(),
        () => this.channel?.close(),
        () => this.exitHandlers.forEach((undoHandler) => undoHandler()),
      ]) {
        try {
          undo();
        } catch {
          /* nothing more to undo */
        }
      }
      throw error;
    }
  }

  track(name: E, options?: TrackOptions) {
    this.trackSafely(name, options, undefined);
  }

  /**
   * Properties sent with every following event (`{ appVersion: "1.4.0", environment: "staging" }`); a property of
   * the event itself wins over one of the same name. Replaces what was set before (also the `defaultProperties`
   * option); `{}` clears them. Invalid properties (not a plain object, too large or too deep) are ignored with a
   * warning and the previous ones are kept.
   */
  setDefaultProperties(properties: Record<string, unknown>): void {
    if (this.destroyed) return;
    try {
      this.defaultProperties = { ...validateProperties(properties) };
    } catch (error) {
      warn(`Eventra: setDefaultProperties() ignored - ${(error as Error).message.replace(/^Eventra: /, "")}`);
    }
  }

  /**
   * Sets the user of every following event that does not name its own, in a browser or a React Native app. In
   * the browser the user is kept in localStorage (unless `persistQueue: false`) and shared with the other open
   * tabs. Anywhere else (a server, an edge or serverless function, Deno, Cloudflare Workers) one instance may
   * serve many users at once, so it is ignored with one warning: use `withUser()` there.
   */
  identify(userId: string | number): void {
    if (this.destroyed) return;
    if (!this.singleUser) {
      if (!this.warnedServerIdentify) {
        this.warnedServerIdentify = true;
        warn(
          "Eventra: identify() is ignored outside a browser, where one instance may serve many users - use withUser(userId).track(...) for each request (in Next.js and other SSR apps, call identify() in client code, e.g. useEffect)",
        );
      }
      return;
    }
    const id = identifiedUserId(userId);
    if (id === undefined) {
      if (!this.warnedInvalidIdentify) {
        this.warnedInvalidIdentify = true;
        warn("Eventra: identify() needs a user id (a non-empty string or a number) - to sign a user out, call reset()");
      }
      return;
    }
    this.identifyHintDone = true;
    if (id !== this.userId) this.setUser(id);
  }

  /** Forgets the user set by `identify()` (on sign-out), in every open tab and in localStorage. */
  reset(): void {
    if (this.destroyed || !this.singleUser) return;
    // also when this tab holds no user: another tab or an earlier visit may have stored one
    this.setUser(undefined);
    // the next person on this browser is not the one who just signed out: a new anonymous id, so their first
    // events are not counted for the user who signed out
    if (this.useAnonymous) this.anonymousId = this.rotateAnonymousId();
  }

  /**
   * The anonymous id of this browser or app, the one sent with every event; `undefined` on a server (pass the
   * visitor's per request), or when `anonymousId: false`.
   */
  getAnonymousId(): string | undefined {
    if (!this.useAnonymous) return undefined;
    this.anonymousId ??= createAnonymousId(uuidV4);
    return this.anonymousId;
  }

  /** The user set by `identify()`, if any. */
  getUserId(): string | undefined {
    return this.userId;
  }

  /**
   * A tracker whose events carry `userId`, for one request on a server (works in every runtime). It shares
   * this instance's queue, so making one per request is cheap. `undefined`, `null` or an invalid id give events
   * without a user (never the user of `identify()`), so `withUser(req.user?.id)` works for signed-out requests.
   */
  withUser(userId: string | number | null | undefined, options?: { anonymousId?: string | null }): EventraScope<E> {
    let id: string | undefined;
    if (userId !== undefined && userId !== null) {
      id = identifiedUserId(userId);
      if (id === undefined && !this.warnedInvalidUser) {
        this.warnedInvalidUser = true;
        warn("Eventra: withUser() got an invalid user id (it needs a non-empty string or a number), its events are sent without one");
      }
    }
    if (id !== undefined) this.identifyHintDone = true;
    // null: a scope without a user, which does not fall back to identify()
    const scopeUser = id ?? null;
    // the visitor of this scope; undefined: the one of this instance (a browser), null: none
    const scopeAnonymous = options?.anonymousId === undefined ? undefined : (validAnonymousId(options.anonymousId) ?? null);
    return {
      track: (name: E, trackOptions?: TrackOptions) => this.trackSafely(name, trackOptions, scopeUser, scopeAnonymous),
    };
  }

  /**
   * A tracker for one request on a server (every runtime): the user is `userId` and the visitor is the one the
   * browser SDK named in the `eventra_aid` cookie of the request, so what they did before signing in is counted
   * for the user once an event carries both. Takes a Node or Express request, a Fetch `Request` or `Headers`, or
   * the `Cookie` header text. Without the cookie the events just carry the user. Shares this instance's queue.
   */
  withRequest(request: unknown, userId?: string | number | null): EventraScope<E> {
    return this.withUser(userId, { anonymousId: anonymousIdFromRequest(request) ?? null });
  }

  private loadOrCreateAnonymousId(): string {
    // the cookie first: it is the one a server sees, so if the two differ the visitor stays the one the server knows
    const stored = validAnonymousId(this.storage.get(this.anonKey));
    // with anonymousIdCookie: false the cookie is not read (it is removed in the constructor)
    const id = (this.useAnonymousCookie ? readAnonymousCookie() : undefined) ?? stored ?? createAnonymousId(uuidV4);
    this.keepAnonymousId(id);
    return id;
  }

  private rotateAnonymousId(): string {
    const id = createAnonymousId(uuidV4);
    if (this.persistQueue && this.runtime === "browser") this.keepAnonymousId(id);
    return id;
  }

  private keepAnonymousId(id: string) {
    if (this.persistQueue) this.storage.set(this.anonKey, id);
    if (this.useAnonymousCookie && this.persistQueue) writeAnonymousCookie(id);
  }

  private setUser(id: string | undefined) {
    this.userId = id;
    if (this.runtime !== "browser") return;
    // removing is unconditional: a user stored with persistence on must go on sign-out whatever the setting now
    if (id === undefined) this.storage.remove(this.userKey);
    else if (this.persistQueue) this.storage.set(this.userKey, id);
    this.broadcast({ type: "user", key: this.userKey, userId: id ?? null });
  }

  private loadStoredUser(): string | undefined {
    const saved = this.storage.get(this.userKey);
    return typeof saved === "string" ? identifiedUserId(saved) : undefined;
  }

  // scopeUserId: undefined outside a scope, null for a scope without a user
  private trackSafely(
    name: string,
    options: TrackOptions | undefined,
    scopeUserId: string | null | undefined,
    scopeAnonymousId?: string | null,
  ) {
    // `track()` is called fire-and-forget from anywhere: nothing it meets (a userId getter that throws, a
    // crypto that throws) may come out of it
    try {
      this.trackEvent(name, options, scopeUserId, scopeAnonymousId);
    } catch {
      this.recordDiagnostic("invalid_event");
      callSafely(this.options.onEventsDropped, 1);
    }
  }

  private trackEvent(
    name: string,
    options: TrackOptions | undefined,
    scopeUserId: string | null | undefined,
    scopeAnonymousId?: string | null,
  ) {
    if (this.destroyed || this.shuttingDown) return;

    const eventName = normalizeEventName(name);
    if (eventName === null) {
      this.recordDiagnostic("invalid_event");
      callSafely(this.options.onEventsDropped, 1);
      return;
    }

    let properties: Record<string, unknown>;
    try {
      const own = options?.properties;
      properties = validateProperties(
        Object.keys(this.defaultProperties).length > 0 && (own === undefined || (own !== null && typeof own === "object" && !Array.isArray(own)))
          ? { ...this.defaultProperties, ...own }
          : (own ?? {}),
      );
    } catch {
      // Oversized/too-deep properties can't be safely truncated - drop the
      // event instead of throwing out of a fire-and-forget call site.
      this.recordDiagnostic("invalid_event");
      callSafely(this.options.onEventsDropped, 1);
      return;
    }

    if (this.queue.length >= this.maxQueue) {
      this.recordDiagnostic("queue_full");
      callSafely(this.options.onEventsDropped, 1);
      return;
    }

    // a userId of the call wins (null: no user; an empty or blank one counts as not given), then the scope of
    // withUser() (null: a scope without a user), then the user of identify()
    const given = options?.userId;
    const ownUserId = typeof given === "string" && !given.trim() ? undefined : given;
    // the visitor: the id of the call wins (null: none), then the one of the scope (a server request), then the
    // one of this browser. An id that is not usable is not sent: the server would drop it anyway
    const givenAnonymous = options?.anonymousId;
    const anonymousId =
      givenAnonymous !== undefined
        ? (validAnonymousId(givenAnonymous) ?? undefined)
        : scopeAnonymousId !== undefined
          ? (scopeAnonymousId ?? undefined)
          : this.getAnonymousId();
    const event: TrackEvent = {
      idempotencyKey: uuidV4(),
      name: eventName,
      userId:
        ownUserId !== undefined
          ? normalizeUserId(ownUserId, MAX_USER_ID)
          : scopeUserId !== undefined
            ? (scopeUserId ?? undefined)
            : this.userId,
      ...(anonymousId !== undefined ? { anonymousId } : {}),
      properties,
      timestamp: new Date().toISOString(),
    };

    this.queue.push(event);
    if (this.timerOnFirstEvent && this.timer === undefined) this.startTimer();
    if (!this.identifyHintDone) this.checkIdentifyHint(identifiedUserId(event.userId) !== undefined);

    // Stryker disable next-line ConditionalExpression: equivalent outside a browser, where there is no storage to persist to and no channel
    if (this.runtime === "browser") {
      this.schedulePersist();
      this.broadcast({ type: "queue-add", events: [event] });
    }

    // fire-and-forget triggers start a flush when none is running; one that is running picks the new event up
    // itself (a flush() of the app, by contrast, waits for it and then sends what is left)
    if (this.queue.length >= this.maxBatch) {
      void this.flushNow(false);
    }

    if (this.runtime === "serverless") {
      void this.flushNow(false);
    }
  }

  /**
   * Sends what is queued and resolves when that is done: `delivered` is how many events the API accepted while it
   * ran, `pending` how many are still queued (the API was unreachable, the circuit breaker is open or a
   * `Retry-After` wait is active). Never rejects.
   */
  async flush(): Promise<FlushResult> {
    const before = this.deliveredCount;
    // A flush already running (timer, size trigger, serverless auto-flush) must
    // be awaited, otherwise `await flush()` resolves while events are in flight
    // and a serverless handler can freeze before they are delivered.
    if (this.flushPromise) await this.flushPromise.catch(() => undefined);
    await this.flushNow(false);
    // what was delivered leaves localStorage before flush() resolves (normally ~50 ms later), so a tracker
    // created right after it does not find those events and send them again
    if (this.persistTimer !== undefined) this.persistNow();
    return { delivered: this.deliveredCount - before, pending: this.queue.length };
  }

  // `force` skips only the Retry-After delay (the last chance at shutdown);
  // the circuit breaker still applies
  private async flushNow(force: boolean): Promise<void> {
    if (this.inFlight || this.destroyed) return;
    if (!this.queue.length && !this.sending?.length) return;
    if (!force && Date.now() < this.nextFlushAt) return;

    if (this.leader && !this.leader.canSend()) return;

    const now = Date.now();
    if (now < this.circuitOpenUntil) return;

    if (this.circuitOpenUntil > 0 && now >= this.circuitOpenUntil) {
      this.circuitHalfOpen = true;
      this.circuitOpenUntil = 0;
    }

    this.inFlight = true;

    const run = this.runFlush();
    this.flushPromise = run;

    try {
      await run;
    } finally {
      this.flushPromise = null;
    }
  }

  private async runFlush(): Promise<void> {
    try {
      while (this.queue.length > 0 && !this.destroyed) {
        const report = this.diagnosticsEnabled
          ? this.diagnostics.claim(this.queue.length, SDK_VERSION)
          : null;
        const batch = this.buildBatch(report);
        if (!batch.events.length) break;

        this.sending = batch.events;

        try {
          const accepted = await this.send(batch);
          // acknowledged only by a 2xx for the batch that carried the report
          if (accepted && batch.diagnostics) {
            this.diagnostics.ack(batch.diagnostics.reportId);
          }
          this.removeDelivered(batch.events);
          this.nextFlushAt = 0;
          this.failureCount = 0;
          this.circuitHalfOpen = false;
          this.circuitOpenCount = 0;
        } catch (err) {
          if (err instanceof RetryableDeliveryError) {
            this.recordDiagnostic(err.reason);
            if (err.retryAfterMs) {
              this.nextFlushAt = Date.now() + err.retryAfterMs;
            }
            this.failureCount++;
            if (this.circuitHalfOpen || this.failureCount >= CIRCUIT_FAILURE_THRESHOLD) {
              this.recordDiagnostic("circuit_open");
              // Exponential cooldown, capped. A failed half-open probe counts
              // as another opening, so an outage is probed less and less often.
              const cooldown = Math.min(
                CIRCUIT_COOLDOWN_MAX_MS,
                CIRCUIT_COOLDOWN_MS * 2 ** this.circuitOpenCount,
              );
              this.circuitOpenCount++;
              this.circuitOpenUntil =
                Date.now() + Math.max(cooldown, err.retryAfterMs ?? 0);
              this.circuitHalfOpen = false;
            }
            break;
          }
          break;
        } finally {
          this.sending = null;
        }

        // Reachable only after a *successful* send() (the catch above always
        // `break`s immediately whenever circuitOpenUntil is set to a future
        // value). flush() already returned early at the top if
        // `now < circuitOpenUntil`, so by the time execution gets here
        // circuitOpenUntil can only be <= that earlier `now` - never in the
        // future. Defense-in-depth against a future refactor reordering the
        // checks above, not currently reachable.
        /* v8 ignore next */
        if (this.circuitOpenUntil > Date.now()) break;
      }
    } finally {
      this.inFlight = false;
    }
  }

  /**
   * Flush pending events, then tear down timers and listeners. Gives up after
   * `shutdownTimeoutMs` (default 10 s) so a dead or rate-limited server cannot
   * hold a SIGTERM shutdown past a typical grace period.
   */
  shutdown(): Promise<void> {
    // a second call (the app's own, after a signal handler started it) waits for the first instead of
    // returning at once, so `await shutdown()` followed by `process.exit()` does not lose the queue
    this.shutdownPromise ??= this.runShutdown();
    return this.shutdownPromise;
  }

  private async runShutdown(): Promise<void> {
    this.shuttingDown = true;

    const budget = this.shutdownBudget;
    this.shutdownDeadline = Date.now() + Math.max(0, budget);

    let budgetTimer: ReturnType<typeof setTimeout> | undefined;
    const outOfTime = new Promise<void>((resolve) => {
      budgetTimer = setTimeout(resolve, Math.max(0, budget));
      (budgetTimer as { unref?: () => void }).unref?.();
    });

    try {
      await Promise.race([this.flushEverything(), outOfTime]);
    } finally {
      clearTimeout(budgetTimer);
      this.destroy();
    }
  }

  private async flushEverything(): Promise<void> {
    // A flush may already be running (timer, size trigger): flush() would
    // return immediately and destroy() would drop what is still queued, so
    // let it finish and then send whatever is left.
    if (this.flushPromise) {
      await this.flushPromise;
    }
    await this.flushNow(true);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    instanceGone();

    if (this.timer) clearInterval(this.timer);

    // write any pending queue state before the listeners go away
    this.persistNow();

    // Without storage the queue goes with this instance (Node, where a saved queue is never read back,
    // `persistQueue: false`, or a browser that refuses localStorage): say how many events that is, as
    // for every other drop. A batch still in flight is not counted, its request may yet arrive.
    // (shutdown() with the circuit breaker open used to drop them without a word.)
    const kept = this.runtime === "browser" && this.persistQueue && this.storage.isEnabled;
    if (!kept) {
      const inFlight = new Set(this.sending ?? []);
      const lost = this.queue.filter((event) => !inFlight.has(event)).length;
      if (lost > 0) callSafely(this.options.onEventsDropped, lost);
    }

    this.leader?.destroy();

    if (this.channel) {
      try {
        this.channel.close();
      } catch {
        /* a channel that cannot be closed must not skip the rest of the teardown */
      }
      this.channel = undefined;
    }

    this.offStorageQueue?.();

    for (const off of this.exitHandlers) {
      off();
    }
  }

  private buildBatch(report: DiagnosticsReport | null): PreparedBatch {
    const events: TrackEvent[] = [];
    const json: string[] = [];
    const sentAt = new Date().toISOString();
    // size of the envelope with no events, `[]` included; every event then adds
    // its own bytes plus one comma between neighbours (equal to stringifying the
    // whole envelope, without redoing it for every candidate)
    const envelopeBytes = (withReport: boolean) =>
      utf8ByteLength(
        JSON.stringify({
          sentAt,
          sdk: this.sdkInfo,
          ...(withReport && report ? { diagnostics: report } : {}),
          events: [],
        }),
      );
    let withReport = report !== null;
    let bytes = envelopeBytes(withReport);
    let index = 0;

    while (index < this.queue.length && events.length < this.maxBatch) {
      const event = this.queue[index];
      if (this.leftToItsTab(event)) {
        index++;
        continue;
      }
      let eventJson: string;
      try {
        eventJson = JSON.stringify(event);
      } catch {
        // cannot be serialized, so it can never be sent: drop it, do not let it
        // wedge the queue
        this.dropPoisonEvent(event);
        continue;
      }
      const total = bytes + utf8ByteLength(eventJson) + (events.length ? 1 : 0);

      if (total > this.maxPayloadBytes) {
        if (events.length === 0) {
          if (withReport) {
            // the report itself may be what does not fit: send this batch
            // without it (it stays pending) before judging the event
            withReport = false;
            bytes = envelopeBytes(false);
            continue;
          }
          // removed from this.queue, so `index` now points at the next event;
          // the following event may be small enough to carry the report
          this.dropPoisonEvent(event);
          withReport = report !== null;
          bytes = envelopeBytes(withReport);
          continue;
        }
        break;
      }

      events.push(event);
      json.push(eventJson);
      bytes = total;
      index++;
    }

    return {
      events,
      json,
      bytes,
      diagnostics: withReport && report ? report : undefined,
    };
  }

  // one warning during development when an app sends events without ever saying whose they are
  private checkIdentifyHint(hasUser: boolean) {
    if (hasUser) {
      this.identifyHintDone = true;
      return;
    }
    if (++this.eventsWithoutUser < IDENTIFY_HINT_AFTER) return;
    this.identifyHintDone = true;
    if (!isDevelopment(!this.singleUser)) return;
    const how = this.singleUser
      ? "call tracker.identify(userId) after sign-in"
      : "track through tracker.withUser(userId) in each request";
    warn(
      `Eventra: none of the first ${IDENTIFY_HINT_AFTER} events has a userId, so unique users cannot be counted - ${how} (identifyHint: false turns this off)`,
    );
  }

  private dropPoisonEvent(event: TrackEvent) {
    this.recordDiagnostic("too_large");
    this.removeDelivered([event]);
    callSafely(this.options.onEventsDropped, 1);
    callSafely(this.options.onDeliveryFailed, { status: 413, events: [event] });
  }

  private removeDelivered(batch: TrackEvent[]) {
    const keys = new Set(batch.map((e) => e.idempotencyKey));
    // a delivered batch is nearly always the start of the queue: cut it off instead of testing every event
    // (filtering each batch made draining a large queue quadratic: 300,000 events blocked the loop for minutes)
    // Stryker disable next-line ConditionalExpression,EqualityOperator,ArrowFunction,BooleanLiteral: equivalent, a wrong "no" takes the filter path, which gives the same queue (the shortcut is speed only)
    const head = batch.length <= this.queue.length && batch.every((event, index) => this.queue[index] === event);
    this.queue = head ? this.queue.slice(batch.length) : this.queue.filter((e) => !keys.has(e.idempotencyKey));

    // Stryker disable next-line ConditionalExpression: equivalent outside a browser, where there is no storage and no channel
    if (this.runtime === "browser") {
      this.rememberDelivered(keys);
      this.schedulePersist();
      this.broadcast({ type: "delivered", keys: [...keys] });
    }
  }

  // Resolves true only when the server answered 2xx for a payload that
  // carried the diagnostics report (the only case that acknowledges it).
  private async send(batch: PreparedBatch): Promise<boolean> {
    const { events } = batch;
    let carriesDiagnostics = batch.diagnostics !== undefined;
    // an API older than the anonymous id refuses the unknown field with a 400, which would drop the whole batch
    // (and every batch after it): such a server (or one rolled back after this SDK was released) gets the events
    // without it. Once one has refused, the rest of this page's batches go without it from the start
    let carriesAnonymous = !this.serverRefusesAnonymousId && events.some((e) => e.anonymousId !== undefined);
    let strippedAnonymous = false;
    const eventsJson = (): string[] =>
      this.serverRefusesAnonymousId || strippedAnonymous
        ? events.map((e) => {
            const { anonymousId, ...rest } = e;
            void anonymousId;
            return JSON.stringify(rest);
          })
        : batch.json;
    // same shape and key order as JSON.stringify({ sentAt, sdk, events }), with
    // every event serialized once, in buildBatch()
    const buildPayload = (withDiagnostics: boolean) => {
      const head = JSON.stringify({
        sentAt: new Date().toISOString(),
        sdk: this.sdkInfo,
        ...(withDiagnostics && batch.diagnostics
          ? { diagnostics: batch.diagnostics }
          : {}),
      });
      return `${head.slice(0, -1)},"events":[${eventsJson().join(",")}]}`;
    };
    let payload = buildPayload(carriesDiagnostics);

    const payloadBytes = batch.bytes;
    /* v8 ignore start */
    // buildBatch() only ever returns a batch whose size already fits within
    // maxPayloadBytes, and nothing mutates `events` or maxPayloadBytes between
    // that check and this one, so this re-check can't trip in practice.
    // Defense-in-depth, not dead logic to be deleted.
    if (payloadBytes > this.maxPayloadBytes) {
      this.dropPoisonEvents(events);
      return false;
    }
    /* v8 ignore stop */

    const useKeepalive =
      // Stryker disable next-line all: equivalent, document exists exactly in the browser runtime
      this.runtime === "browser" &&
      // Stryker disable next-line all: equivalent, see the line above
      typeof document !== "undefined" &&
      (document.visibilityState === "hidden" || this.leaving) &&
      // browsers refuse a keepalive body above 64 KiB (the whole request fails), whatever maxPayloadBytes allows
      // Stryker disable next-line EqualityOperator: a body of exactly the keepalive limit; not worth a 60,000-byte fixture
      payloadBytes <= Math.min(this.maxPayloadBytes, KEEPALIVE_MAX_BYTES);

    // A half-open breaker lets exactly one request through as a probe: no
    // retries while we don't know yet whether the endpoint is back.
    const maxAttempts = this.circuitHalfOpen ? 1 : Math.max(1, this.retries);
    // a server that rejects the unknown `diagnostics` field answers 400/422;
    // the batch is then sent once more without it
    let strippedDiagnostics = false;

    // Stryker disable next-line EqualityOperator: equivalent, the last attempt always returns or throws
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const controller = new AbortController();
      const attemptTimeoutMs =
        this.shutdownDeadline > 0
          ? Math.max(1, Math.min(FETCH_TIMEOUT_MS, this.shutdownDeadline - Date.now()))
          : FETCH_TIMEOUT_MS;
      const timeout = setTimeout(() => controller.abort(), attemptTimeoutMs);

      try {
        const res = await raceAbort(
          this.fetch(this.endpoint, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-api-key": this.apiKey,
            },
            body: payload,
            signal: controller.signal,
            keepalive: useKeepalive,
            // never follow a redirect: x-api-key is a custom header, so fetch
            // would forward it to wherever a compromised or misconfigured
            // endpoint points
            redirect: "error",
          }),
          controller.signal,
        );
        discardBody(res);

        if (res.status === 429 || res.status >= 500) {
          throw new RetryableDeliveryError(
            // Stryker disable next-line StringLiteral: the message is never read
            "retryable delivery error",
            // Stryker disable next-line OptionalChaining: equivalent with a real Response, which always has headers.get
            parseRetryAfterMs(res.headers?.get?.("retry-after")),
            res.status === 429 ? "rate_limited" : "server_error",
          );
        }

        if (res.status >= 400 && res.status < 500) {
          if (carriesAnonymous && (res.status === 400 || res.status === 422)) {
            // maybe an API that does not know the anonymous id yet: the events must not be lost over it, so try
            // again without it (not a new attempt). This goes before the diagnostics field below because the
            // anonymous id is the newer of the two
            carriesAnonymous = false;
            strippedAnonymous = true;
            payload = buildPayload(carriesDiagnostics);
            attempt--;
            continue;
          }
          if (carriesDiagnostics && (res.status === 400 || res.status === 422)) {
            // maybe an older server that does not know the field: events must
            // not be lost over it, so try again without it (not a new attempt)
            carriesDiagnostics = false;
            strippedDiagnostics = true;
            payload = buildPayload(false);
            attempt--;
            continue;
          }
          this.recordDiagnostic("rejected", events.length);
          this.warnRejectedOnce(res.status);
          // a copy: a callback that empties the array it is given must not empty the batch the SDK is working on
          callSafely(this.options.onDeliveryFailed, { status: res.status, events: [...events] });
          this.removeDelivered(events);
          return false;
        }

        if (!res.ok) {
          throw new RetryableDeliveryError();
        }
        this.deliveredCount += events.length;

        if (strippedAnonymous) {
          // accepted only once the anonymous id was left out: this server does not take it, so stop sending it
          this.serverRefusesAnonymousId = true;
        }

        if (strippedDiagnostics) {
          // accepted only once the field was left out: this server does not
          // take it, so stop sending it (the counters are kept, not reported)
          this.diagnosticsEnabled = false;
          // Stryker disable next-line BooleanLiteral: equivalent, the counters are never sent once diagnostics are off
          return false;
        }

        return carriesDiagnostics;
      } catch (err) {
        // Stryker disable next-line ConditionalExpression,StringLiteral: equivalent wherever console exists (everywhere the tests run)
        if (!this.warnedRedirect && isRedirectError(err) && typeof console !== "undefined") {
          this.warnedRedirect = true;
          console.warn(
            "Eventra: the endpoint answered with a redirect. It is not followed, so the API key is not forwarded, and events stay queued - check the endpoint URL (for example http instead of https)",
          );
        }
        const isLast = attempt >= maxAttempts - 1;
        const retryAfter =
          err instanceof RetryableDeliveryError ? err.retryAfterMs : undefined;
        const wait = Math.max(backoffMs(attempt, this.retryDelay), retryAfter ?? 0);
        // during shutdown there is no time left for another sleep + attempt
        const outOfBudget =
          this.shutdownDeadline > 0 && Date.now() + wait >= this.shutdownDeadline;

        if (isLast || outOfBudget) {
          throw err instanceof RetryableDeliveryError
            ? err
            // Stryker disable next-line StringLiteral: the message is never read
            : new RetryableDeliveryError("retryable delivery error", undefined, "network");
        }

        await sleep(wait);
        // destroy() during the wait: no more attempts (they used to go on after it)
        if (this.destroyed) throw new DeliveryStopped();
      } finally {
        clearTimeout(timeout);
      }
    }

    // unreachable: the last attempt either returns or throws
    /* v8 ignore next */
    return false;
  }

  // Only caller is the defensive re-check in send() above, which is itself
  // unreachable in practice (see comment there) - see the same file's
  // ignore rationale. Kept for when that check trips defensively.
  /* v8 ignore start */
  private dropPoisonEvents(events: TrackEvent[]) {
    for (const event of events) {
      this.dropPoisonEvent(event);
    }
  }
  /* v8 ignore stop */

  /**
   * One warning, the first time the API refuses a batch with a 4xx. Such a batch is dropped, not retried, and
   * with a wrong, revoked or CLI-only key or a wrong endpoint that is every event: it must not happen in silence.
   */
  private warnRejectedOnce(status: number): void {
    if (this.warnedRejected) return;
    this.warnedRejected = true;
    const hint =
      status === 401 || status === 403
        ? "check that the API key is correct, not revoked, and allowed to send events"
        : status === 404
          ? "check the endpoint option"
          : "the events were not accepted";
    warn(`Eventra: the API refused events with status ${status} and they were dropped - ${hint}`);
  }

  private recordDiagnostic(reason: Parameters<Diagnostics["record"]>[0], n = 1) {
    if (this.diagnosticsEnabled) this.diagnostics.record(reason, n);
  }

  // counters reach localStorage on the same debounce as the queue
  private scheduleDiagnosticsSync() {
    if (this.persistTimer !== undefined) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.persistNow();
    }, PERSIST_DEBOUNCE_MS);
  }

  private loadAndMergeQueue() {
    const legacy = this.storage.get(LEGACY_QUEUE_KEY);
    if (Array.isArray(legacy)) {
      this.storage.remove(LEGACY_QUEUE_KEY);
      this.storage.remove(LEGACY_DIAGNOSTICS_KEY);
      this.queue = mergeQueues(this.queue, this.withoutExpired(legacy as TrackEvent[]));
      this.persistDirty = true;
    }
    const remote = this.storage.get(this.queueKey);
    if (Array.isArray(remote)) {
      const fresh = this.withoutExpired(remote as TrackEvent[]);
      // rewrite storage without what was dropped, so it does not come back
      if (fresh.length !== remote.length) this.persistDirty = true;
      this.queue = mergeQueues(this.queue, this.withoutDelivered(fresh));
    }
    this.queue = this.trimQueue();
  }

  // events whose timestamp is unreadable are kept: their age cannot be judged
  private withoutExpired(events: TrackEvent[]): TrackEvent[] {
    const oldest = Date.now() - PERSISTED_EVENT_MAX_AGE_MS;
    return events.filter((e) => {
      const at = Date.parse(e?.timestamp);
      return Number.isNaN(at) || at >= oldest;
    });
  }

  private withoutDelivered(events: TrackEvent[]): TrackEvent[] {
    // Stryker disable next-line ConditionalExpression: equivalent, filtering against an empty set keeps every event
    if (!this.deliveredKeys.size) return events;
    return events.filter((e) => !this.deliveredKeys.has(e?.idempotencyKey));
  }

  private rememberDelivered(keys: Iterable<string>) {
    for (const key of keys) this.deliveredKeys.add(key);
    // Set iterates in insertion order, so this drops the oldest keys first
    for (const key of this.deliveredKeys) {
      if (this.deliveredKeys.size <= DELIVERED_KEYS_MAX) break;
      this.deliveredKeys.delete(key);
    }
  }

  // Burst of track() calls = one write. Reading, merging and rewriting the
  // whole queue on every call made each call cost O(queue size).
  private schedulePersist() {
    if (!this.persistQueue) return;
    this.persistDirty = true;
    if (this.persistTimer !== undefined) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.persistNow();
    }, PERSIST_DEBOUNCE_MS);
  }

  // Immediate write of the pending state (pagehide, tab hidden, destroy).
  // Merges what other tabs wrote first, so concurrent tabs never overwrite
  // each other's events; delivered events are filtered out so they stay gone.
  private persistNow() {
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    // counters first: they are written even when the queue itself is not dirty
    this.diagnostics.sync();
    if (!this.persistQueue || !this.persistDirty) return;
    this.persistDirty = false;

    const remote = this.storage.get(this.queueKey);
    const merged = mergeQueues(
      Array.isArray(remote)
        ? this.withoutDelivered(this.withoutExpired(remote as TrackEvent[]))
        : [],
      this.queue,
    );
    this.queue = this.trimQueue(merged);
    this.storage.setRaw(this.queueKey, persistedQueueJson(this.queue));
  }

  private trimQueue(queue: TrackEvent[] = this.queue): TrackEvent[] {
    // Stryker disable next-line ConditionalExpression,EqualityOperator: equivalent, at or under the limit nothing is removed either way
    if (queue.length <= this.maxQueue) return queue;
    const removed = queue.slice(0, queue.length - this.maxQueue);
    // every open tab holds every tab's events and trims the same ones: an event another open tab announced
    // is that tab's to count, so a dropped event is reported once, not once per open tab
    // Stryker disable next-line OptionalChaining: equivalent, the queue holds only checked events (mergeQueues), never null
    const dropped = removed.filter((e) => !this.liveTabEvents.has(e?.idempotencyKey)).length;
    if (dropped > 0) {
      this.recordDiagnostic("queue_full", dropped);
      callSafely(this.options.onEventsDropped, dropped);
    }
    return queue.slice(-this.maxQueue);
  }

  // events another open tab just announced on the channel, with the time until which that tab sends them
  private rememberLiveTabEvents(events: TrackEvent[]) {
    const until = Date.now() + LIVE_TAB_GRACE_MS;
    for (const event of events) {
      // Stryker disable next-line OptionalChaining: equivalent, announced events are checked by mergeQueues first
      const key = event?.idempotencyKey;
      if (typeof key === "string" && !this.liveTabEvents.has(key)) this.liveTabEvents.set(key, until);
    }
    // Map iterates in insertion order: the oldest keys go first
    for (const key of this.liveTabEvents.keys()) {
      if (this.liveTabEvents.size <= LIVE_TAB_KEYS_MAX) break;
      this.liveTabEvents.delete(key);
    }
  }

  // In `independent` mode, an event another open tab announced less than LIVE_TAB_GRACE_MS ago is that
  // tab's to send. After that (the tab was closed, or it cannot reach the server either) anyone sends it.
  // The leader in `leader` mode sends everything, so it never waits.
  private leftToItsTab(event: TrackEvent): boolean {
    if (this.leader) return false;
    // Stryker disable next-line OptionalChaining: equivalent, the queue holds only checked events
    const until = this.liveTabEvents.get(event?.idempotencyKey);
    // Stryker disable next-line ConditionalExpression: equivalent, Date.now() < undefined is false
    return until !== undefined && Date.now() < until;
  }

  // Sends only what changed (a new event, or the keys just delivered) instead
  // of structured-cloning the whole queue on every call.
  private broadcast(message: unknown) {
    try {
      this.channel?.postMessage(message);
    } catch {
      /* ignore */
    }
  }

  private setupQueueSync() {
    if (typeof BroadcastChannel !== "undefined") {
      try {
        this.channel = new BroadcastChannel(`${CHANNEL_NAME_PREFIX}${this.keySuffix}`);
      } catch {
        // a browser or a sandbox that refuses the channel: tabs just do not share events
        this.channel = undefined;
      }
    }
    if (this.channel) {
      this.channel.onmessage = (e: MessageEvent) => {
        const data = e.data;

        if (data?.type === "user") {
          // another project on the same site has its own user
          if (data.key !== this.userKey) return;
          if (data.userId === null) this.userId = undefined;
          else if (typeof data.userId === "string") this.userId = identifiedUserId(data.userId) ?? this.userId;
          return;
        }

        if (data?.type === "delivered" && Array.isArray(data.keys)) {
          const keys = new Set<string>(data.keys as string[]);
          this.rememberDelivered(keys);
          for (const key of keys) this.liveTabEvents.delete(key);
          this.queue = this.queue.filter((ev) => !keys.has(ev.idempotencyKey));
          return;
        }

        // "queue-add" is the delta a tab sends for one new event; "queue-sync"
        // carries a whole queue and is still accepted from older SDK versions
        if (
          (data?.type !== "queue-add" && data?.type !== "queue-sync") ||
          !Array.isArray(data.events)
        ) {
          return;
        }
        const announced = this.withoutDelivered(data.events as TrackEvent[]);
        this.rememberLiveTabEvents(announced);
        this.queue = mergeQueues(this.queue, announced);
        this.queue = this.trimQueue();
      };
    }

    if (this.persistQueue && typeof window !== "undefined") {
      this.offStorageQueue = listen(window, "storage", (e: StorageEvent) => {
        // another tab called identify() or reset(), or cleared the storage (key null)
        if (e.key === this.userKey || e.key === null) this.userId = this.loadStoredUser();
        // another tab made a new anonymous id (after reset()), or the storage was cleared
        if (this.useAnonymous && (e.key === this.anonKey || e.key === null)) {
          this.anonymousId = validAnonymousId(this.storage.get(this.anonKey)) ?? this.anonymousId;
        }
        if (e.key !== this.queueKey) return;
        this.loadAndMergeQueue();
      });
    }
  }

  private startTimer() {
    this.timer = setInterval(() => {
      void this.flushNow(false);
    }, this.flushInterval);
    // a library timer must not keep a Node process alive on its own
    (this.timer as { unref?: () => void }).unref?.();
  }

  private setupBrowserExit() {
    const handler = () => {
      if (document.visibilityState === "hidden") {
        this.persistNow();
        void this.flush();
      }
    };

    const pageHide = () => {
      // `pagehide` can fire while the page still counts as visible (a navigation, a closed tab): the request
      // must outlive the page all the same
      this.leaving = true;
      this.persistNow();
      if (this.inFlight) {
        // flush() would wait for the request in flight, which the browser cancels on unload, so the keepalive
        // send would never start
        this.sendOnLeave();
      } else {
        void this.flush();
      }
    };

    // a page restored from the back/forward cache is not being left any more: later sends are normal requests
    const pageShow = () => {
      this.leaving = false;
    };

    // `visibilitychange` only ever fires on `document`, never on `window` -
    // `pagehide` and `pageshow` are the opposite, `window`-only events.
    const offs = [
      listen(document, "visibilitychange", handler),
      listen(window, "pagehide", pageHide),
      listen(window, "pageshow", pageShow),
    ];

    this.exitHandlers.push(() => offs.forEach((off) => off()));
  }

  /**
   * The page is being left while a request is in flight: send what is queued at once with keepalive, without
   * waiting for that request. The events of the batch in flight go along too (after the others, as far as the
   * keepalive size allows), since the browser cancels that request on unload; if it did arrive, the server
   * drops the copies by their idempotencyKey. The queue is not changed unless the reply is seen.
   */
  private sendOnLeave() {
    // a tab that lost leadership while its request was in flight leaves the sending to the new leader
    if (this.leader && !this.leader.canSend()) return;

    // `sending` is set whenever a flush is in flight and the page can see it
    /* v8 ignore next */
    const inFlightKeys = new Set((this.sending ?? []).map((e) => e.idempotencyKey));
    const candidates = [
      ...this.queue.filter((e) => !inFlightKeys.has(e.idempotencyKey)),
      ...this.queue.filter((e) => inFlightKeys.has(e.idempotencyKey)),
    ];

    const limit = Math.min(this.maxPayloadBytes, KEEPALIVE_MAX_BYTES);
    const sentAt = new Date().toISOString();
    let bytes = utf8ByteLength(JSON.stringify({ sentAt, sdk: this.sdkInfo, events: [] }));
    const events: TrackEvent[] = [];
    const json: string[] = [];
    for (const event of candidates) {
      // the server's limit per batch; the keepalive size limit is normally reached first
      /* v8 ignore next */
      if (events.length >= MAX_BATCH_SIZE) break;
      let eventJson: string;
      try {
        eventJson = JSON.stringify(event);
      } catch {
        continue;
      }
      const total = bytes + utf8ByteLength(eventJson) + (events.length ? 1 : 0);
      // a smaller event further on may still fit
      if (total > limit) continue;
      events.push(event);
      json.push(eventJson);
      bytes = total;
    }
    if (!events.length) return;

    const head = JSON.stringify({ sentAt, sdk: this.sdkInfo });
    const body = `${head.slice(0, -1)},"events":[${json.join(",")}]}`;
    try {
      const request = this.fetch(this.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": this.apiKey,
        },
        body,
        keepalive: true,
        redirect: "error",
      });
      Promise.resolve(request).then(
        (res) => {
          discardBody(res);
          // seen only when the page stays (a bfcache restore): what was accepted is not sent again
          if (res.ok && !this.destroyed) this.removeDelivered(events);
        },
        () => undefined,
      );
    } catch {
      /* the events stay queued (and in localStorage) for the next visit */
    }
  }

  private setupProcessExit() {
    const proc = (globalThis as { process?: Proc }).process;
    if (!proc?.on) return;

    // one set of process listeners for every instance (process-exit.ts): the signals flush and shut down
    // all of them, then re-raise as Node would have; beforeExit delivers what a script left queued
    const leave = joinProcessExit(proc, {
      shutdown: () => this.shutdown(),
      exitOnSignal: this.options.exitOnSignal !== false,
      // the hub stops calling an instance once it is destroyed (destroy() leaves)
      beforeExit: (again) => {
        if (!this.queue.length) {
          // `beforeExit` fires each time the loop drains, and a script can track more events after this
          // one: keep listening
          again();
          return;
        }
        // The process is ending: bound the flush like shutdown() does, so a hanging server or a long
        // Retry-After cannot keep it alive for a minute. The deadline is lifted again afterwards in case
        // the app schedules more work after the loop drained.
        const own = this.shutdownDeadline === 0;
        if (own) this.shutdownDeadline = Date.now() + this.shutdownBudget;
        void this.flush().finally(() => {
          // the limit stays while events are still queued: a flush the timer starts later must not run without
          // it and hold the process while the server keeps failing
          if (own && !this.shuttingDown && !this.queue.length) this.shutdownDeadline = 0;
          // Only after a flush that delivered everything. When events are still queued the server is not
          // taking them: trying again on every drain would keep the process alive for as long as it fails.
          if (!this.queue.length) again();
        });
      },
    });

    this.exitHandlers.push(leave);
  }
}
