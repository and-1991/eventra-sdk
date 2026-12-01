import { test, expect, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Real-browser checks for the anonymous id: it is made once per browser, kept
// in real localStorage and in a real first-party cookie, survives a reload,
// is shared by tabs, is replaced by reset(), reaches a server in the Cookie
// header (where anonymousIdFromRequest reads it), and is not kept anywhere
// with persistQueue: false. jsdom has no cookie jar to speak of and no real
// storage events.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, "../dist");

const HARNESS_HTML = `<!doctype html>
<html><body><script type="module">
  window.__eventraReady = import("/index.mjs");
</script></body></html>`;

type Seen = { cookies: string[] };

async function startServer(seen: Seen): Promise<{ server: Server; url: string }> {
  const server = createServer(async (req, res) => {
    if (req.url === "/" || req.url === "/index.html") {
      // what a real server of the site would receive
      seen.cookies.push(req.headers.cookie ?? "");
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(HARNESS_HTML);
      return;
    }
    if (req.url === "/index.mjs") {
      const body = await readFile(path.join(distDir, "index.mjs"), "utf8");
      res.writeHead(200, { "Content-Type": "text/javascript" });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}` };
}

type Sent = { name: string; userId?: string; anonymousId?: string }[];

async function routeApi(page: Page, sent: Sent) {
  await page.route("https://api.eventra.dev/**", async (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}") as { events?: Sent };
    sent.push(...(body.events ?? []));
    await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });
}

const OPTIONS = { apiKey: "test-key", disableTimer: true, autoFlushOnExit: false, maxRetries: 1, retryBaseDelayMs: 1 };

async function start(page: Page, options: Record<string, unknown> = {}) {
  await page.evaluate(
    async ([opts, extra]) => {
      const mod = await (window as any).__eventraReady;
      (window as any).__sdk = new mod.Eventra({ ...(opts as object), ...(extra as object) });
    },
    [OPTIONS, options] as const,
  );
}

const cookieId = (page: Page) =>
  page.evaluate(() => /(?:^|; )eventra_aid=([^;]*)/.exec(document.cookie)?.[1] ?? null);

const storedId = (page: Page) =>
  page.evaluate(() => {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)!;
      if (key.startsWith("__eventra_a__")) return JSON.parse(localStorage.getItem(key)!) as string;
    }
    return null;
  });

test.describe("anonymous id in a real browser", () => {
  test("is made once, sent with events, kept in storage and cookie, and survives a reload", async ({ page }) => {
    const seen: Seen = { cookies: [] };
    const { server, url } = await startServer(seen);
    try {
      const sent: Sent = [];
      await routeApi(page, sent);
      await page.goto(url);
      await start(page);

      const id = await page.evaluate(async () => {
        const sdk = (window as any).__sdk;
        sdk.track("e2e.a");
        sdk.identify("user-1");
        sdk.track("e2e.b");
        await sdk.flush();
        return sdk.getAnonymousId() as string;
      });

      expect(id).toMatch(/^anon_[0-9a-f-]{36}$/);
      expect(sent.map((e) => [e.name, e.userId, e.anonymousId])).toEqual([
        ["e2e.a", undefined, id],
        ["e2e.b", "user-1", id],
      ]);
      expect(await storedId(page)).toBe(id);
      expect(decodeURIComponent((await cookieId(page)) ?? "")).toBe(id);

      // a reload is the same browser
      await page.reload();
      await start(page);
      expect(await page.evaluate(() => (window as any).__sdk.getAnonymousId())).toBe(id);

      // and the server of the site now receives the cookie with the page request
      const { anonymousIdFromRequest } = (await import(pathToFileURL(path.join(distDir, "index.mjs")).href)) as {
        anonymousIdFromRequest: (r: unknown) => string | undefined;
      };
      expect(anonymousIdFromRequest(seen.cookies[seen.cookies.length - 1])).toBe(id);
      expect(anonymousIdFromRequest({ headers: { cookie: seen.cookies[seen.cookies.length - 1] } })).toBe(id);
    } finally {
      server.close();
    }
  });

  test("is shared by two tabs, and reset() in one gives both a new one, in storage and in the cookie", async ({ context }) => {
    const seen: Seen = { cookies: [] };
    const { server, url } = await startServer(seen);
    try {
      const sent: Sent = [];
      const a = await context.newPage();
      await routeApi(a, sent);
      await a.goto(url);
      await start(a);
      const id = await a.evaluate(() => (window as any).__sdk.getAnonymousId() as string);

      const b = await context.newPage();
      await routeApi(b, sent);
      await b.goto(url);
      await start(b);
      expect(await b.evaluate(() => (window as any).__sdk.getAnonymousId())).toBe(id);

      await a.evaluate(() => {
        (window as any).__sdk.identify("user-1");
        (window as any).__sdk.reset();
      });
      const next = await a.evaluate(() => (window as any).__sdk.getAnonymousId() as string);

      expect(next).not.toBe(id);
      expect(await storedId(a)).toBe(next);
      expect(decodeURIComponent((await cookieId(a)) ?? "")).toBe(next);
      // the other tab learns it from the storage event
      await expect.poll(() => b.evaluate(() => (window as any).__sdk.getAnonymousId()), { timeout: 3000 }).toBe(next);
    } finally {
      server.close();
    }
  });

  test("is kept nowhere with persistQueue: false, and not in a cookie with anonymousIdCookie: false", async ({ page }) => {
    const seen: Seen = { cookies: [] };
    const { server, url } = await startServer(seen);
    try {
      const sent: Sent = [];
      await routeApi(page, sent);
      await page.goto(url);

      await start(page, { persistQueue: false });
      const memoryId = await page.evaluate(async () => {
        const sdk = (window as any).__sdk;
        sdk.track("e2e.memory");
        await sdk.flush();
        return sdk.getAnonymousId() as string;
      });
      expect(memoryId).toMatch(/^anon_/);
      expect(sent[0].anonymousId).toBe(memoryId);
      expect(await storedId(page)).toBeNull();
      expect(await cookieId(page)).toBeNull();

      await page.reload();
      await start(page, { anonymousIdCookie: false });
      const storageOnly = await page.evaluate(() => (window as any).__sdk.getAnonymousId() as string);
      expect(storageOnly).not.toBe(memoryId);
      expect(await storedId(page)).toBe(storageOnly);
      expect(await cookieId(page)).toBeNull();

      await page.reload();
      await start(page, { anonymousId: false });
      await page.evaluate(async () => {
        (window as any).__sdk.track("e2e.none");
        await (window as any).__sdk.flush();
      });
      expect(sent[sent.length - 1].anonymousId).toBeUndefined();
    } finally {
      server.close();
    }
  });
});
