import { afterEach, expect, test } from "bun:test";
import { api } from "../../src/client/api";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("theme ids are URL-encoded in the path", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: string) => {
    urls.push(input);
    return new Response(JSON.stringify({ ok: true, theme: {}, ignored: [] }), { status: 200 });
  }) as unknown as typeof fetch;
  await api.themeUpdate("a/b c?d#e", { name: "x", tokens: {} });
  await api.themeDelete("../active");
  expect(urls).toEqual(["/api/themes/a%2Fb%20c%3Fd%23e", "/api/themes/..%2Factive"]);
});
