import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ANONYMOUS_COOKIE_NAME,
  anonymousIdFromRequest,
  createAnonymousId,
  readAnonymousCookie,
  validAnonymousId,
  writeAnonymousCookie,
} from "../src/anonymous";

const ID = "anon_6f1c2b9e-4d3a-4f6e-9a1b-0c2d3e4f5a6b";
const NAME = ANONYMOUS_COOKIE_NAME;

afterEach(() => vi.unstubAllGlobals());

describe("validAnonymousId", () => {
  it("keeps 8 to 64 characters of the allowed set, trimmed", () => {
    expect(validAnonymousId("abcdefgh")).toBe("abcdefgh");
    expect(validAnonymousId("a".repeat(64))).toBe("a".repeat(64));
    expect(validAnonymousId(`  ${ID}\t`)).toBe(ID);
  });

  it("drops the rest: too short, too long, anything outside the set, or text after a valid start", () => {
    expect(validAnonymousId("abcdefg")).toBeUndefined();
    expect(validAnonymousId("a".repeat(65))).toBeUndefined();
    expect(validAnonymousId(`${ID}!`)).toBeUndefined();
    expect(validAnonymousId(`${ID} x`)).toBeUndefined();
    expect(validAnonymousId("anon:12345678")).toBeUndefined();
    expect(validAnonymousId(12345678)).toBeUndefined();
    expect(validAnonymousId(undefined)).toBeUndefined();
  });

  it("makes ids that are valid ids", () => {
    const id = createAnonymousId(() => "11111111-2222-4333-8444-555555555555");
    expect(id).toBe("anon_11111111-2222-4333-8444-555555555555");
    expect(validAnonymousId(id)).toBe(id);
  });
});

describe("the cookie of a browser", () => {
  it("reads the id, trimmed of quotes and decoded", () => {
    vi.stubGlobal("document", { cookie: `x=1; ${NAME}=${encodeURIComponent(ID)}; y=2` });
    expect(readAnonymousCookie()).toBe(ID);
    vi.stubGlobal("document", { cookie: `${NAME}="${ID}"` });
    expect(readAnonymousCookie()).toBe(ID);
  });

  it("strips quotes only when both are there, and keeps a lone one (which is not an id)", () => {
    vi.stubGlobal("document", { cookie: `${NAME}="${ID}` });
    expect(readAnonymousCookie()).toBeUndefined();
    vi.stubGlobal("document", { cookie: `${NAME}=${ID}"` });
    expect(readAnonymousCookie()).toBeUndefined();
    vi.stubGlobal("document", { cookie: `${NAME}=""` });
    expect(readAnonymousCookie()).toBeUndefined();
    vi.stubGlobal("document", { cookie: `${NAME}="` });
    expect(readAnonymousCookie()).toBeUndefined();
  });

  it("skips a cookie with no name, and a part with no equals sign", () => {
    vi.stubGlobal("document", { cookie: `=${ID}; ${ID}; ${NAME}=${ID}` });
    expect(readAnonymousCookie()).toBe(ID);
    vi.stubGlobal("document", { cookie: `=${ID}; junk` });
    expect(readAnonymousCookie()).toBeUndefined();
  });

  it("gives undefined without a document, with an unreadable cookie, and with none set", () => {
    vi.stubGlobal("document", undefined);
    expect(readAnonymousCookie()).toBeUndefined();
    vi.stubGlobal("document", {
      get cookie(): string {
        throw new Error("blocked");
      },
    });
    expect(readAnonymousCookie()).toBeUndefined();
    vi.stubGlobal("document", { cookie: "" });
    expect(readAnonymousCookie()).toBeUndefined();
  });

  it("writes a first-party cookie for a year, and marks it Secure on https only", () => {
    const writes: string[] = [];
    vi.stubGlobal("document", {
      set cookie(line: string) {
        writes.push(line);
      },
    });

    vi.stubGlobal("location", { protocol: "https:" });
    writeAnonymousCookie(ID);
    vi.stubGlobal("location", { protocol: "http:" });
    writeAnonymousCookie(ID);
    vi.stubGlobal("location", undefined);
    writeAnonymousCookie(ID);

    const base = `${NAME}=${encodeURIComponent(ID)}; Max-Age=31536000; Path=/; SameSite=Lax`;
    expect(writes).toEqual([`${base}; Secure`, base, base]);
  });

  it("never throws when it cannot write", () => {
    vi.stubGlobal("document", undefined);
    expect(() => writeAnonymousCookie(ID)).not.toThrow();
    vi.stubGlobal("document", {
      set cookie(_line: string) {
        throw new Error("blocked");
      },
    });
    expect(() => writeAnonymousCookie(ID)).not.toThrow();
  });
});

