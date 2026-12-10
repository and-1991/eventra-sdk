import { afterEach, describe, expect, it, vi } from "vitest";
import { Eventra } from "../src";
import { createMockFetch } from "./helpers/mockFetch";

let active: Eventra[] = [];
afterEach(() => {
  for (const sdk of active) sdk.destroy();
  active = [];
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("enabled: false", () => {
  it("needs no apiKey, sends nothing, starts no timer and warns about nothing", async () => {
    const { fetchImpl, calls } = createMockFetch({ responses: [200] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const interval = vi.spyOn(globalThis, "setInterval");
    const sdk = new Eventra({ apiKey: "", enabled: false, fetchImpl });
    sdk.identify("u1");
    sdk.track("a.b");
    sdk.withUser("u2").track("c.d");
    sdk.reset();
    await sdk.flush();
    await sdk.shutdown();
    sdk.destroy();
    expect(calls).toHaveLength(0);
    expect(interval).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(sdk.getUserId()).toBeUndefined();
    expect(JSON.stringify(sdk)).not.toContain("apiKey");
  });

  it("does not count as an instance for the multiple-instances warning", () => {
    const { fetchImpl } = createMockFetch({ responses: [200] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    active.push(new Eventra({ apiKey: "", enabled: false }), new Eventra({ apiKey: "", enabled: false }));
    active.push(new Eventra({ apiKey: "k", disableTimer: true, autoFlushOnExit: false, fetchImpl }));
    expect(warn.mock.calls.flat().join("\n")).not.toContain("multiple SDK instances");
  });

  it("warns about a value that is not a boolean and stays on", async () => {
    const { fetchImpl, calls } = createMockFetch({ responses: [200] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const sdk = new Eventra({ apiKey: "k", enabled: "no" as unknown as boolean, disableTimer: true, autoFlushOnExit: false, fetchImpl });
    active.push(sdk);
    sdk.track("a.b");
    await sdk.flush();
    expect(calls).toHaveLength(1);
    expect(warn.mock.calls.flat().join("\n")).toContain("enabled");
  });

  it("still requires an apiKey when it is on", () => {
    expect(() => new Eventra({ apiKey: "", enabled: true })).toThrow(/apiKey required/);
  });
});

describe("timer on an edge runtime", () => {
  const withGlobal = (name: string, value: unknown, run: () => void) => {
    const g = globalThis as Record<string, unknown>;
    const had = Object.getOwnPropertyDescriptor(g, name);
    Object.defineProperty(g, name, { value, configurable: true, writable: true });
    try {
      run();
    } finally {
      if (had) Object.defineProperty(g, name, had);
      else delete g[name];
    }
  };

  it("starts with the first event, not when the tracker is made at module level (Vercel Edge)", () => {
    withGlobal("EdgeRuntime", "edge-runtime", () => {
      const { fetchImpl } = createMockFetch({ responses: [200] });
      const interval = vi.spyOn(globalThis, "setInterval");
      const sdk = new Eventra({ apiKey: "k", autoFlushOnExit: false, fetchImpl });
      active.push(sdk);
      expect(interval).not.toHaveBeenCalled();
      sdk.track("a.b");
      sdk.track("c.d");
      expect(interval).toHaveBeenCalledTimes(1);
    });
  });

  it("detects Cloudflare Workers by its user agent", () => {
    withGlobal("navigator", { userAgent: "Cloudflare-Workers" }, () => {
      const { fetchImpl } = createMockFetch({ responses: [200] });
      const sdk = new Eventra({ apiKey: "k", autoFlushOnExit: false, disableTimer: true, fetchImpl });
      active.push(sdk);
      expect((sdk as unknown as { runtime: string }).runtime).toBe("edge");
    });
  });

  it("starts no timer at all with disableTimer", () => {
    withGlobal("EdgeRuntime", "edge-runtime", () => {
      const { fetchImpl } = createMockFetch({ responses: [200] });
      const interval = vi.spyOn(globalThis, "setInterval");
      const sdk = new Eventra({ apiKey: "k", autoFlushOnExit: false, disableTimer: true, fetchImpl });
      active.push(sdk);
      sdk.track("a.b");
      expect(interval).not.toHaveBeenCalled();
    });
  });
});
