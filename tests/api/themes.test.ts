import { test, expect } from "bun:test";
import { openDb, migrate } from "../../src/db";
import { createThemeRoutes } from "../../src/api/themes";
import { saveSettings } from "../../src/repo/settings";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  const app = createThemeRoutes({ db });
  async function raw(method: string, path: string, body?: string) {
    return app.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body }),
      }),
    );
  }
  async function call(method: string, path: string, body?: unknown) {
    const response = await raw(method, path, body === undefined ? undefined : JSON.stringify(body));
    return { status: response.status, body: (await response.json()) as any };
  }
  return { db, raw, call };
}

test("lists bundled themes with modernist active by default", async () => {
  const { call } = setup();
  const { status, body } = await call("GET", "/api/themes");
  expect(status).toBe(200);
  expect(body.activeId).toBe("modernist");
  expect(body.themes.find((t: any) => t.id === "modernist").bundled).toBe(true);
});

test("imports a partial theme and reports ignored tokens", async () => {
  const { call } = setup();
  const { status, body } = await call("POST", "/api/themes", {
    name: "T",
    tokens: { "--color-accent": "#00f", "--bogus": "1" },
  });
  expect(status).toBe(201);
  expect(body.ignored).toEqual(["--bogus"]);
  expect(body.theme.tokens).toEqual({ "--color-accent": "#00f" });
  expect(body.theme.id).not.toBe("modernist");
  const list = (await call("GET", "/api/themes")).body;
  expect(list.themes.find((t: any) => t.id === body.theme.id).bundled).toBe(false);
});

test("rejects invalid JSON, non-object bodies and oversized bodies with 400", async () => {
  const { raw } = setup();
  expect((await raw("POST", "/api/themes", "{nope")).status).toBe(400);
  expect((await raw("POST", "/api/themes", "[1]")).status).toBe(400);
  expect((await raw("POST", "/api/themes", '"str"')).status).toBe(400);
  const big = JSON.stringify({ name: "T", tokens: { "--color-accent": "#00f" }, pad: "x".repeat(70_000) });
  expect((await raw("POST", "/api/themes", big)).status).toBe(400);
  expect((await raw("POST", "/api/themes", JSON.stringify({ tokens: {} }))).status).toBe(400);
});

test("bundled themes cannot be edited or deleted", async () => {
  const { call } = setup();
  expect((await call("PUT", "/api/themes/modernist", { name: "X" })).status).toBe(403);
  expect((await call("DELETE", "/api/themes/modernist")).status).toBe(403);
  expect((await call("PUT", "/api/themes/nope", { name: "X" })).status).toBe(404);
  expect((await call("DELETE", "/api/themes/nope")).status).toBe(404);
});

test("user themes can be edited and deleted", async () => {
  const { call } = setup();
  const id = (await call("POST", "/api/themes", { name: "T", tokens: { "--color-accent": "#00f" } })).body.theme.id;
  const edited = await call("PUT", `/api/themes/${id}`, { name: "U", tokens: { "--radius-md": "4px", "--bogus": "1" } });
  expect(edited.status).toBe(200);
  expect(edited.body.theme.name).toBe("U");
  expect(edited.body.theme.tokens).toEqual({ "--radius-md": "4px" });
  expect(edited.body.ignored).toEqual(["--bogus"]);
  expect((await call("DELETE", `/api/themes/${id}`)).status).toBe(200);
  expect((await call("DELETE", `/api/themes/${id}`)).status).toBe(404);
});

test("the active theme cannot be deleted", async () => {
  const { call } = setup();
  const id = (await call("POST", "/api/themes", { name: "T", tokens: {} })).body.theme.id;
  expect((await call("PUT", "/api/themes/active", { id })).body.activeId).toBe(id);
  expect((await call("DELETE", `/api/themes/${id}`)).status).toBe(409);
  expect((await call("PUT", "/api/themes/active", { id: "missing" })).status).toBe(404);
});

test("theme.css serves the active theme", async () => {
  const { call, raw } = setup();
  const id = (await call("POST", "/api/themes", { name: "T", tokens: { "--color-accent": "#00f" } })).body.theme.id;
  await call("PUT", "/api/themes/active", { id });
  const res = await raw("GET", "/api/theme.css");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/css");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(await res.text()).toContain("--color-accent:#00f");
});

test("theme.css falls back to modernist when the active theme was removed", async () => {
  const { db, raw } = setup();
  saveSettings(db, { activeThemeId: "gone" });
  const res = await raw("GET", "/api/theme.css");
  expect(res.status).toBe(200);
  expect(await res.text()).toContain("--color-accent:#ec3013");
});

test("theme.css falls back to modernist when the active theme row is corrupt", async () => {
  const { db, raw } = setup();
  db.query("INSERT INTO themes (id, name, data) VALUES ('bad', 'Bad', 'not json')").run();
  saveSettings(db, { activeThemeId: "bad" });
  expect(await (await raw("GET", "/api/theme.css")).text()).toContain("--color-accent:#ec3013");
});

test("theme.css never emits a hostile value stored directly in the DB", async () => {
  const { db, raw } = setup();
  db.query("INSERT INTO themes (id, name, data) VALUES ('evil', 'Evil', ?)").run(
    JSON.stringify({ version: 1, tokens: { "--color-accent": "red;}body{display:none" } }),
  );
  saveSettings(db, { activeThemeId: "evil" });
  const css = await (await raw("GET", "/api/theme.css")).text();
  expect(css).not.toContain("display:none");
});
