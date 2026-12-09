import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { queryOsmFeatures } from "../src/lib/osmQuery.ts";

// Every case runs against a fake fetch: these tests never reach a real
// Overpass server.
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const PT: [number, number] = [-121.9334, 37.3226];
const OK = {
  elements: [
    { type: "area", id: 1, tags: { name: "Santa Clara County", boundary: "administrative", admin_level: "6" } },
    { type: "way", id: 2, center: { lat: 37.3226, lon: -121.9334 }, tags: { highway: "path", name: "Trail" } },
  ],
};

type Responder = () => Response;
const body = (b: unknown, status = 200) => new Response(typeof b === "string" ? b : JSON.stringify(b), { status });

/** Installs a fake fetch that answers each request with the next responder,
 * and returns the list of hosts asked, in order. */
function fakeFetch(...responders: Responder[]): string[] {
  const hosts: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    hosts.push(new URL(String(input)).host);
    const next = responders.shift();
    if (!next) throw new Error("unexpected extra request");
    return next();
  }) as typeof fetch;
  return hosts;
}

describe("queryOsmFeatures", () => {
  test("uses the main server when it answers", async () => {
    const hosts = fakeFetch(() => body(OK));
    const result = await queryOsmFeatures(PT);
    assert.deepEqual(hosts, ["overpass-api.de"]);
    assert.equal(result.areas[0].tags?.name, "Santa Clara County");
    assert.equal(result.nearby[0].tags?.name, "Trail");
  });

  const failures: [string, Responder][] = [
    ["an HTTP error", () => body("bad gateway", 502)],
    ["the HTTP-200 ban message", () => body({ error: "Your queries are permanently banned" })],
    ["an HTML error page", () => body("<html>runtime error</html>")],
    ["a remark with no results", () => body({ elements: [], remark: "runtime error: Query timed out" })],
    [
      "a network error",
      () => {
        throw new TypeError("Failed to fetch");
      },
    ],
  ];
  for (const [name, failure] of failures) {
    test(`falls back to the backup on ${name}`, async () => {
      const hosts = fakeFetch(failure, () => body(OK));
      let backupNotified = false;
      const result = await queryOsmFeatures(PT, undefined, () => (backupNotified = true));
      assert.deepEqual(hosts, ["overpass-api.de", "maps.mail.ru"]);
      assert.equal(backupNotified, true);
      assert.equal(result.areas.length, 1);
    });
  }

  test("reports both failures when both servers fail", async () => {
    fakeFetch(
      () => body("x", 502),
      () => body("x", 504),
    );
    await assert.rejects(queryOsmFeatures(PT), (err: AggregateError) => {
      assert.equal(err.errors.length, 2);
      assert.match(err.errors[1].message, /504/);
      return true;
    });
  });

  test("does not ask the backup once the caller has cancelled", async () => {
    const abort = new AbortController();
    const hosts = fakeFetch(() => {
      abort.abort();
      throw new DOMException("aborted", "AbortError");
    });
    await assert.rejects(queryOsmFeatures(PT, abort.signal), { name: "AbortError" });
    assert.deepEqual(hosts, ["overpass-api.de"]);
  });
});
