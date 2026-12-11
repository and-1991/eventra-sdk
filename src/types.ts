export interface TrackOptions {
  /**
   * A string; a number is written out as text. Cut to 120 characters. Takes priority over the user of
   * `withUser()` and `identify()`; `null` sends the event without a user even when one is identified, and an
   * empty or blank string counts as not given.
   */
  userId?: string | number | null;
  /**
   * The anonymous id of the visitor (8-64 characters of A-Z a-z 0-9 _ -). In a browser the SDK adds it by
   * itself; on a server pass the one from the request: `anonymousIdFromRequest(req)`, or use
   * `withRequest(req, userId)`. Takes priority over the one of `withRequest()`; `null` sends the event without
   * one. An invalid id is not sent.
   */
  anonymousId?: string | null;
  properties?: Record<string, unknown>;
}

/** A tracker bound to one user, returned by `withUser()`. Shares the queue and delivery of its `Eventra`. */
export interface EventraScope<E extends string = string> {
  track(name: E, options?: TrackOptions): void;
}

/** What `flush()` resolves with. */
export interface FlushResult {
  /** Events the API accepted while `flush()` ran. */
  readonly delivered: number;
  /** Events still queued when it resolved; more than 0 means a later flush (or `shutdown()`) has to send them. */
  readonly pending: number;
}

export interface TrackerOptions {
  /** The project's API key from the dashboard. Not needed with `enabled: false`. */
  apiKey: string;
  /**
   * `false` makes a tracker that does nothing: no requests, no timers, no storage, no cookie, and every method
   * is safe to call. For development, tests, an environment with no key (`enabled: Boolean(key)`) or a visitor
   * who has not given consent. Default `true`.
   */
  enabled?: boolean;
  /** Defaults to production ingest URL when omitted */
  endpoint?: string;
  /**
   * Properties sent with every event (`{ appVersion, environment }`); a property of the event itself wins. Change
   * them later with `setDefaultProperties()`.
   */
  defaultProperties?: Record<string, unknown>;
  /** How often queued events are sent, in ms (default 2000). */
  flushInterval?: number;
  /** Most events in one request (default 50, at most 500). */
  maxBatchSize?: number;
  /** Most events waiting to be sent (default 10000); a new event is dropped while the queue is full. */
  maxQueueSize?: number;
  /** Total delivery attempts per batch (default 3) */
  maxRetries?: number;
  /** First retry delay in ms, doubled on each retry (default 300). */
  retryBaseDelayMs?: number;
  /** Max serialized batch payload in bytes (default 60000) */
  maxPayloadBytes?: number;
  /** The `fetch` to send with (default: the global one). Required where there is no global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Outside a browser, send what is queued when the process exits (SIGINT, SIGTERM, beforeExit). Default `true`. */
  autoFlushOnExit?: boolean;
  /**
   * No periodic send: events go out when a batch fills up and on `flush()` / `shutdown()`. Default `false`. On an
   * edge runtime (Vercel Edge, Cloudflare Workers) the timer starts with the first event, not when the tracker is made.
   */
  disableTimer?: boolean;

  /**
   * Persist the pending queue to `localStorage` in the browser so it survives
   * reloads/tab closes (default `true`). Queued events can include `userId`
   * and custom `properties`, which end up unencrypted in `localStorage` while
   * this is on. Set to `false` to keep the queue in memory only - events are
   * lost if the page is closed before they're delivered. With `false`, a user,
   * an anonymous id and an `eventra_aid` cookie kept by an earlier visit are removed.
   */
  persistQueue?: boolean;

  /**
   * Report delivery problems to Eventra (default `true`): how many events the
   * SDK dropped or failed to deliver, by reason, sent as numbers only with the
   * next successful batch (never event names, user ids or properties, never
   * billed). A client that is fully blocked cannot report until a later batch
   * gets through. Set to `false` to send nothing extra.
   */
  diagnostics?: boolean;

  /**
   * Node only. On SIGINT/SIGTERM the SDK flushes its queue (bounded by
   * `shutdownTimeoutMs`). By default (`true`), when no other listener for the
   * signal exists, it then re-raises the signal so the process ends as Node
   * would end it without the SDK; when the app has its own listener the SDK
   * only flushes and the app owns its shutdown. Set `false` to only flush and
   * never re-raise: then, if the SDK is the only handler, the app must exit
   * itself (a signal listener cancels Node's default "exit on signal").
   */
  exitOnSignal?: boolean;

  /**
   * Total time `shutdown()` may spend flushing (default 10000 ms). When a
   * server is down or rate limiting, shutdown gives up after this instead of
   * waiting for every retry and `Retry-After` delay.
   */
  shutdownTimeoutMs?: number;

  /** Called with the number of events dropped: a full queue, an invalid or too large event, or what was still queued at `destroy()`. */
  onEventsDropped?: (count: number) => void;

  /** Called when the server rejects events (4xx except 429) */
  onDeliveryFailed?: (info: {
    status: number;
    events: TrackEvent[];
  }) => void;

  /**
   * Warn once when none of the first 50 events carries a user id (default `true`): in a browser bundle not
   * built for production, on a server only with `NODE_ENV=development`, never in test runs. Set `false` for an
   * app that has no signed-in users.
   */
  identifyHint?: boolean;

  /**
   * Give every browser an anonymous id (default `true`), so what a visitor does before signing in is counted
   * for them once the same browser sends an event with a userId (needs "anonymous tracking" turned on for the
   * project in the dashboard). The id lives in localStorage and in the first-party cookie `eventra_aid` (so your
   * own server can name the same visitor), both only while `persistQueue` is on; with `persistQueue: false`
   * it lives in memory until the page is reloaded. Set `false` to send no anonymous id at all; an id kept by
   * an earlier visit (localStorage and the cookie) is then removed.
   */
  anonymousId?: boolean;

  /**
   * Keep the anonymous id in the `eventra_aid` cookie as well as in localStorage (default `true`). Set `false`
   * when you do not want the SDK to set a cookie: the id then stays in localStorage, and a server cannot read it.
   * A cookie set by an earlier visit is neither read nor kept: it is removed when the tracker is created.
   */
  anonymousIdCookie?: boolean;

  /** Multi-tab mode (browser only) */
  multiTabMode?: "independent" | "leader";
}

export interface TrackEvent {
  idempotencyKey: string;
  name: string;
  userId?: string;
  anonymousId?: string;
  properties?: Record<string, unknown>;
  timestamp: string;
}

export interface SdkInfo {
  name: string;
  version: string;
  runtime: string;
}
