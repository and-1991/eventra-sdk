import { afterEach, describe, expect, it, vi } from "vitest";
import { Eventra, anonymousIdFromRequest } from "../src";
import { joinProcessExit, type ExitMember, type Proc } from "../src/process-exit";
import { createMockFetch } from "./helpers/mockFetch";

let active: Eventra[] = [];
afterEach(() => {
  for (const sdk of active) sdk.destroy();
  active = [];
  vi.restoreAllMocks();
});

const make = (extra: Record<string, unknown> = {}) => {
  const { fetchImpl, calls } = createMockFetch({ responses: [200, 200, 200, 200] });
  const sdk = new Eventra({ apiKey: "k", disableTimer: true, fetchImpl, ...extra } as never);
  active.push(sdk);
  return { sdk, calls };
};

const counts = () => ["SIGINT", "SIGTERM", "beforeExit"].map((e) => process.listenerCount(e));

// a process object that records its listeners, like the one tests of odd runtimes use
function fakeProc() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const add = (event: string, fn: (...args: unknown[]) => void) =>
    listeners.set(event, [...(listeners.get(event) ?? []), fn]);
  const proc: Proc & { listeners: typeof listeners; emit: (event: string) => void } = {
    listeners,
    pid: 4242,
    on: add,
    once: add,
    prependOnceListener: (event, fn) => listeners.set(event, [fn, ...(listeners.get(event) ?? [])]),
    off: (event, fn) => listeners.set(event, (listeners.get(event) ?? []).filter((l) => l !== fn)),
    listenerCount: (event) => (listeners.get(event) ?? []).length,
    kill: vi.fn(),
    emit: (event) => [...(listeners.get(event) ?? [])].forEach((fn) => fn()),
  };
  return proc;
}

const member = (over: Partial<ExitMember> = {}): ExitMember => ({
  shutdown: vi.fn(async () => undefined),
  exitOnSignal: true,
  beforeExit: vi.fn(),
  ...over,
});

