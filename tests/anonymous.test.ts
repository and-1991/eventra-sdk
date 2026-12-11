import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Eventra, anonymousIdFromRequest, ANONYMOUS_COOKIE_NAME, type TrackerOptions } from "../src";
import { createMockFetch } from "./helpers/mockFetch";
import { installBrowserEnv, type BrowserEnvHandle } from "./helpers/browserEnv";

const ID = "anon_6f1c2b9e-4d3a-4f6e-9a1b-0c2d3e4f5a6b";
const OTHER = "anon_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ANON_PREFIX = "__eventra_a__";

let active: Eventra[] = [];
let env: BrowserEnvHandle | undefined;
// what the browser would send to a server: every Set-Cookie the SDK wrote, as the jar keeps it
let jar: Map<string, string>;
let cookieWrites: string[];

function installCookieJar(handle: BrowserEnvHandle, initial: Record<string, string> = {}) {
  jar = new Map(Object.entries(initial));
  cookieWrites = [];
  Object.defineProperty(handle.document, "cookie", {
    configurable: true,
    get: () => [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
    set: (line: string) => {
      cookieWrites.push(line);
      const [pair] = line.split(";");
      const eq = pair.indexOf("=");
      // Max-Age=0 is how a cookie is removed
      if (/;\s*Max-Age=0(;|$)/.test(line)) jar.delete(pair.slice(0, eq).trim());
      else jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    },
  });
}

function make(extra: Partial<TrackerOptions> = {}) {
  const { fetchImpl, calls } = createMockFetch({ responses: [200] });
  const sdk = new Eventra({ apiKey: "k", disableTimer: true, autoFlushOnExit: false, fetchImpl, ...extra });
  active.push(sdk);
  return { sdk, calls };
}

async function sent(sdk: Eventra, calls: ReturnType<typeof make>["calls"]) {
  await sdk.flush();
  return calls.flatMap((c) => c.body.events);
}

function storedAnonKeys(handle: BrowserEnvHandle): string[] {
  const keys: string[] = [];
  for (let i = 0; i < handle.storage.length; i++) {
    const key = handle.storage.key(i)!;
    if (key.startsWith(ANON_PREFIX)) keys.push(key);
  }
  return keys;
}

afterEach(() => {
  for (const sdk of active) sdk.destroy();
  active = [];
  env?.restore();
  env = undefined;
});

describe("anonymousIdFromRequest", () => {
  const cookie = `a=1; ${ANONYMOUS_COOKIE_NAME}=${ID}; b=2`;

  it.each([
    ["the Cookie header text", cookie],
    ["a Node request", { headers: { cookie } }],
    ["a Node request with the header as a list", { headers: { cookie: [cookie] } }],
    ["a Fetch Request", new Request("https://x.test/", { headers: { cookie } })],
    ["Fetch Headers inside an object", { headers: new Headers({ cookie }) }],
    ["a cookie-parser request", { cookies: { [ANONYMOUS_COOKIE_NAME]: ID } }],
    ["a Next.js cookies() store", { cookies: { get: (n: string) => (n === ANONYMOUS_COOKIE_NAME ? { name: n, value: ID } : undefined) } }],
    ["a quoted and encoded value", `${ANONYMOUS_COOKIE_NAME}="${encodeURIComponent(ID)}"`],
  ])("reads the id from %s", (_what, request) => {
    expect(anonymousIdFromRequest(request)).toBe(ID);
  });

  it.each([
    ["nothing", undefined],
    ["null", null],
    ["a number", 5],
    ["no cookie", { headers: {} }],
    ["another cookie", "a=1; b=2"],
    ["a cookie that is not an id", `${ANONYMOUS_COOKIE_NAME}=short`],
    ["a cookie with a space inside", `${ANONYMOUS_COOKIE_NAME}=anon 12345678`],
    ["headers that throw", { headers: { get: () => { throw new Error("boom"); } } }],
    ["a cookie jar that throws", { get cookies(): never { throw new Error("boom"); } }],
  ])("gives undefined for %s, and never throws", (_what, request) => {
    expect(anonymousIdFromRequest(request)).toBeUndefined();
  });

  it("takes the first of two cookies with the same name, as a server framework does", () => {
    expect(anonymousIdFromRequest(`${ANONYMOUS_COOKIE_NAME}=${ID}; ${ANONYMOUS_COOKIE_NAME}=${OTHER}`)).toBe(ID);
  });
});

describe("the anonymous id of a browser", () => {
  beforeEach(() => {
    env = installBrowserEnv();
    installCookieJar(env);
  });

  it("is made once, sent with every event, and kept in localStorage and in the cookie", async () => {
    const { sdk, calls } = make();

    sdk.track("a");
    sdk.track("b");
    const events = await sent(sdk, calls);

    const id = sdk.getAnonymousId()!;
    expect(id).toMatch(/^anon_[0-9a-f-]{36}$/);
    expect(events.map((e) => e.anonymousId)).toEqual([id, id]);
    expect(events.every((e) => e.userId === undefined)).toBe(true);
    expect(storedAnonKeys(env!)).toHaveLength(1);
    expect(JSON.parse(env!.storage.getItem(storedAnonKeys(env!)[0])!)).toBe(id);
    expect(jar.get(ANONYMOUS_COOKIE_NAME)).toBe(encodeURIComponent(id));
    expect(cookieWrites[0]).toMatch(/Max-Age=31536000; Path=\/; SameSite=Lax/);
  });

  it("is the same browser after a reload: a new instance reads it back", () => {
    const first = make().sdk.getAnonymousId();
    const second = make().sdk.getAnonymousId();

    expect(second).toBe(first);
  });

  it("goes together with the user once identify() was called, in the same event", async () => {
    const { sdk, calls } = make();

    sdk.identify("u1");
    sdk.track("login");
    const [event] = await sent(sdk, calls);

    expect(event.userId).toBe("u1");
    expect(event.anonymousId).toBe(sdk.getAnonymousId());
  });

  it("is the one in the cookie when the cookie and the storage disagree (the server knows the cookie)", () => {
    jar.set(ANONYMOUS_COOKIE_NAME, ID);
    env!.storage.setItem(`${ANON_PREFIX}ee0c38ea`, JSON.stringify(OTHER));

    const { sdk } = make();

    expect(sdk.getAnonymousId()).toBe(ID);
    expect(JSON.parse(env!.storage.getItem(storedAnonKeys(env!)[0])!)).toBe(ID);
  });

  it("is rebuilt from the storage when the cookie is gone, and writes the cookie back", () => {
    env!.storage.setItem(`${ANON_PREFIX}ee0c38ea`, JSON.stringify(ID));

    const { sdk } = make();

    expect(sdk.getAnonymousId()).toBe(ID);
    expect(jar.get(ANONYMOUS_COOKIE_NAME)).toBe(encodeURIComponent(ID));
  });

  it("ignores a stored id that is not a usable id and makes a new one", () => {
    env!.storage.setItem(`${ANON_PREFIX}ee0c38ea`, JSON.stringify("bad id!"));
    jar.set(ANONYMOUS_COOKIE_NAME, "also bad");

    const id = make().sdk.getAnonymousId();

    expect(id).toMatch(/^anon_/);
  });

  it("is replaced by reset(): the next person is not the one who signed out", async () => {
    const { sdk, calls } = make();
    const before = sdk.getAnonymousId();

    sdk.identify("u1");
    sdk.reset();
    sdk.track("after");
    const [event] = await sent(sdk, calls);

    expect(sdk.getAnonymousId()).not.toBe(before);
    expect(event.anonymousId).toBe(sdk.getAnonymousId());
    expect(event.userId).toBeUndefined();
    // the new one is what a reload and the server see
    expect(make().sdk.getAnonymousId()).toBe(sdk.getAnonymousId());
    expect(jar.get(ANONYMOUS_COOKIE_NAME)).toBe(encodeURIComponent(sdk.getAnonymousId()!));
  });

  it("follows another tab that called reset() (the storage event)", () => {
    const { sdk } = make();
    const before = sdk.getAnonymousId();

    env!.storage.setItem(`${ANON_PREFIX}ee0c38ea`, JSON.stringify(OTHER));
    env!.window.dispatch("storage", { key: `${ANON_PREFIX}ee0c38ea` });

    expect(before).not.toBe(OTHER);
    expect(sdk.getAnonymousId()).toBe(OTHER);
  });

  it("ignores a storage event of another key, and follows one of a cleared storage", () => {
    const { sdk } = make();
    const mine = sdk.getAnonymousId();

    env!.storage.setItem(`${ANON_PREFIX}ee0c38ea`, JSON.stringify(OTHER));
    env!.window.dispatch("storage", { key: "something-else" });
    expect(sdk.getAnonymousId()).toBe(mine);

    env!.window.dispatch("storage", { key: null });
    expect(sdk.getAnonymousId()).toBe(OTHER);
  });

  it("warns once about an option that is not true or false, and uses the default", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { sdk } = make({ anonymousId: "yes" as never, anonymousIdCookie: 1 as never });

      expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
        expect.stringContaining('option "anonymousId" is invalid'),
        expect.stringContaining('option "anonymousIdCookie" is invalid'),
      ]);
      expect(sdk.getAnonymousId()).toMatch(/^anon_/);
    } finally {
      warn.mockRestore();
    }
  });

  it("makes no id and writes nothing on reset() with anonymousId: false", () => {
    const { sdk } = make({ anonymousId: false });

    sdk.reset();

    expect(sdk.getAnonymousId()).toBeUndefined();
    expect(storedAnonKeys(env!)).toHaveLength(0);
    expect(cookieWrites).toHaveLength(0);
  });

  it("is not kept anywhere with persistQueue: false, and a stored one is removed", () => {
    env!.storage.setItem(`${ANON_PREFIX}ee0c38ea`, JSON.stringify(ID));
    jar.clear();
    cookieWrites.length = 0;

    const { sdk } = make({ persistQueue: false });
    const id = sdk.getAnonymousId();

    expect(id).toMatch(/^anon_/);
    expect(id).not.toBe(ID);
    expect(storedAnonKeys(env!)).toHaveLength(0);
    expect(cookieWrites).toHaveLength(0);
    expect(sdk.getAnonymousId()).toBe(id);
  });

  it("is kept in localStorage only with anonymousIdCookie: false", () => {
    const { sdk } = make({ anonymousIdCookie: false });

    expect(sdk.getAnonymousId()).toMatch(/^anon_/);
    expect(storedAnonKeys(env!)).toHaveLength(1);
    expect(cookieWrites).toHaveLength(0);
  });

  it("reads the cookie of an earlier visit by default", () => {
    installCookieJar(env!, { [ANONYMOUS_COOKIE_NAME]: ID });

    const { sdk } = make();

    expect(sdk.getAnonymousId()).toBe(ID);
    expect(jar.get(ANONYMOUS_COOKIE_NAME)).toBe(ID);
  });

  it("neither reads nor keeps the cookie of an earlier visit with anonymousIdCookie: false", () => {
    installCookieJar(env!, { [ANONYMOUS_COOKIE_NAME]: ID });

    const { sdk } = make({ anonymousIdCookie: false });

    expect(sdk.getAnonymousId()).toMatch(/^anon_/);
    expect(sdk.getAnonymousId()).not.toBe(ID);
    expect(jar.has(ANONYMOUS_COOKIE_NAME)).toBe(false);
    expect(cookieWrites).toHaveLength(1);
    expect(cookieWrites[0]).toMatch(/^eventra_aid=; Max-Age=0; Path=\/; SameSite=Lax/);
  });

  it("removes the cookie of an earlier visit with persistQueue: false", () => {
    installCookieJar(env!, { [ANONYMOUS_COOKIE_NAME]: ID });

    const { sdk } = make({ persistQueue: false });

    expect(sdk.getAnonymousId()).not.toBe(ID);
    expect(jar.has(ANONYMOUS_COOKIE_NAME)).toBe(false);
  });

  it("removes the cookie and the stored id of an earlier visit with anonymousId: false", () => {
    env!.storage.setItem(`${ANON_PREFIX}ee0c38ea`, JSON.stringify(ID));
    installCookieJar(env!, { [ANONYMOUS_COOKIE_NAME]: ID });

    const { sdk } = make({ anonymousId: false });

    expect(sdk.getAnonymousId()).toBeUndefined();
    expect(jar.has(ANONYMOUS_COOKIE_NAME)).toBe(false);
    expect(storedAnonKeys(env!)).toHaveLength(0);
  });

  it("is not made at all with anonymousId: false", async () => {
    const { sdk, calls } = make({ anonymousId: false });

    sdk.track("a");
    const [event] = await sent(sdk, calls);

    expect(sdk.getAnonymousId()).toBeUndefined();
    expect("anonymousId" in event).toBe(false);
    expect(storedAnonKeys(env!)).toHaveLength(0);
    expect(cookieWrites).toHaveLength(0);
  });

  it("can be named by hand in a call, and null sends the event without one", async () => {
    const { sdk, calls } = make();

    sdk.track("own", { anonymousId: OTHER });
    sdk.track("none", { anonymousId: null });
    sdk.track("bad", { anonymousId: "no good" });
    const events = await sent(sdk, calls);

    expect(events.map((e) => e.anonymousId)).toEqual([OTHER, undefined, undefined]);
  });

  it("is added to the events of withUser() too, as it is the browser's", async () => {
    const { sdk, calls } = make();

    sdk.withUser("u1").track("a");
    const [event] = await sent(sdk, calls);

    expect(event.anonymousId).toBe(sdk.getAnonymousId());
  });

  it("does not survive a queued event that carries an id that is not usable", async () => {
    env!.storage.setItem(
      "__eventra_q__ee0c38ea",
      JSON.stringify([
        { idempotencyKey: "11111111-1111-4111-8111-111111111111", name: "ok", anonymousId: ID, timestamp: new Date().toISOString() },
        { idempotencyKey: "22222222-2222-4222-8222-222222222222", name: "old", timestamp: new Date().toISOString() },
        { idempotencyKey: "33333333-3333-4333-8333-333333333333", name: "bad", anonymousId: "no good", timestamp: new Date().toISOString() },
      ]),
    );

    const { sdk, calls } = make();
    const events = await sent(sdk, calls);

    expect(events.map((e) => e.name)).toEqual(["ok", "old"]);
    expect(events[0].anonymousId).toBe(ID);
  });
});

