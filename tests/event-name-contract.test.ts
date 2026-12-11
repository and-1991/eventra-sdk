import { afterEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { Eventra } from "../src";
import { createMockFetch } from "./helpers/mockFetch";

// the same table is in the CLI's tests: what track() sends is what the CLI lists in the catalog
const { cases } = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "event-names.json"), "utf8")) as {
  cases: [string, string | null][];
};

let active: Eventra[] = [];
afterEach(() => {
  for (const sdk of active) sdk.destroy();
  active = [];
});

describe("event name contract shared with the CLI", () => {
  it.each(cases)("track(%j) sends %j", async (input, expected) => {
    const { fetchImpl, calls } = createMockFetch({ responses: [200] });
    const sdk = new Eventra({ apiKey: "test-key", disableTimer: true, autoFlushOnExit: false, fetchImpl });
    active.push(sdk);
    sdk.track(input);
    await sdk.flush();
    const names = calls.flatMap((c) => c.body.events.map((e) => e.name));
    expect(names).toEqual(expected === null ? [] : [expected]);
  });
});