describe("process listeners are shared by every instance", () => {
  it("adds one SIGINT, SIGTERM and beforeExit listener however many instances are alive", () => {
    const warning = vi.fn();
    process.on("warning", warning);
    const base = counts();

    for (let i = 0; i < 15; i++) make();
    expect(counts()).toEqual(base.map((n) => n + 1));

    for (const sdk of active) sdk.destroy();
    active = [];
    expect(counts()).toEqual(base);

    process.off("warning", warning);
    expect(warning.mock.calls.some((c) => String((c[0] as Error)?.name).includes("MaxListeners"))).toBe(false);
  });

  it("keeps the listeners while one instance is left", () => {
    const base = counts();
    const a = make();
    make();
    a.sdk.destroy();
    expect(counts()).toEqual(base.map((n) => n + 1));
  });

  it("flushes every instance before it re-raises the signal", async () => {
    const proc = fakeProc();
    let release!: () => void;
    const slow = member({ shutdown: vi.fn(() => new Promise<void>((r) => (release = r))) });
    const fast = member();
    joinProcessExit(proc, slow);
    joinProcessExit(proc, fast);
    expect(proc.listenerCount!("SIGTERM")).toBe(1);

    proc.emit("SIGTERM");
    expect(fast.shutdown).toHaveBeenCalled();
    expect(slow.shutdown).toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 10));
    expect(proc.kill).not.toHaveBeenCalled();

    release();
    await vi.waitFor(() => expect(proc.kill).toHaveBeenCalledWith(4242, "SIGTERM"));
  });

  it("re-raises nothing when one instance leaves the shutdown to the app", async () => {
    const proc = fakeProc();
    const a = member();
    joinProcessExit(proc, a);
    joinProcessExit(proc, member({ exitOnSignal: false }));

    proc.emit("SIGINT");
    await vi.waitFor(() => expect(a.shutdown).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 10));
    expect(proc.kill).not.toHaveBeenCalled();
  });

  it("listens to a signal again for an instance that comes after one was handled", () => {
    const proc = fakeProc();
    const leave = joinProcessExit(proc, member());
    proc.emit("SIGINT");
    expect(proc.listenerCount!("SIGINT")).toBe(0);
    leave();

    joinProcessExit(proc, member());
    expect(proc.listenerCount!("SIGINT")).toBe(1);
  });

  it("a stale signal listener called again does not forget the current one", () => {
    const proc = fakeProc();
    const leave = joinProcessExit(proc, member());
    const stale = proc.listeners.get("SIGINT")![0];
    proc.emit("SIGINT");
    leave();
    joinProcessExit(proc, member());
    const current = proc.listeners.get("SIGINT")![0];

    stale();
    // the current listener is still known: the last member leaving removes it
    expect(proc.listeners.get("SIGINT")).toEqual([current]);
  });

  it("calls on beforeExit only the instances that asked to be called again", () => {
    const proc = fakeProc();
    const keeps = member({ beforeExit: vi.fn((again: () => void) => again()) });
    const stops = member();
    joinProcessExit(proc, keeps);
    joinProcessExit(proc, stops);

    proc.emit("beforeExit");
    expect(keeps.beforeExit).toHaveBeenCalledTimes(1);
    expect(stops.beforeExit).toHaveBeenCalledTimes(1);
    expect(proc.listenerCount!("beforeExit")).toBe(1);

    proc.emit("beforeExit");
    expect(keeps.beforeExit).toHaveBeenCalledTimes(2);
    expect(stops.beforeExit).toHaveBeenCalledTimes(1);
  });

  it("stops listening to beforeExit when the instances that wait for it leave", () => {
    const proc = fakeProc();
    let again!: () => void;
    const waits = member({ beforeExit: vi.fn((a: () => void) => (again = a)) });
    const leaveWaits = joinProcessExit(proc, waits);
    joinProcessExit(proc, member());

    proc.emit("beforeExit");
    expect(proc.listenerCount!("beforeExit")).toBe(0);

    // asks again after it left: nothing to listen for
    leaveWaits();
    again();
    expect(proc.listenerCount!("beforeExit")).toBe(0);
  });

  it("drops the beforeExit listener when the last waiting instance leaves while others stay", () => {
    const proc = fakeProc();
    const stays = member();
    joinProcessExit(proc, stays);
    proc.emit("beforeExit"); // `stays` did not ask again
    const leave = joinProcessExit(proc, member());
    expect(proc.listenerCount!("beforeExit")).toBe(1);

    leave();
    expect(proc.listenerCount!("beforeExit")).toBe(0);
    expect(proc.listenerCount!("SIGTERM")).toBe(1);
  });

  it("leaves nothing behind when the runtime refuses a listener", () => {
    const proc = fakeProc();
    proc.once = () => {
      throw new Error("no beforeExit here");
    };
    expect(() => joinProcessExit(proc, member())).toThrow("no beforeExit here");
    expect(proc.listenerCount!("SIGINT")).toBe(0);
    expect(proc.listenerCount!("SIGTERM")).toBe(0);
  });
});

describe("the warning about several instances", () => {
  it("is printed once while several are alive, and again for a new crowd later", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const said = () => warn.mock.calls.filter((c) => String(c[0]).includes("multiple SDK instances")).length;

    make();
    make();
    make();
    make();
    expect(said()).toBe(1);

    for (const sdk of active) sdk.destroy();
    active = [];
    make();
    expect(said()).toBe(1);
    make();
    expect(said()).toBe(2);
  });
});

describe("a Promise instead of a cookie store (Next.js 15 cookies() without await)", () => {
  it("reads no id and says to await cookies(), once", async () => {
    vi.resetModules();
    const { anonymousIdFromRequest: fresh } = await import("../src/anonymous");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const store = { get: () => ({ name: "eventra_aid", value: "a".repeat(32) }) };

    expect(fresh(Promise.resolve(store))).toBeUndefined();
    expect(fresh({ cookies: Promise.resolve(store) })).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("await cookies()");
  });

  it("still reads the awaited store", () => {
    const id = "0123456789abcdef0123456789abcdef";
    expect(anonymousIdFromRequest({ get: () => ({ name: "eventra_aid", value: id }) })).toBe(
      anonymousIdFromRequest(`eventra_aid=${id}`),
    );
  });

  it("does not warn where there is no console", async () => {
    vi.resetModules();
    const { anonymousIdFromRequest: fresh } = await import("../src/anonymous");
    vi.stubGlobal("console", undefined);
    try {
      expect(fresh(Promise.resolve({}))).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("goes the same way through withRequest()", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { sdk } = make({ autoFlushOnExit: false });
    expect(() => sdk.withRequest(Promise.resolve({}), "u1").track("x")).not.toThrow();
  });
});
