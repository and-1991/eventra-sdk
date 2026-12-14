<p align="center">
<img src="./assets/eventra-icon-animated.svg" width="120">
</p>

# Eventra SDK

<p align="center">
  <a href="https://www.npmjs.com/package/@eventra_dev/eventra-sdk"><img alt="npm version" src="https://img.shields.io/npm/v/@eventra_dev/eventra-sdk.svg?style=flat-square&color=blue"></a>
  <a href="https://www.npmjs.com/package/@eventra_dev/eventra-sdk"><img alt="npm downloads" src="https://img.shields.io/npm/dm/@eventra_dev/eventra-sdk.svg?style=flat-square&color=blue"></a>
  <a href="https://github.com/and-1991/eventra-sdk/actions/workflows/test.yml"><img alt="tests" src="https://img.shields.io/github/actions/workflow/status/and-1991/eventra-sdk/test.yml?branch=main&label=tests&style=flat-square&logo=vitest&logoColor=white"></a>
  <img alt="tests passing" src="https://img.shields.io/badge/tests-486%20passing-brightgreen?style=flat-square&logo=vitest&logoColor=white">
  <img alt="test suites" src="https://img.shields.io/badge/suites-31-brightgreen?style=flat-square">
  <img alt="coverage" src="https://img.shields.io/badge/coverage-100%25-brightgreen?style=flat-square&logo=vitest&logoColor=white">
  <img alt="node" src="https://img.shields.io/node/v/@eventra_dev/eventra-sdk?style=flat-square&color=darkgreen&logo=node.js&logoColor=white">
  <a href="https://www.typescriptlang.org/"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-ready-blue?style=flat-square&logo=typescript&logoColor=white"></a>
  <img alt="license" src="https://img.shields.io/npm/l/@eventra_dev/eventra-sdk?style=flat-square&color=lightgrey">
</p>

Production-grade analytics SDK for tracking **feature usage, product behavior, and backend activity**.

Eventra helps you:

- Track feature adoption 
- Detect unused features 
- Understand user behavior 
- Monitor backend usage 
- Analyze product growth

---

## Why Eventra

Eventra SDK is:

- Lightweight (about 11 KB minified and gzipped, no dependencies)
- Runtime-aware (Browser, Node, Edge, Serverless)
- Resilient (batching + retry + circuit breaker)
- Durable (browser persistence)
- Consistent (same delivery model across all environments)
- TypeScript-first

---

## Installation

```bash
npm i @eventra_dev/eventra-sdk
```

```bash
pnpm add @eventra_dev/eventra-sdk
```

```bash
yarn add @eventra_dev/eventra-sdk
```

---

## Quick Start

```ts
import { Eventra } from "@eventra_dev/eventra-sdk";

const tracker = new Eventra({
  apiKey: "YOUR_PROJECT_API_KEY",
});

tracker.track("checkout.completed", {
  userId: "user_123",
});
```

That's it. Two things every app needs:

- **One tracker per app.** Create it once, in a module of its own, and import it where you track. A new tracker per render or per request adds timers and listeners each time.
- **On serverless and edge, `await tracker.flush()` before the response ends** (or hand it to `waitUntil`), as in [Serverless](#serverless-important). The platform may freeze the function as soon as it returns.

To send nothing in development, tests or before consent, create it with `enabled: false` (see [Turning it off](#turning-it-off)).

By default, events are sent to `https://api.eventra.dev/api/v1/ingest/batch`.

The SDK automatically handles:

- batching 
- retries 
- queueing 
- flushing 
- runtime adaptation

---

## Identify users

Unique users, the Users page and per-user numbers in the dashboard (Top users, users on Declining) need to know whose event it is. Without a `userId` the events still count as uses (dead, new and declining features work as before), but nothing can be counted per user.

Already pass `userId` to every `track()`? Nothing to change: it still works and can be mixed with the methods below.

**Browser and React Native:** call `identify()` once after sign-in (and when the page loads with a signed-in user), and `reset()` in your sign-out handler. Every following `track()` gets that user:

```ts
tracker.identify(user.id);
tracker.track("export.clicked"); // sent with userId = user.id

// in your sign-out handler (not while auth is still loading)
tracker.reset();
```

- The user is kept in `localStorage` (with `persistQueue: false` in memory only, and a user stored earlier is removed), so the first events after a reload are not sent without it.
- `identify()` and `reset()` reach every open tab of the site. `reset()` also removes a user stored by an earlier visit.
- The stored user belongs to your API key: another Eventra project on the same site (a third-party widget, say) never sees it or resets it. The same holds for the pending events (see [Browser](#browser)).
- `getUserId()` returns the current user.
- In React Native `identify()` works in memory. In Next.js and other SSR apps, call it in client code (an effect), not while rendering on the server.

**Everywhere else** (Node, serverless, edge, Deno, Cloudflare Workers) one instance may serve many users at once, so `identify()` is ignored there with one warning. Use `withUser()` for each request instead:

```ts
// in a request handler (Express, Nest, a serverless function); req.user is set by your auth middleware
app.post("/invoices", (req: Request & { user?: { id: string } }, res) => {
  tracker.withUser(req.user?.id).track("invoice.created", { properties: { plan: "pro" } }); // undefined: no user
  res.sendStatus(201);
});
```

`withUser()` returns a light object over the same queue, so making one per request is cheap. It works in every runtime. `withUser(undefined)`, `withUser(null)` or an invalid id give events without a user, never the user of `identify()`. Call it where you track (or keep it in a typed variable): the Eventra CLI finds `tracker.withUser(id).track("x")` and `const t = tracker.withUser(id); t.track("x")`, but not a scope stored on an untyped object such as `req.tracker`.

**Which user an event gets:** the `userId` passed to `track()` first (`null` sends the event without a user; an empty or blank one counts as not given), then the user of `withUser()`, then the one of `identify()`. The user is fixed when `track()` is called, so an event tracked just before `reset()` keeps its user.

**Before sign-in (anonymous visitors).** In a browser the SDK gives every visitor an anonymous id (`anon_...`) and sends it with each event. The first event that carries it together with a user id tells Eventra who that visitor is; when the project has "Count visitors who have not signed in" turned on (Project settings), everything the visitor did before counts for that user, once, so nobody is counted twice. The id is kept in localStorage and in the first-party cookie `eventra_aid` (a year, `Path=/`, `SameSite=Lax`, `Secure` on https), both only while `persistQueue` is on; with `persistQueue: false` it lives until the page is reloaded and no cookie is set. `reset()` also makes a new id, so the next person on that browser is not counted for the user who left. Both storages need the same consent as the rest of your tracking storage: `anonymousIdCookie: false` keeps the cookie out, `anonymousId: false` sends no id at all. Switching a live site to one of these (or to `persistQueue: false`), for example when a visitor withdraws consent, also cleans up: the tracker created with the new options removes the `eventra_aid` cookie an earlier visit set and does not read it, and `anonymousId: false` and `persistQueue: false` remove the stored id too.

On a server the SDK cannot know the visitor, so name them from the request. `withRequest(req, userId)` reads the `eventra_aid` cookie of a Node or Express request, a Fetch `Request` or `Headers` (Next.js, Hono, Workers, Deno, Bun), a Next.js `cookies()` store (`await` it first in Next.js 15 and later: a Promise is not read, and the SDK warns once when it gets one) or the `Cookie` header text, and returns a tracker like `withUser()`. Do it where the user signs in, so that event carries both ids:

```ts
app.post("/login", async (req, res) => {
  const user = await signIn(req.body);
  tracker.withRequest(req, user.id).track("user.signed_in");
  res.sendStatus(204);
});
```

`withUser(userId, { anonymousId })` and `track(name, { userId, anonymousId })` take the id by hand, and `anonymousIdFromRequest(req)` (exported, with the cookie name as `ANONYMOUS_COOKIE_NAME`) reads it for you. An id that is not 8-64 characters of `A-Z a-z 0-9 _ -` is not sent. The first link of an anonymous id wins: a second user who signs in on the same browser counts for themselves and the link stays with the first, and several browsers of one user all merge into that user. `getAnonymousId()` returns the id of the browser. An SDK older than this sends no anonymous id and counts exactly as before. If the API you send to does not know the anonymous id yet (an older one, or one rolled back), it refuses the batch with a 400 or 422; the SDK then sends the same events once more without the id and stops sending it for the rest of the page, so no events are lost.

**Your responsibilities.** You decide what is sent and you are the controller of your end users' data (Eventra is your processor, see its Privacy Policy and Terms of Use). The anonymous id is a persistent identifier stored on the visitor's device, in `localStorage` and in the cookie `eventra_aid`, so where the law requires consent before that, collect it first and create the tracker afterwards (or construct it with `persistQueue: false`, `anonymousIdCookie: false` or `anonymousId: false`). Give your users the notices the law requires, turn on "Count visitors who have not signed in" in a project only where you may lawfully do so, send an internal or hashed id and no names, emails or other sensitive personal data, and handle your users' requests (to remove a user id and the anonymous ids linked to it from a project, email Eventra).

Pass your own internal id (or a hash of it), never an email or a phone number. `identify()` and `withUser()` refuse text that names nobody (`"undefined"`, `"null"`, blanks), which is what `String(user?.id)` gives for a missing user.

The SDK warns once when none of the first 50 events has a user id: in a browser bundle that is not built for production, and on a server only when `NODE_ENV` is `development` (Lambda and many containers set none in production). Test runs (`NODE_ENV=test`) never warn. `identifyHint: false` turns it off for an app without signed-in users.

---

## Runtime Behavior

Eventra SDK adapts automatically:

| Environment | Behavior                               |
| ----------- | -------------------------------------- |
| Browser     | batching + persistence + retry         |
| Node.js     | batching + retry                       |
| Serverless (AWS Lambda, Google Cloud Run and Cloud Functions, Firebase Functions, Azure Functions) | a send starts on each `track()` + retry; still `await tracker.flush()` before returning |
| Edge (Vercel Edge, Cloudflare Workers) | batching + retry; the timer starts with the first event, so a tracker made at module level is allowed |
| Anything else | batching + retry, the timer starting with the first event |

No config needed. Serverless is recognised by a variable the platform sets: `AWS_LAMBDA_FUNCTION_NAME` (AWS Lambda), `K_SERVICE` (Cloud Run, Cloud Functions and Firebase Functions 2nd gen), `FUNCTION_TARGET` (Cloud Functions and Firebase Functions 1st gen) or `FUNCTIONS_WORKER_RUNTIME` (Azure Functions). Cloud Run and Cloud Functions stop giving the process CPU once the response is sent, so a batch waiting for the timer would wait until the next request.

---

## Event Properties

You can attach any JSON data:

```ts
tracker.track("checkout.completed", {
  userId: "user_123",
  properties: {
    plan: "pro",
    price: 29,
    currency: "USD"
  }
});
```

Minimal:

```ts
tracker.track("app.loaded");
```

Event names lose invisible characters (control characters such as tabs and line breaks, zero-width spaces, direction marks and overrides, the BOM, the soft hyphen, tag characters; the zero-width joiners inside emoji are kept) and half-surrogates (the server removes them too, so two names that look the same are one event), are trimmed, cut to 64 characters and trimmed again, `userId` is cut to 120 (API limits); a cut never leaves half of an emoji, so the name is the one the CLI catalog holds. A numeric `userId` is written out as text, and `null` or an object means no user id (`null` also overrides a user set by `identify()` or `withUser()`). `properties` are copied when you call `track()`, so changing the object afterwards does not change the event. `track()` never throws: an empty name, or properties that exceed the depth/size limits, are dropped silently and reported via `onEventsDropped` instead. A properties object with more than 50,000 values in all is refused as soon as its keys are listed, without walking it (listing the keys of a huge object is the only cost left: about 0.35 s for a million).

### Properties on every event

```ts
const tracker = new Eventra({
  apiKey: "...",
  defaultProperties: { appVersion: "1.4.0", environment: "production" },
});

// later, for example after a feature flag loads
tracker.setDefaultProperties({ appVersion: "1.4.0", environment: "production", checkoutV2: true });
```

They are added to every event; a property of the event itself with the same name wins. `setDefaultProperties()` replaces the earlier ones (`{}` clears them) and keeps a copy. Invalid ones (not a plain object, too large or too deep) are ignored with a warning, and the previous ones stay. The size limit applies to an event's properties together with these.

### Typed event names

```ts
type AppEvent = "checkout.completed" | "signup.started" | "export.downloaded";

export const tracker = new Eventra<AppEvent>({ apiKey: "..." });

tracker.track("checkout.completed");   // ok
tracker.track("checkout.complete");    // type error: not an AppEvent
tracker.withUser(id).track("signup.started");
```

Without a type argument `track()` takes any string. The Eventra CLI finds the calls of a typed tracker the same way.

---

## Common Examples

### Feature Usage

```ts
tracker.track("feature.used", {
  userId: "user_123",
  properties: {
    feature: "dashboard"
  }
});
```

---

### Page View

```ts
tracker.track("page.viewed", {
  properties: {
    path: window.location.pathname
  }
});
```

---

### API Usage

```ts
tracker.track("api.request", {
  properties: {
    endpoint: "/checkout",
    method: "POST",
    status: 200
  }
});
```

---

### Error Tracking

```ts
tracker.track("error.occurred", {
  properties: {
    message: "Payment failed",
    code: "PAYMENT_ERROR"
  }
});
```

---

## Where You Can Use It

- Browser apps
- React / Next.js 
- Node.js backends 
- NestJS services 
- Express APIs 
- Edge runtimes 
- Serverless (on every platform, AWS Lambda included, `await tracker.flush()` before the handler returns, as in the example below)
- Bun / Deno

The browser mode (persistence, tab-close flush) is used only when `window` and `document` both have `addEventListener`. A global `window` without them (React Native, Deno 1.x) does not count as a browser, so the constructor does not throw there; the queue then lives in memory.

---

## Usage by Environment

### Browser

```ts
const tracker = new Eventra({
  apiKey: "...",
});

tracker.track("page.viewed");

// after sign-in (and on load when the user is already signed in)
tracker.identify(user.id);
// in your sign-out handler
tracker.reset();
```

- batching  
- retry  
- persistence (localStorage)
- one user for every following event, kept across reloads and tabs (see [Identify users](#identify-users))  
- flush on tab close (`fetch` with `keepalive`)

In Next.js (and anything with hot reload), keep the one tracker on `globalThis`, so a reload of the module does not make a second one with its own timer:

```ts
// lib/eventra.ts
import "client-only"; // optional: a build error if a server component imports it
import { Eventra } from "@eventra_dev/eventra-sdk";

const g = globalThis as typeof globalThis & { __eventra?: Eventra };
export const tracker = (g.__eventra ??= new Eventra({ apiKey: process.env.NEXT_PUBLIC_EVENTRA_API_KEY! }));
```

By default (`multiTabMode: "independent"`) every open tab shares its pending events with the others, so the events of a tab that closes are not lost. An event another open tab just announced is left to that tab for 15 seconds (it sends within its flush interval and tells the others); only after that does another tab send it, for example when the first tab was closed. Events read back from storage (an earlier page, a closed tab) are sent at once. An event keeps the same idempotency key in every tab, so it is counted once even if two tabs send it. Use `"leader"` to have one tab send for all of them.

The pending events, the tabs that share them and the leader tab belong to your API key: when a site runs two Eventra projects (your app and a third-party widget, say), neither ever sees or sends the other's events. A queue left by SDK 2.1.0 or older, which was shared by every key, is taken once by the first tracker that loads.

`await tracker.flush()` also removes what it delivered from `localStorage` before it resolves, so a tracker created right after it does not send those events again.

Optional - single sender across tabs:

```ts
const tracker = new Eventra({
  apiKey: "...",
  multiTabMode: "leader",
});
```

**Privacy note:** persistence stores the pending queue - including any `userId`/`properties` you pass to `track()` - as plaintext JSON in `localStorage` so it survives reloads. If that's a concern (e.g. properties may carry PII on a shared/public device), disable it:

```ts
const tracker = new Eventra({
  apiKey: "...",
  persistQueue: false,
});
```

Writes to `localStorage` are coalesced: a burst of `track()` calls costs one write about 50 ms later, not one write per call, and the queue is written immediately on `pagehide`, when the tab becomes hidden, and on `shutdown()`/`destroy()`. Closing or navigating away does not lose events that fit in storage; only a hard crash of the tab in that ~50 ms window can.

On `pagehide` what is queued is sent at once with `fetch` `keepalive`, even while another request is still running (the browser cancels that one when the page goes away, so its events are sent again in the keepalive request; the server counts an event once by its idempotency key). One keepalive request carries at most 60,000 bytes (or `maxPayloadBytes` when that is smaller) and 500 events, so a very large queue is not all sent then; the rest stays in `localStorage` for the next visit. After a back/forward cache restore (`pageshow`) requests are normal again.

`localStorage` is shared with your own app, so the SDK keeps its queue there to about 1 MB (1,000,000 characters of JSON) and your own writes keep working. When the queue is larger, only the newest events are written; the older ones stay in the in-memory queue and are still delivered while the page is open, but would not survive the page closing before that.

Events kept in `localStorage` have a maximum age of 14 days: when the queue is loaded again (page load, another tab writing it), events older than that are dropped. The server only remembers idempotency keys for 30 days, so an event that was already delivered while the page was closing (whose response is never seen) must not be re-sent by a visitor who comes back months later and be counted twice.

With `persistQueue: false`, nothing is written to `localStorage`; the queue lives in memory only and is lost if the page closes before delivery (sharing events between tabs via `BroadcastChannel` still works, since that's never written to disk).

---

### Node.js

```ts
const tracker = new Eventra({
  apiKey: "...",
});

tracker.track("invoice.created");

// one process serves many users: bind the user per call or request
export function onInvoiceCreated(userId: string) {
  tracker.withUser(userId).track("invoice.created");
}
```

- batching  
- retry  
- auto flush (interval)  
- graceful shutdown support
- `identify()` is ignored here, use `withUser()` (see [Identify users](#identify-users))

---

### Serverless (IMPORTANT)

```ts
// created once, outside the handler: the platform reuses it between invocations.
// A new Eventra per call keeps adding exit listeners and is never cleaned up.
const tracker = new Eventra({
  apiKey: "...",
});

export default async function handler(req, res) {
  // one instance serves many users: bind the user of this request
  tracker.withUser(req.user?.id).track("function.called");

  await tracker.flush();

  res.status(200).end();
}
```

- always `await tracker.flush()` before the response ends, on every platform. On AWS Lambda, Cloud Run, Cloud Functions, Firebase and Azure Functions a send starts with each `track()`, but nothing waits for it: the platform freezes or throttles the function once the handler returns, and `beforeExit` never runs there
- on Vercel and Cloudflare Workers you can pass the flush to `waitUntil` instead of waiting for it, so the response is not held back: `ctx.waitUntil(tracker.flush())` in a Worker, `waitUntil(tracker.flush())` from `@vercel/functions`
- retry
- optimized for short-lived environments
- `identify()` is ignored here, use `withUser()` (see [Identify users](#identify-users))

---

## Configuration

```ts
const tracker = new Eventra({
  apiKey: "YOUR_PROJECT_API_KEY",
  flushInterval: 2000,
  maxBatchSize: 50,
  maxQueueSize: 10000,
  maxRetries: 3,
  retryBaseDelayMs: 300,
  maxPayloadBytes: 60000,
  onEventsDropped: (count) => {
    console.warn(`Dropped ${count} event(s)`);
  },
  onDeliveryFailed: ({ status, events }) => {
    console.error(`Ingest rejected batch (${status})`, events.length);
  },
});
```

`endpoint` is optional - omit it to use the production ingest URL. Use `https`: a plain `http` endpoint on a remote host logs a warning, since the API key would travel unencrypted (`localhost` is exempt). The SDK never follows a redirect when sending, so the key cannot be forwarded to another host. A redirect is not a server rejection, so `onDeliveryFailed` is not called for it: the events stay queued and are retried, and in Node (and other runtimes whose `fetch` names the redirect) the SDK logs one warning telling you to check the endpoint URL. A browser only reports a failed request, so there a redirect looks like any other network failure.

For self-hosted or local development:

```ts
const tracker = new Eventra({
  apiKey: "...",
  endpoint: "...",
});
```

---

##  Options

| option | description |
| ------------- | --------------------------- |
| apiKey | Project API key (required). Create it with `SDK` access in the dashboard (a key made for the CLI is refused with 403) |
| endpoint | Ingest batch URL (default: `https://api.eventra.dev/api/v1/ingest/batch`) |
| flushInterval | Flush interval (ms, default: 2000) |
| maxBatchSize | Events per batch (default: 50, at most 500 - the most the ingest API accepts in one request) |
| maxQueueSize | Most events waiting to be sent (default: 10000). While the queue is full a new event is dropped and reported to `onEventsDropped` |
| maxRetries | Total delivery attempts per batch (default: 3, at most 20; `0` still makes one attempt) |
| retryBaseDelayMs | Base delay for exponential backoff (ms, default: 300; each wait is capped at 30 s) |
| maxPayloadBytes | Max serialized batch size (default: 60000) |
| fetchImpl | Custom `fetch` (Node without native fetch, tests) |
| autoFlushOnExit | Node / serverless, default `true`: flush what is queued when the script ends by itself (`beforeExit`, bounded by `shutdownTimeoutMs`) and on `SIGINT`/`SIGTERM`. `process.exit()` and a crash do not run it, so call `await tracker.shutdown()` first |
| defaultProperties | Properties sent with every event; a property of the event wins. Change them with `setDefaultProperties()`. See [Properties on every event](#properties-on-every-event) |
| enabled | `false` makes a tracker that does nothing: no requests, timers, storage or cookie, no `apiKey` needed, and every method is safe to call (default: `true`). See [Turning it off](#turning-it-off) |
| disableTimer | No periodic send: events go out when a batch fills up and on `flush()` / `shutdown()` (default: `false`). On an edge runtime the timer starts with the first event anyway, never at module load |
| onEventsDropped | Called when events are dropped (queue full, an invalid event, or a single event above `maxPayloadBytes`), normally once per dropped event, so the count is 1; when a saved queue is trimmed at load, the number removed |
| onDeliveryFailed | Callback on permanent ingest errors (4xx except 429). The whole rejected batch is dropped, including events that were valid, because the server does not say which one it refused. The first time it happens the SDK also logs one console warning with the status and what to check (the API key for 401 and 403, the endpoint for 404), so a wrong or revoked key is not silent. A single event above `maxPayloadBytes` is reported here too, with status `413`, besides `onEventsDropped` |
| multiTabMode | `"independent"` (default) or `"leader"` (browser only) |
| exitOnSignal | Node only, default `true`: on `SIGINT`/`SIGTERM` the SDK flushes (bounded by `shutdownTimeoutMs`) and then, when no other listener for the signal exists, re-raises it so the process ends as it would without the SDK; when your app has its own listener the SDK only flushes. `false` only flushes and never re-raises. See [Shutdown](#shutdown) |
| shutdownTimeoutMs | Total time `shutdown()` may spend flushing (default: 10000). It gives up after this, so a dead or rate-limited server cannot hold a `SIGTERM` shutdown past your grace period |
| diagnostics | Report delivery problems (counts only) with the next successful batch, default `true`; `false` sends nothing extra. See [Delivery diagnostics](#delivery-diagnostics) |
| persistQueue | Persist the queue to `localStorage` in the browser (browser only, default: `true`) - `false` keeps it in-memory only, avoiding writing `userId`/`properties` to disk (the user of `identify()` is then kept in memory too, and a user, anonymous id and `eventra_aid` cookie stored by an earlier visit are removed) |
| anonymousId | Give every browser an anonymous id that is sent with each event (browser and React Native, default: `true`). `false` sends none and removes an id an earlier visit stored (localStorage and cookie). See [Identify users](#identify-users) |
| anonymousIdCookie | Also keep the anonymous id in the first-party cookie `eventra_aid` so your server can read it with `withRequest()` (browser only, default: `true`, only while `persistQueue` is on). `false` sets no cookie, does not read one, and removes the cookie an earlier visit set |
| identifyHint | Warn once when none of the first 50 events has a user id (default: `true`): in a browser bundle not built for production, on a server only with `NODE_ENV=development`, never in test runs. `false` for an app without signed-in users. See [Identify users](#identify-users) |

An option with an invalid value (for example `maxBatchSize: 0` or `NaN`, an empty `endpoint`) is ignored with one console warning and the default is used. Callbacks such as `onEventsDropped` and `onDeliveryFailed` can throw or reject without affecting the SDK. Draining a large queue (hundreds of thousands of events) takes time in proportion to its size. Some values are refused at once instead: an `apiKey` with characters a header cannot carry, a `fetchImpl` that is not a function. `endpoint` that is not a URL, invalid `defaultProperties`, an unknown `multiTabMode`, an `enabled`, `diagnostics`, `identifyHint`, `anonymousId` or `anonymousIdCookie` that is not `true` or `false`, a fractional `maxBatchSize` or `maxQueueSize`, a `maxBatchSize` above 500 (500 is used), and a `maxRetries` above 20 (the default 3 is used) are reported with a warning and replaced. A `userId` that is `NaN` or infinite is no user id.

---

## Turning it off

```ts
const key = process.env.NEXT_PUBLIC_EVENTRA_API_KEY;

export const tracker = new Eventra({
  apiKey: key ?? "",
  // nothing is sent in development, in tests, or where the key is not set
  enabled: Boolean(key) && process.env.NODE_ENV === "production",
});
```

With `enabled: false` the tracker sends nothing and keeps nothing: no timer, no exit listeners, no `localStorage`, no anonymous id or cookie. `track()`, `identify()`, `withUser()`, `flush()` and `shutdown()` all work and do nothing, so the code that tracks needs no checks of its own. A missing key with `enabled` left on still throws, so a production build without its key fails loudly. To start tracking after consent, create the tracker at that moment.

---

## Manual Flush

```ts
const { delivered, pending } = await tracker.flush();
```

`flush()` resolves with how many events the API accepted while it ran (`delivered`) and how many are still queued (`pending`); it never rejects. `pending` above 0 means the API could not be reached, or the circuit breaker or a `Retry-After` wait held the events back: a later flush, the timer or `shutdown()` sends them.

`flush()` also waits for a send that is already running (the timer, a full batch, or the per-call flush on serverless), so awaiting it in a serverless handler is enough. While the circuit breaker is open or a `Retry-After` wait is active it resolves without sending, and the events stay queued.

---

## Shutdown

Graceful shutdown - flush first, then cleanup:

```ts
await tracker.shutdown();
```

On `SIGINT`/`SIGTERM` the SDK flushes its queue (within `shutdownTimeoutMs`). Registering any signal handler cancels Node's default "exit on SIGINT/SIGTERM", so the SDK keeps that default for you:

- **Nobody else listens to the signal** (a plain Express server, for example): after the flush the SDK re-raises the signal and the process ends as it would have without the SDK, so `docker stop` or a Kubernetes rollout does not wait for `SIGKILL`. When the process is PID 1 in a container (no init such as `tini`), where a re-raised signal would be ignored, it exits with code 130 (`SIGINT`) or 143 (`SIGTERM`) instead.
- **Your app has its own listener** (your own `process.on("SIGTERM")`, `process.once`, NestJS `enableShutdownHooks()`): the SDK only flushes and your app owns its shutdown. This is decided when the signal arrives (the SDK's listener runs first), so a listener that removes itself while it shuts down is never cut off by a re-raise.

All live instances share one `SIGINT`, one `SIGTERM` and one `beforeExit` listener, so making several (or one per request without `destroy()`) does not pile up listeners; on a signal every instance flushes before the signal is re-raised, and one instance with `exitOnSignal: false` turns the re-raise off for all. Several instances alive at once are reported with one warning, not one per instance.

A `process.on`/`process.once` listener of your own replaces Node's default exit, and the SDK does not re-raise next to it, so that listener has to end the process itself. Awaiting `shutdown()` alone leaves the process running:

```ts
process.on("SIGTERM", async () => {
  await tracker.shutdown();
  // your own cleanup here
  process.exit(0);
});
```

If you have nothing else to do on the signal, leave the listener out: the default (`exitOnSignal: true`) already flushes and then ends the process.

Set `exitOnSignal: false` to only flush and never re-raise. Then, if the SDK is the only signal handler in your process, **your app must exit itself** (for example `process.exit()` after your cleanup).

`shutdown()` has a total time budget (`shutdownTimeoutMs`, default 10 s). While it runs, retries and `Retry-After` waits that do not fit in what is left are skipped and requests are cut at the deadline, so a server that is down or rate limiting cannot hold the process past a typical termination grace period; events that could not be sent stay in the persisted queue (browser) or are lost with the process (Node). The flush timer never keeps a Node process alive on its own, and events still queued when a script ends are sent on `beforeExit` (each time the loop drains, so later ones too, within the same budget); `process.exit()` or a crash skips that. `track()` after `shutdown()` is ignored without a callback. `shutdown()` waits for a flush that is already running before sending what is left.

For Node / serverless, prefer explicit shutdown over relying on process signals:

```ts
await tracker.flush();
await tracker.shutdown();
```

`destroy()` stops timers and listeners immediately without flushing, and a retry that is waiting does not run. In a browser the queue stays in `localStorage` for the next page; where it cannot be kept (Node, `persistQueue: false`, blocked storage) the events still queued are reported to `onEventsDropped` (a batch already in flight is not counted).

---

## Delivery diagnostics

The SDK counts what it could not deliver and tells Eventra with the next batch that gets through, so the dashboard can show how many events never arrived and why. It is on by default and switched off with `diagnostics: false`.

What is counted (numbers only, never event names, user ids or properties):

| group | reason | meaning |
|-------|--------|---------|
| dropped (events) | `queue_full` | the queue overflowed |
| | `invalid_event` | empty name, or properties over the depth/size limits |
| | `too_large` | a single event above `maxPayloadBytes` |
| | `rejected` | the server answered 4xx (not 429) |
| failed (send attempts) | `network` | blocked, offline, DNS or timeout, after the retries |
| | `server_error` | 5xx after the retries |
| | `rate_limited` | 429 after the retries |
| (detail) | `circuit_open` | the circuit breaker opened; listed by reason only, not added to `failedTotal` |

A failed batch is not lost: its events stay queued. `failedTotal` counts failed send attempts (a batch that could not be delivered after all its retries counts once, whatever the number of events or HTTP requests in it), `droppedTotal` counts events that are gone. The two are different units and are not added together.

How it is sent: as optional metadata in the batch envelope, never as an event, so it is not billed and an event count never includes it.

```json
{
  "sentAt": "2026-03-12T10:00:00Z",
  "sdk": { "name": "@eventra_dev/eventra-sdk", "version": "<sdk-version>", "runtime": "browser" },
  "diagnostics": {
    "reportId": "0b6f3c52-3a2a-4a3e-8f0e-1b2f6f2d9b11",
    "since": "2026-03-12T09:41:00.000Z",
    "droppedTotal": 3,
    "failedTotal": 2,
    "byReason": { "queue_full": 3, "network": 2 },
    "queued": 12,
    "sdkVersion": "<sdk-version>"
  },
  "events": []
}
```

- A report is built from the counters since the last acknowledged one, and is removed only after the server answers 2xx for the batch that carried it. If that batch fails, the same report (same `reportId`) is sent again, and the server counts a `reportId` once, so a retry never double counts.
- In the browser the counters are kept with the queue (`localStorage`, same debounce) and survive a reload; with `persistQueue: false` they stay in memory.
- A server that does not know the field and rejects the batch with 400/422 gets the same batch again without it (no event is lost), and the SDK stops sending the field.
- **Limit:** a client that is fully blocked (an ad blocker, a firewall) cannot report anything: the report travels with a successful batch, so it only arrives once a later batch gets through. To reduce blocking, send events through a first-party endpoint on your own domain (a reverse proxy that forwards `/eventra/ingest` to Eventra's ingest URL, with the `x-api-key` header passed through) and set `endpoint` to it. In a browser the endpoint can be a path on your own site (`endpoint: "/eventra/ingest"`): it is resolved against the page. Elsewhere there is no page to resolve it against, so give a full URL.

---

## Reliability Features

Eventra SDK includes:

- Idempotency (UUID v4 per event, stable across retries)
- Retry with exponential backoff + jitter (capped); `Retry-After` on 429/5xx is honoured (up to 30 s), also for the next scheduled flush after the last attempt
- Circuit breaker with half-open recovery: one probe request, cooldown doubles after each failed probe (5 s up to 60 s)
- Queue-based delivery (all runtimes)
- Safe dequeue (events removed only after successful ingest)
- Queue persistence (browser) with merge + cross-tab sync - opt out via `persistQueue: false` if `localStorage` isn't acceptable for your data
- Multi-tab leader election with re-election
- `fetch` + `keepalive` on tab close (with `x-api-key`, size-checked)
- `pagehide` + `visibilitychange` flush hooks
- Property validation at `track()` (depth + size) - fails soft via `onEventsDropped`, `track()` never throws
- Payload byte limits per batch
- Permanent error handling via `onDeliveryFailed` (401, 422, etc.)
- Automatic requeue on network errors and 429 / 5xx
- Delivery diagnostics: counts of dropped / failed events sent with the next successful batch (opt out with `diagnostics: false`)

---

## Test Coverage

**100% statement/function/line coverage, 99.89% branch coverage** (v8 provider, `pnpm test:coverage`).

**Mutation testing** (`pnpm test:mutation`, Stryker over all of `src/client.ts`, `src/diagnostics.ts` and `src/anonymous.ts`, about 30 minutes): 84.6% of mutants killed (2026-11-16, before `src/anonymous.ts` was added), the build breaks below 80%. `tests/accuracy.test.ts` pins what decides whether an event reaches the server once and under its catalog name: name and user id cleaning and cutting, idempotency keys in every runtime, UTF-8 payload size, which saved events are read back, Retry-After, the size and depth limits of properties, what each server answer does to a batch, keepalive, and events shared between tabs. Mutants that cannot change behaviour are marked in the code with `// Stryker disable` and the reason.

525 vitest tests across 34 files (plus 10 Playwright tests in a real browser) cover the entire delivery pipeline:

- `track()` validation - name length, userId truncation, properties depth/size, idempotency keys
- Users - `identify()`, `reset()` and `withUser()`, which user wins, keeping the user across reloads and tabs and per API key, ignoring `identify()` outside a browser and React Native, ids that name nobody, the development hint
- Anonymous id - made once per browser, kept in `localStorage` and the `eventra_aid` cookie, shared by tabs and renewed by `reset()`, read from every request shape by `withRequest()`/`anonymousIdFromRequest()`, resent without it to an API that refuses it
- Batching - auto-flush at `maxBatchSize`, periodic flush via timer, queue overflow drop
- Retry & backoff - 429, 5xx, network errors, no-retry on 4xx, fetch timeout/abort
- Circuit breaker - opens after 5 consecutive failed batches (each one after its retries), cools down, resets on success
- Payload guards - multi-batch splitting, oversize event dropped via `onDeliveryFailed(413)`
- Shutdown & destroy - flush ordering, timer teardown, idempotent shutdown, the `shutdownTimeoutMs` budget, signal handling (re-raise only when nobody else listens, PID 1, `exitOnSignal: false`)
- Persisted queue - coalesced writes, 14-day maximum age, delivered-key filtering, cross-tab merge
- Runtime detection - Node, Edge (`EdgeRuntime`, Cloudflare Workers), Serverless (AWS Lambda, Cloud Run / Cloud Functions / Firebase, Azure Functions; an environment that cannot be read counts as Node), unknown fallback, Node process exit handling; on edge the timer starts with the first event
- `enabled: false` - no requests, timers, warnings or apiKey, every method safe
- `flush()` result (delivered and pending), `defaultProperties` / `setDefaultProperties()`, typed event names
- Browser mode - persistence (with its size cap), leader election (including multi-tab lease races), BroadcastChannel sync, `fetch` keepalive, `pagehide` while a request is in flight, `pageshow` after a back/forward cache restore, a `window` that is not a browser
- Storage edge cases - corrupted/blocked localStorage, quota exceeded, queue trimming
- Internal fallbacks - `crypto.getRandomValues` (and a random id when there is no Web Crypto at all, as on Node 18), `Buffer`/string-length byte counting
- Regressions: `flush()` waiting for a flush already in flight, properties copied at `track()`, a corrupt stored queue

Run locally:

```bash
pnpm --filter @eventra_dev/eventra-sdk test
pnpm --filter @eventra_dev/eventra-sdk test:coverage
```

> **Node version note:** the SDK itself supports Node 18+ (see `engines`), but `vitest@4` depends on `node:util`'s `styleText`, which requires Node **≥ 20.12** - running the test suite on an older Node 20.x patch (or Node 18) fails to start. CI runs the matrix on Node 20 and 22; locally, use Node 20.19 or newer (20.x or 22.x).

---

## Event Format

```json
{
  "sentAt": "2026-03-12T10:00:00Z",
  "sdk": {
    "name": "@eventra_dev/eventra-sdk",
    "version": "<sdk-version>",
    "runtime": "browser"
  },
  "events": [
    {
      "idempotencyKey": "550e8400-e29b-41d4-a716-446655440000",
      "name": "user.signed_up",
      "userId": "user_123",
      "anonymousId": "anon_9b2f6c1e-4d3a-4f7e-8a5b-2c1d0e9f8a7b",
      "timestamp": "2026-03-12T10:00:00Z",
      "properties": {}
    }
  ]
}
```

`idempotencyKey` is generated once per event and stays identical across every retry attempt of that event - delivery is **at-least-once, not exactly-once**. A retried batch resends the same events with the same keys, and under a slow network a request can be fully received and processed by the ingestion endpoint even after the SDK's own fetch timed out client-side and moved on to a retry - the backend seeing the same `idempotencyKey` more than once is expected, not a sign of a bug, and should be deduplicated on that key rather than on request count.

Limits enforced by the SDK at `track()` time:

| Field | Limit |
|-------|-------|
| `name` | trimmed, ≤ 64 chars |
| `userId` | ≤ 120 chars |
| `properties` (JSON serialized) | ≤ 32,000 bytes per event |
| Property nesting depth | ≤ 8 |
| Batch payload | ≤ `maxPayloadBytes` (default 60,000) |
| Fetch timeout | 5,000 ms |
| Circuit breaker | opens after 5 consecutive failed batches (each one after its retries), cools down 5,000 ms, doubling after each failed probe up to 60,000 ms |

---

## Docs

https://eventra.dev/docs

---

## License

MIT, copyright (c) 2026 [Yuriy Korolik](https://github.com/and-1991). See [LICENSE](LICENSE). The MIT license covers the code, not the name or the logo of Eventra.