describe("anonymousIdFromRequest, the rest of the shapes", () => {
  const header = `a=1; ${NAME}=${ID}`;

  it("reads Fetch Headers given on their own", () => {
    expect(anonymousIdFromRequest(new Headers({ cookie: header }))).toBe(ID);
  });

  it("joins a cookie header that arrives as a list, and drops a list of non-text", () => {
    expect(anonymousIdFromRequest({ headers: { cookie: ["a=1", `${NAME}=${ID}`] } })).toBe(ID);
    expect(anonymousIdFromRequest({ headers: { cookie: [5] } })).toBeUndefined();
    expect(anonymousIdFromRequest({ headers: { cookie: 5 } })).toBeUndefined();
  });

  it("drops headers that are not an object, and headers whose get() gives no text", () => {
    expect(anonymousIdFromRequest({ headers: null })).toBeUndefined();
    expect(anonymousIdFromRequest({ headers: header })).toBeUndefined();
    expect(anonymousIdFromRequest({ headers: { get: () => 5 } })).toBeUndefined();
    expect(anonymousIdFromRequest({ headers: { get: () => undefined } })).toBeUndefined();
  });

  it("drops a request that is not an object", () => {
    expect(anonymousIdFromRequest(true)).toBeUndefined();
    expect(anonymousIdFromRequest(42)).toBeUndefined();
    expect(anonymousIdFromRequest(null)).toBeUndefined();
  });

  it("takes the id of a parsed cookie jar, as text, as { value }, or from a get()", () => {
    expect(anonymousIdFromRequest({ cookies: { [NAME]: ID } })).toBe(ID);
    expect(anonymousIdFromRequest({ cookies: { [NAME]: { value: ID } } })).toBe(ID);
    expect(anonymousIdFromRequest({ cookies: { get: () => ID } })).toBe(ID);
    expect(anonymousIdFromRequest({ cookies: { [NAME]: null } })).toBeUndefined();
    expect(anonymousIdFromRequest({ cookies: null })).toBeUndefined();
  });

  it("falls back to the header when the jar has no usable id", () => {
    expect(
      anonymousIdFromRequest({ cookies: { [NAME]: "bad" }, headers: { cookie: header } }),
    ).toBe(ID);
    expect(
      anonymousIdFromRequest({ cookies: { get: () => undefined }, headers: { cookie: header } }),
    ).toBe(ID);
  });

  it("prefers the jar to the header, and never reads a header that has another id", () => {
    const other = "anon_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    expect(
      anonymousIdFromRequest({ cookies: { [NAME]: ID }, headers: { cookie: `${NAME}=${other}` } }),
    ).toBe(ID);
  });

  it("reads the cookie header of a request that is a Headers itself (it has a get() and no headers)", () => {
    expect(anonymousIdFromRequest({ get: (n: string) => (n === "cookie" ? header : null) })).toBe(ID);
    expect(anonymousIdFromRequest({})).toBeUndefined();
  });

  it("reads a bare Next.js cookies() store: get(name) gives { name, value }", () => {
    const store = (value: string | undefined) => ({
      get: (n: string) => (n === NAME && value !== undefined ? { name: n, value } : undefined),
      getAll: () => [],
    });
    expect(anonymousIdFromRequest(store(ID))).toBe(ID);
    expect(anonymousIdFromRequest(store("bad"))).toBeUndefined();
    expect(anonymousIdFromRequest(store(undefined))).toBeUndefined();
  });

  it("does not read a Promise (an un-awaited Next.js 15 cookies())", () => {
    expect(anonymousIdFromRequest(Promise.resolve({ get: () => ({ value: ID }) }))).toBeUndefined();
  });
});
