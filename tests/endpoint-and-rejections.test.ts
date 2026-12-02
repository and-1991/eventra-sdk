import { afterEach, describe, expect, it, vi } from "vitest";
import { Eventra } from "../src";
import { createMockFetch } from "./helpers/mockFetch";

let active: Eventra[] = [];
afterEach(() => {
  for (const sdk of active) sdk.destroy();
  active = [];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function make(extra: Record<string, unknown>, responses: Array<number | "network" | "abort"> = [200]) {
  const { fetchImpl, calls } = createMockFetch({ responses });
  const sdk = new Eventra({ apiKey: "k", disableTimer: true, autoFlushOnExit: false, fetchImpl, ...extra } as never);
  active.push(sdk);
  return { sdk, calls };
}

describe("a relative endpoint (a first-party path behind a reverse proxy)", () => {
  it("is resolved against the page in a browser, so events go to the site's own host and not to Eventra's", async () => {
    vi.stubGlobal("location", { href: "https://shop.example.com/cart/checkout?x=1", protocol: "https:" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const { sdk, calls } = make({ endpoint: "/eventra/ingest" });
    sdk.track("a");
    await sdk.flush();

    expect(calls[0].url).toBe("https://shop.example.com/eventra/ingest");
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("is invalid"))).toEqual([]);
  });

  it("is resolved against the current page for a path with no leading slash too", async () => {
    vi.stubGlobal("location", { href: "https://shop.example.com/app/", protocol: "https:" });

    const { sdk, calls } = make({ endpoint: "ingest" });
    sdk.track("a");
    await sdk.flush();

    expect(calls[0].url).toBe("https://shop.example.com/app/ingest");
  });

  it("is still refused where there is no page to resolve it against, with the same warning as before", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const reference = make({});
    reference.sdk.track("a");
    await reference.sdk.flush();

    const { sdk, calls } = make({ endpoint: "/eventra/ingest" });
    sdk.track("a");
    await sdk.flush();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('option "endpoint" is invalid (/eventra/ingest)'));
    expect(calls[0].url).toBe(reference.calls[0].url);
  });

  it("is not resolved when the page is not http(s) or the value is nonsense", async () => {
    vi.stubGlobal("location", { href: "file:///tmp/page.html", protocol: "file:" });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const reference = make({});
    reference.sdk.track("a");
    await reference.sdk.flush();

    const { sdk, calls } = make({ endpoint: "/eventra/ingest" });
    sdk.track("a");
    await sdk.flush();

    expect(calls[0].url).toBe(reference.calls[0].url);
  });

  it("is refused, not thrown, when the page address itself cannot be read", async () => {
    vi.stubGlobal("location", { href: "not a base url", protocol: "https:" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(() => make({ endpoint: "/eventra/ingest" })).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('option "endpoint" is invalid'));
  });

  it("leaves an absolute endpoint exactly as given", async () => {
    vi.stubGlobal("location", { href: "https://shop.example.com/", protocol: "https:" });

    const { sdk, calls } = make({ endpoint: "https://events.shop.example.com/v1/ingest/batch" });
    sdk.track("a");
    await sdk.flush();

    expect(calls[0].url).toBe("https://events.shop.example.com/v1/ingest/batch");
  });
});

describe("a batch the API refuses is no longer dropped in silence", () => {
  it.each([
    [401, "check that the API key is correct, not revoked, and allowed to send events"],
    [403, "check that the API key is correct, not revoked, and allowed to send events"],
    [404, "check the endpoint option"],
    [413, "the events were not accepted"],
  ])("warns once about a %i and says what to check", async (status, hint) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { sdk } = make({}, [status]);

    sdk.track("a");
    await sdk.flush();

    const messages = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("refused events"));
    expect(messages).toEqual([`Eventra: the API refused events with status ${status} and they were dropped - ${hint}`]);
  });

  it("warns only the first time, however many batches are refused", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { sdk } = make({}, [401, 401, 401]);

    for (let i = 0; i < 3; i++) {
      sdk.track(`e${i}`);
      await sdk.flush();
    }

    expect(warn.mock.calls.filter((c) => String(c[0]).includes("refused events"))).toHaveLength(1);
  });

  it("does not warn for a batch that is accepted, or retried after a server error", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { sdk } = make({ maxRetries: 1, retryDelay: 1 }, [500, 200]);

    sdk.track("a");
    await sdk.flush();

    expect(warn.mock.calls.filter((c) => String(c[0]).includes("refused events"))).toEqual([]);
  });

  it("still drops the batch and still tells onDeliveryFailed, as before", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const onDeliveryFailed = vi.fn();
    const { sdk, calls } = make({ onDeliveryFailed }, [401]);

    sdk.track("a");
    await sdk.flush();
    await sdk.flush();

    expect(onDeliveryFailed).toHaveBeenCalledWith(expect.objectContaining({ status: 401 }));
    expect(calls).toHaveLength(1);
  });
});