describe("the visitor of a request on a server", () => {
  it("is named by withRequest(), together with the user", async () => {
    const { sdk, calls } = make();

    sdk.withRequest({ headers: { cookie: `${ANONYMOUS_COOKIE_NAME}=${ID}` } }, "u1").track("login");
    const [event] = await sent(sdk, calls);

    expect(event.userId).toBe("u1");
    expect(event.anonymousId).toBe(ID);
  });

  it("sends just the user when the request has no cookie, and just the visitor when nobody is signed in", async () => {
    const { sdk, calls } = make();

    sdk.withRequest({ headers: {} }, "u1").track("a");
    sdk.withRequest(`${ANONYMOUS_COOKIE_NAME}=${ID}`, null).track("b");
    sdk.withRequest(`${ANONYMOUS_COOKIE_NAME}=${ID}`).track("c");
    const events = await sent(sdk, calls);

    expect(events.map((e) => [e.userId, e.anonymousId])).toEqual([
      ["u1", undefined],
      [undefined, ID],
      [undefined, ID],
    ]);
  });

  it("takes an id given to withUser(), ignores a bad one, and never mixes two requests", async () => {
    const { sdk, calls } = make();
    const one = sdk.withUser("u1", { anonymousId: ID });
    const two = sdk.withUser("u2", { anonymousId: "bad id" });
    const three = sdk.withUser("u3");

    one.track("a");
    two.track("b");
    three.track("c");
    one.track("d");
    const events = await sent(sdk, calls);

    expect(events.map((e) => [e.userId, e.anonymousId])).toEqual([
      ["u1", ID],
      ["u2", undefined],
      ["u3", undefined],
      ["u1", ID],
    ]);
  });

  it("does not make an id of its own on a server, and identify() stays ignored there", async () => {
    const { sdk, calls } = make();

    sdk.track("a");
    const [event] = await sent(sdk, calls);

    expect(sdk.getAnonymousId()).toBeUndefined();
    expect("anonymousId" in event).toBe(false);
  });

  it("lets a call name the visitor on a server", async () => {
    const { sdk, calls } = make();

    sdk.track("a", { userId: "u1", anonymousId: ID });
    const [event] = await sent(sdk, calls);

    expect(event.anonymousId).toBe(ID);
    expect(event.userId).toBe("u1");
  });
});

