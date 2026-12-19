import { describe, expect, test } from "bun:test";
import { refreshThemeCss } from "../../src/client/themeCss";

/** Just enough of Document for refreshThemeCss: one #theme-css element in <head>. */
function fakeDoc(initial: "link" | "style" | null) {
  type El = { tagName: string; id: string; textContent: string; replaceWith: (n: El) => void };
  const head: El[] = [];
  const make = (tag: string): El => {
    const el: El = {
      tagName: tag.toUpperCase(),
      id: "",
      textContent: "",
      replaceWith: (n) => head.splice(head.indexOf(el), 1, n),
    };
    return el;
  };
  if (initial) {
    const el = make(initial);
    el.id = "theme-css";
    head.push(make("link"), el);
  }
  const doc = {
    getElementById: (id: string) => head.find((e) => e.id === id) ?? null,
    createElement: make,
    head: { appendChild: (n: El) => head.push(n) },
  };
  return { doc: doc as unknown as Document, head };
}

const cssResponse = (css: string, delay = 0) =>
  new Promise<Response>((r) => setTimeout(() => r(new Response(css, { status: 200 })), delay));

describe("refreshThemeCss", () => {
  test("replaces the boot <link id=theme-css> in place with a <style>", async () => {
    const { doc, head } = fakeDoc("link");
    await refreshThemeCss(doc, (() => cssResponse(":root{--a:1}")) as unknown as typeof fetch);
    expect(head.map((e) => e.tagName)).toEqual(["LINK", "STYLE"]);
    expect(head[1]!.id).toBe("theme-css");
    expect(head[1]!.textContent).toBe(":root{--a:1}");
  });

  test("updates an existing <style> and appends one when missing", async () => {
    const a = fakeDoc("style");
    await refreshThemeCss(a.doc, (() => cssResponse("x")) as unknown as typeof fetch);
    expect(a.head.length).toBe(2);
    expect(a.head[1]!.textContent).toBe("x");
    const b = fakeDoc(null);
    await refreshThemeCss(b.doc, (() => cssResponse("y")) as unknown as typeof fetch);
    expect(b.head.map((e) => `${e.tagName}#${e.id}:${e.textContent}`)).toEqual(["STYLE#theme-css:y"]);
  });

  test("requests no-store with an abort signal", async () => {
    const { doc } = fakeDoc("style");
    let init: RequestInit | undefined;
    await refreshThemeCss(doc, ((_: string, i: RequestInit) => ((init = i), cssResponse("z"))) as unknown as typeof fetch);
    expect(init?.cache).toBe("no-store");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  test("an older, slower response cannot overwrite a newer one", async () => {
    const { doc, head } = fakeDoc("style");
    const replies = [cssResponse("old", 40), cssResponse("new", 5)];
    let n = 0;
    const fetchFn = (() => replies[n++]!) as unknown as typeof fetch;
    await Promise.all([refreshThemeCss(doc, fetchFn), refreshThemeCss(doc, fetchFn)]);
    expect(head[1]!.textContent).toBe("new");
  });

  test("a failed or non-ok fetch keeps what is applied", async () => {
    const { doc, head } = fakeDoc("style");
    head[1]!.textContent = "kept";
    await refreshThemeCss(doc, (() => Promise.reject(new Error("down"))) as unknown as typeof fetch);
    await refreshThemeCss(doc, (() => Promise.resolve(new Response("bad", { status: 500 }))) as unknown as typeof fetch);
    expect(head[1]!.textContent).toBe("kept");
  });
});
