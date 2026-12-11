import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
const read = (name: string): string => readFileSync(join(PUBLIC, name), "utf8");

describe("the page", () => {
  const html = read("index.html");
  const js = read("app.js");

  it("has the headline, the four steps, and loads app.css and app.js", () => {
    expect(html).toContain("Let your users pay for their own Claude.");
    for (const step of ["Be a guest", "Link Claude", "Ask Claude", "Get your receipt"]) {
      expect(html).toContain(step);
    }
    expect(html).toMatch(/<link[^>]+href="\/app\.css"/);
    expect(html).toMatch(/<script[^>]+src="\/app\.js"/);
  });

  it("loads no external script", () => {
    for (const [, src] of html.matchAll(/<script[^>]*src="([^"]+)"/g)) {
      expect(src).toMatch(/^\/[^/]/);
    }
  });

  it("keeps nothing in web storage", () => {
    expect(js).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie/);
  });

  it("calls only same-origin relative URLs", () => {
    expect(js).not.toMatch(/https?:\/\//);
    expect(js).not.toMatch(/["'`]\/\//);
    const calls = [...js.matchAll(/\b(?:fetch|api)\(\s*([^,)]+)/g)].map((m) => m[1]?.trim());
    expect(calls.length).toBeGreaterThan(0);
    for (const target of calls) {
      // A literal path, or the `path` parameter of the one fetch wrapper.
      expect(target).toMatch(/^(["'`]\/[a-z]|path$)/);
    }
  });

  it("never sends a body without a JSON content type, and always same-origin credentials", () => {
    expect(js).toContain('"content-type": "application/json"');
    expect(js).toContain('credentials: "same-origin"');
  });
});