describe("an API that does not know the anonymous id yet (older, or rolled back)", () => {
  const withId = (sdk: Eventra, name: string) => sdk.track(name, { userId: "u1", anonymousId: ID });
  const bodyHas = (call: { body: { events: Array<Record<string, unknown>> } }) =>
    call.body.events.map((e) => "anonymousId" in e);

  it("gets the same events without the id after a 400, instead of dropping them", async () => {
    const { fetchImpl, calls } = createMockFetch({ responses: [400, 200] });
    const failed = vi.fn();
    const sdk = new Eventra({ apiKey: "k", disableTimer: true, autoFlushOnExit: false, fetchImpl, onDeliveryFailed: failed });
    active.push(sdk);

    withId(sdk, "a");
    withId(sdk, "b");
    await sdk.flush();

    expect(calls).toHaveLength(2);
    expect(bodyHas(calls[0])).toEqual([true, true]);
    expect(bodyHas(calls[1])).toEqual([false, false]);
    // nothing else changed, and the events were delivered
    expect(calls[1].body.events.map((e) => [e.name, e.userId])).toEqual([["a", "u1"], ["b", "u1"]]);
    expect(failed).not.toHaveBeenCalled();
    expect((sdk as unknown as { queue: unknown[] }).queue).toHaveLength(0);
  });

  it("also after a 422, and does not count the retry as one of the attempts", async () => {
    const { fetchImpl, calls } = createMockFetch({ responses: [422, 200] });
    const sdk = new Eventra({ apiKey: "k", disableTimer: true, autoFlushOnExit: false, fetchImpl, maxRetries: 1 });
    active.push(sdk);

    withId(sdk, "a");
    await sdk.flush();

    expect(calls).toHaveLength(2);
    expect(bodyHas(calls[1])).toEqual([false]);
  });

  it("stops sending the id to that server for the rest of the page, without another failed request", async () => {
    const { fetchImpl, calls } = createMockFetch({ responses: [400, 200, 200] });
    const sdk = new Eventra({ apiKey: "k", disableTimer: true, autoFlushOnExit: false, fetchImpl });
    active.push(sdk);

    withId(sdk, "a");
    await sdk.flush();
    withId(sdk, "b");
    await sdk.flush();

    expect(calls).toHaveLength(3);
    expect(bodyHas(calls[2])).toEqual([false]);
  });

  it("does not turn the id off for a server that took it", async () => {
    const { fetchImpl, calls } = createMockFetch({ responses: [200, 200] });
    const sdk = new Eventra({ apiKey: "k", disableTimer: true, autoFlushOnExit: false, fetchImpl });
    active.push(sdk);

    withId(sdk, "a");
    await sdk.flush();
    withId(sdk, "b");
    await sdk.flush();

    expect(bodyHas(calls[0])).toEqual([true]);
    expect(bodyHas(calls[1])).toEqual([true]);
  });

  it("still drops a batch that is refused for another reason, after one try without the id", async () => {
    const { fetchImpl, calls } = createMockFetch({ responses: [400, 400] });
    const failed = vi.fn();
    const sdk = new Eventra({ apiKey: "k", disableTimer: true, autoFlushOnExit: false, fetchImpl, diagnostics: false, onDeliveryFailed: failed });
    active.push(sdk);

    withId(sdk, "a");
    await sdk.flush();

    expect(calls).toHaveLength(2);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed.mock.calls[0][0].status).toBe(400);
    // a server that refuses everything is not remembered as one that refuses the id
    withId(sdk, "b");
    const again = createMockFetch({ responses: [200] });
    (sdk as unknown as { fetch: typeof fetch }).fetch = again.fetchImpl;
    await sdk.flush();
    expect(bodyHas(again.calls[0])).toEqual([true]);
  });

  it("treats a batch with the id on only some events as one that carries it", async () => {
    const { fetchImpl, calls } = createMockFetch({ responses: [400, 200] });
    const sdk = new Eventra({ apiKey: "k", disableTimer: true, autoFlushOnExit: false, fetchImpl });
    active.push(sdk);

    sdk.track("without");
    withId(sdk, "with");
    await sdk.flush();

    expect(calls).toHaveLength(2);
    expect(bodyHas(calls[0])).toEqual([false, true]);
    expect(bodyHas(calls[1])).toEqual([false, false]);
  });

  it.each([401, 403, 404, 413])("does not retry a %i, which has nothing to do with the id", async (status) => {
    const { fetchImpl, calls } = createMockFetch({ responses: [status, 200] });
    const failed = vi.fn();
    const sdk = new Eventra({ apiKey: "k", disableTimer: true, autoFlushOnExit: false, fetchImpl, diagnostics: false, onDeliveryFailed: failed });
    active.push(sdk);

    withId(sdk, "a");
    await sdk.flush();

    expect(calls).toHaveLength(1);
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it("makes no extra request for a batch that has no id", async () => {
    const { fetchImpl, calls } = createMockFetch({ responses: [400] });
    const failed = vi.fn();
    const sdk = new Eventra({ apiKey: "k", disableTimer: true, autoFlushOnExit: false, fetchImpl, diagnostics: false, onDeliveryFailed: failed });
    active.push(sdk);

    sdk.track("plain");
    await sdk.flush();

    expect(calls).toHaveLength(1);
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it("falls back to the diagnostics field next, when the server refused that too", async () => {
    const { fetchImpl, calls } = createMockFetch({ responses: [400, 400, 200] });
    const sdk = new Eventra({ apiKey: "k", disableTimer: true, autoFlushOnExit: false, fetchImpl });
    active.push(sdk);
    // a report waiting to be sent
    (sdk as unknown as { diagnostics: { record: (r: string, n: number) => void } }).diagnostics.record("queue_full", 1);

    withId(sdk, "a");
    await sdk.flush();

    expect(calls).toHaveLength(3);
    expect(bodyHas(calls[0])).toEqual([true]);
    expect(bodyHas(calls[1])).toEqual([false]);
    expect("diagnostics" in calls[1].body).toBe(true);
    expect("diagnostics" in calls[2].body).toBe(false);
  });
});
