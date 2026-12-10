import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeServer } from "../playground/fake-anthropic-server";
import { startApp } from "../playground/server";

/** A tiny browser: keeps cookies per jar, never follows redirects on its own. */
class Browser {
  private jar = new Map<string, string>();
  constructor(private origin: string) {}
  async fetch(url: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set("origin", this.origin);
    if (this.jar.size) headers.set("cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await fetch(url, { ...init, headers, redirect: "manual" });
    for (const sc of res.headers.getSetCookie()) {
      const pair = sc.split(";")[0] as string;
      const i = pair.indexOf("=");
      const value = pair.slice(i + 1);
      if (value === "" || /max-age=0/i.test(sc)) this.jar.delete(pair.slice(0, i));
      else this.jar.set(pair.slice(0, i), value);
    }
    return res;
  }
  postJson(url: string, body: unknown = {}) {
    return this.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }
}

let dir: string;
let fakeServer: Awaited<ReturnType<typeof startFakeServer>>;
let app: Awaited<ReturnType<typeof startApp>>;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "playground-test-"));
  fakeServer = await startFakeServer({ port: 0 });
  app = await startApp({ port: 0, fakeOrigin: fakeServer.origin, dbPath: join(dir, "test.db") });
  fakeServer.setJwksUrl(`${app.origin}/api/auth/claude-billing/jwks`);
});

afterAll(async () => {
  await app?.close();
  await fakeServer?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function signUp(email: string) {
  const b = new Browser(app.origin);
  const res = await b.postJson(`${app.origin}/api/auth/sign-up/email`, {
    email,
    password: "password-1234567",
    name: "Play",
  });
  expect(res.status).toBe(200);
  return b;
}

async function startLink(b: Browser) {
  const res = await b.postJson(`${app.origin}/api/auth/claude-billing/link`, {
    callbackURL: `${app.origin}/`,
    errorCallbackURL: `${app.origin}/?failed=1`,
  });
  expect(res.status).toBe(200);
  const { url } = (await res.json()) as { url: string };
  expect(url.startsWith(fakeServer.origin)).toBe(true);
  return url;
}

const status = async (b: Browser) =>
  (await (await b.fetch(`${app.origin}/api/auth/claude-billing/status`)).json()) as {
    status: string;
  };

const linkIn = (html: string, word: string) =>
  new RegExp(`href="([^"]*${word}[^"]*)"`).exec(html)?.[1]?.replaceAll("&amp;", "&");

describe("playground end to end", () => {
  it("serves the index page and the JWKS", async () => {
    const page = await fetch(`${app.origin}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<title>");
    const jwks = (await (await fetch(`${app.origin}/api/auth/claude-billing/jwks`)).json()) as {
      keys: unknown[];
    };
    expect(jwks.keys.length).toBeGreaterThan(0);
  });

  it("sign up, link, approve, bill, unlink", async () => {
    const b = await signUp("happy@example.com");
    expect((await status(b)).status).toBe("not_linked");

    const url = await startLink(b);
    const page = await b.fetch(url, { headers: { accept: "text/html" } });
    expect(page.status).toBe(200);
    const approve = linkIn(await page.text(), "approve");
    expect(approve).toBeTruthy();

    const approved = await fetch(new URL(approve as string, url), { redirect: "manual" });
    expect(approved.status).toBe(302);
    const callbackUrl = approved.headers.get("location") as string;
    expect(callbackUrl).toContain("/claude-billing/callback");

    const cb = await b.fetch(callbackUrl);
    expect(cb.status).toBe(302);
    expect(cb.headers.get("location")).toBe(`${app.origin}/`);
    expect((await status(b)).status).toBe("linked");

    const msg = await b.postJson(`${app.origin}/play/message`);
    expect(msg.status).toBe(200);
    expect(await msg.json()).toMatchObject({ type: "message", role: "assistant" });

    const tok = await b.postJson(`${app.origin}/play/access-token`);
    expect(tok.status).toBe(200);
    expect(await tok.json()).toMatchObject({ accessToken: expect.any(String) });

    const unlink = await b.postJson(`${app.origin}/api/auth/claude-billing/unlink`);
    expect(unlink.status).toBe(200);
    expect((await status(b)).status).toBe("unlinked");

    const after = await b.postJson(`${app.origin}/play/message`);
    expect(after.status).toBe(404);
    expect(await after.json()).toMatchObject({ error: { code: "NOT_LINKED" } });
  });

  it("deny sends the customer back with an error", async () => {
    const b = await signUp("denier@example.com");
    const authorizeUrl = await startLink(b);
    const page = await b.fetch(authorizeUrl, { headers: { accept: "text/html" } });
    const deny = linkIn(await page.text(), "deny");
    const denied = await fetch(new URL(deny as string, authorizeUrl), { redirect: "manual" });
    expect(denied.status).toBe(302);
    const cb = await b.fetch(denied.headers.get("location") as string);
    expect(cb.status).toBe(302);
    expect(cb.headers.get("location")).toContain("failed=1");
    expect(cb.headers.get("location")).toContain("error=LINK_DENIED");
    expect((await status(b)).status).not.toBe("linked");
  });

  it("billing routes need a session", async () => {
    const anon = await fetch(`${app.origin}/play/message`, { method: "POST" });
    expect(anon.status).toBe(401);
  });

  it("a referenceId from the browser never bills another customer", async () => {
    const a = new Browser(app.origin);
    const signed = await a.postJson(`${app.origin}/api/auth/sign-up/email`, {
      email: "victim@example.com",
      password: "password-1234567",
      name: "A",
    });
    const aId = ((await signed.json()) as { user: { id: string } }).user.id;
    const page = await a.fetch(await startLink(a), { headers: { accept: "text/html" } });
    const approved = await fetch(
      new URL(linkIn(await page.text(), "approve") as string, fakeServer.origin),
      {
        redirect: "manual",
      },
    );
    await a.fetch(approved.headers.get("location") as string);
    expect((await status(a)).status).toBe("linked");

    const profile = [...fakeServer.fake.state.profiles.values()].find((p) => p.referenceId === aId);
    expect(profile).toBeTruthy();
    const billedToA = () =>
      fakeServer.fake.calls.filter(
        (c) => c.route === "messages" && c.headers["anthropic-user-profile-id"] === profile?.id,
      ).length;
    const before = billedToA();

    const b = await signUp("attacker@example.com");
    const res = await b.postJson(`${app.origin}/play/message?referenceId=${aId}`, {
      referenceId: aId,
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "NOT_LINKED" } });
    expect(billedToA()).toBe(before);
  });

  it("the page's bodiless-POST request shape is accepted (JSON content-type)", async () => {
    const b = await signUp("shape@example.com");
    const res = await b.fetch(`${app.origin}/api/auth/claude-billing/unlink`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).not.toBe(415);
  });

  it("index.html sets content-type whenever it sends a body", async () => {
    const html = await (await fetch(`${app.origin}/`)).text();
    // The helper must not send a body string without a JSON content-type.
    expect(html).toMatch(/headers:\s*\{\s*"content-type":\s*"application\/json"\s*\}/);
    expect(html).not.toMatch(/headers:\s*body\s*\?/);
  });
});
