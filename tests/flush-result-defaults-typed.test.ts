import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { Eventra, type EventraScope, type FlushResult } from "../src";
import { createMockFetch } from "./helpers/mockFetch";

let active: Eventra<string>[] = [];
afterEach(() => {
  for (const sdk of active) sdk.destroy();
  active = [];
  vi.restoreAllMocks();
});

const make = <E extends string = string>(responses: Array<number | "network">, extra: Record<string, unknown> = {}) => {
  const mock = createMockFetch({ responses });
  const sdk = new Eventra<E>({ apiKey: "k", disableTimer: true, autoFlushOnExit: false, maxRetries: 0, retryBaseDelayMs: 0, fetchImpl: mock.fetchImpl, ...extra });
  active.push(sdk as Eventra<string>);
  return { sdk, ...mock };
};

describe("flush() result", () => {
  it("says how many events were delivered and how many are still queued", async () => {
    const { sdk } = make([200]);
    sdk.track("a.one");
    sdk.track("a.two");
    expect(await sdk.flush()).toEqual({ delivered: 2, pending: 0 });
    expect(await sdk.flush()).toEqual({ delivered: 0, pending: 0 });
  });

  it("reports what stays queued when the API cannot be reached, and never rejects", async () => {
    const { sdk } = make(["network"]);
    sdk.track("a.one");
    await expect(sdk.flush()).resolves.toEqual({ delivered: 0, pending: 1 });
  });

  it("does not count a batch the API refused as delivered", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sdk } = make([401]);
    sdk.track("a.one");
    expect(await sdk.flush()).toEqual({ delivered: 0, pending: 0 });
  });

  it("is zero on a disabled tracker", async () => {
    const sdk = new Eventra({ apiKey: "", enabled: false });
    sdk.track("a.one");
    expect(await sdk.flush()).toEqual({ delivered: 0, pending: 0 });
    expectTypeOf(sdk.flush()).resolves.toEqualTypeOf<FlushResult>();
  });
});

describe("default properties", () => {
  it("adds them to every event, the event's own properties winning", async () => {
    const { sdk, calls } = make([200], { defaultProperties: { appVersion: "1.4.0", environment: "staging" } });
    sdk.track("a.one");
    sdk.track("a.two", { properties: { environment: "prod", plan: "pro" } });
    sdk.withUser("u1").track("a.three");
    await sdk.flush();
    expect(calls[0]!.body.events.map((e) => e.properties)).toEqual([
      { appVersion: "1.4.0", environment: "staging" },
      { appVersion: "1.4.0", environment: "prod", plan: "pro" },
      { appVersion: "1.4.0", environment: "staging" },
    ]);
  });

  it("replaces them with setDefaultProperties(), and {} clears them", async () => {
    const { sdk, calls } = make([200]);
    sdk.setDefaultProperties({ release: "a" });
    sdk.track("a.one");
    sdk.setDefaultProperties({ release: "b" });
    sdk.track("a.two");
    sdk.setDefaultProperties({});
    sdk.track("a.three");
    await sdk.flush();
    expect(calls[0]!.body.events.map((e) => e.properties)).toEqual([{ release: "a" }, { release: "b" }, {}]);
  });

  it("keeps a copy, so changing the object later changes nothing", async () => {
    const { sdk, calls } = make([200]);
    const props: Record<string, unknown> = { release: "a" };
    sdk.setDefaultProperties(props);
    props.release = "changed";
    sdk.track("a.one");
    await sdk.flush();
    expect(calls[0]!.body.events[0]!.properties).toEqual({ release: "a" });
  });

  it("ignores invalid ones with a warning and keeps the previous ones", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { sdk, calls } = make([200], { defaultProperties: ["not", "an", "object"] });
    sdk.setDefaultProperties({ release: "a" });
    sdk.setDefaultProperties("nope" as unknown as Record<string, unknown>);
    sdk.track("a.one");
    await sdk.flush();
    expect(calls[0]!.body.events[0]!.properties).toEqual({ release: "a" });
    const text = warn.mock.calls.flat().join("\n");
    expect(text).toContain("defaultProperties ignored");
    expect(text).toContain("setDefaultProperties() ignored");
  });

  it("drops an event whose own properties are invalid, as without defaults", async () => {
    const dropped = vi.fn();
    const { sdk, calls } = make([200], { defaultProperties: { release: "a" }, onEventsDropped: dropped });
    sdk.track("a.one", { properties: [1, 2] as unknown as Record<string, unknown> });
    sdk.track("a.two");
    await sdk.flush();
    expect(dropped).toHaveBeenCalledWith(1);
    expect(calls[0]!.body.events.map((e) => e.name)).toEqual(["a.two"]);
  });

  it("does nothing on a disabled tracker", () => {
    const sdk = new Eventra({ apiKey: "", enabled: false });
    expect(() => sdk.setDefaultProperties({ a: 1 })).not.toThrow();
  });
});

describe("typed event names", () => {
  it("accepts only the names of the union, in track() and in a scope", () => {
    type AppEvent = "checkout.completed" | "signup.started";
    const { sdk } = make<AppEvent>([200]);
    sdk.track("checkout.completed");
    // @ts-expect-error a name outside the union
    sdk.track("checkout.complete");
    const scope = sdk.withUser("u1");
    expectTypeOf(scope).toEqualTypeOf<EventraScope<AppEvent>>();
    // @ts-expect-error a name outside the union
    scope.track("other");
    expectTypeOf(sdk.track).parameter(0).toEqualTypeOf<AppEvent>();
  });

  it("takes any string by default", () => {
    const { sdk } = make([200]);
    expectTypeOf(sdk.track).parameter(0).toEqualTypeOf<string>();
  });
});
