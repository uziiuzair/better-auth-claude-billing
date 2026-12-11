import { describe, expect, it, vi } from "vitest";
import { sweep } from "../src/sweep";
import { type Demo, guest, ISS, linkGuest, MIN, makeDemo, withCookies } from "./helpers";

async function userId(demo: Demo, headers: Headers): Promise<string> {
  const s = await demo.auth.api.getSession({ headers });
  if (!s) throw new Error("no session");
  return s.user.id;
}

// biome-ignore lint/suspicious/noExplicitAny: adapter rows in tests
async function rows(demo: Demo, model: string, field?: string, value?: string): Promise<any[]> {
  const ctx = await demo.auth.$context;
  return ctx.adapter.findMany({
    model,
    ...(field ? { where: [{ field, value: value as string }] } : {}),
  });
}

async function linkRow(demo: Demo, id: string) {
  return (await rows(demo, "claudeBillingLink", "referenceId", id))[0];
}

/** Rows a guest owns, by table. */
async function owned(demo: Demo, id: string) {
  return {
    user: (await rows(demo, "user", "id", id)).length,
    session: (await rows(demo, "session", "userId", id)).length,
    usage: (await rows(demo, "demoUsage", "userId", id)).length,
    link: (await rows(demo, "claudeBillingLink", "referenceId", id)).length,
  };
}

async function sendMessage(demo: Demo, headers: Headers) {
  const h = new Headers(headers);
  h.set("content-type", "application/json");
  const res = await demo.app.request(
    "/demo/message",
    { method: "POST", headers: h, body: JSON.stringify({ prompt: "hi" }) },
    demo.env,
  );
  expect(res.status).toBe(200);
}

describe("sweep", () => {
  it("removes a linked guest older than 30 minutes, unlinking at Anthropic; keeps a fresh guest and the keys", async () => {
    const demo = await makeDemo();
    const oldHeaders = await guest(demo.app, demo.env);
    const oldId = await userId(demo, oldHeaders);
    const { res } = await linkGuest(demo, oldHeaders);
    expect(res.status).toBe(302);
    await sendMessage(demo, oldHeaders);
    expect((await owned(demo, oldId)).usage).toBe(1);
    const connectionId = (await linkRow(demo, oldId)).connectionId as string;
    expect(connectionId).toBeTruthy();

    demo.advance(20 * MIN);
    const freshHeaders = await guest(demo.app, demo.env);
    const freshId = await userId(demo, freshHeaders);
    demo.advance(11 * MIN);

    const keysBefore = (await rows(demo, "claudeBillingKey")).length;
    expect(keysBefore).toBeGreaterThan(0);
    const result = await sweep(demo.auth, demo.now());

    expect(await owned(demo, oldId)).toEqual({ user: 0, session: 0, usage: 0, link: 0 });
    expect(demo.fake.state.connections.get(connectionId)?.revoked).toBe(true);
    expect((await owned(demo, freshId)).user).toBe(1);
    expect((await owned(demo, freshId)).session).toBe(1);
    expect((await rows(demo, "claudeBillingKey")).length).toBe(keysBefore);
    expect(result).toEqual({ deletedGuests: 1, unlinked: 1, pendingUnlinks: 0 });
  });

  it("keeps only the link row when the unlink fails, and retries it next sweep", async () => {
    const demo = await makeDemo();
    const headers = await guest(demo.app, demo.env);
    const id = await userId(demo, headers);
    await linkGuest(demo, headers);
    const connectionId = (await linkRow(demo, id)).connectionId as string;
    demo.advance(31 * MIN);

    demo.fake.fail("revoke", "network");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = await sweep(demo.auth, demo.now());
    expect(first).toEqual({ deletedGuests: 1, unlinked: 0, pendingUnlinks: 1 });
    expect(await owned(demo, id)).toEqual({ user: 0, session: 0, usage: 0, link: 1 });
    expect(demo.fake.state.connections.get(connectionId)?.revoked).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      "sweep: unlink failed",
      expect.objectContaining({ referenceId: id, ageMinutes: 31, code: "ANTHROPIC_UNAVAILABLE" }),
    );
    warn.mockRestore();

    const second = await sweep(demo.auth, demo.now());
    expect(second).toEqual({ deletedGuests: 0, unlinked: 1, pendingUnlinks: 0 });
    expect((await owned(demo, id)).link).toBe(0);
    expect(demo.fake.state.connections.get(connectionId)?.revoked).toBe(true);
  });

  it("removes a guest whose link an admin already revoked at Anthropic", async () => {
    const demo = await makeDemo();
    const headers = await guest(demo.app, demo.env);
    const id = await userId(demo, headers);
    await linkGuest(demo, headers);
    demo.fake.revokeConnection((await linkRow(demo, id)).connectionId as string);
    demo.advance(31 * MIN);

    const result = await sweep(demo.auth, demo.now());
    expect(result.pendingUnlinks).toBe(0);
    expect(await owned(demo, id)).toEqual({ user: 0, session: 0, usage: 0, link: 0 });
  });

  it("sends a guest swept mid-OAuth to an error redirect, not a 500", async () => {
    const demo = await makeDemo();
    const headers = await guest(demo.app, demo.env);
    const { response, headers: out } = await demo.auth.api.claudeBillingLink({
      body: { callbackURL: `${demo.env.BETTER_AUTH_URL}/` },
      headers,
      returnHeaders: true,
    });
    const requestUri = new URL(response.url).searchParams.get("request_uri") as string;
    const state = demo.fake.parParams(requestUri).state as string;
    const browser = withCookies(headers, out.getSetCookie());
    const code = demo.fake.approve(requestUri);

    demo.advance(31 * MIN);
    await sweep(demo.auth, demo.now());
    expect((await rows(demo, "verification")).length).toBe(0);

    const res = await demo.app.request(
      `/api/auth/claude-billing/callback?${new URLSearchParams({ code, state, iss: ISS })}`,
      { headers: browser },
      demo.env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("error=");
  });

  it("deletes guest-IP rows older than an hour, not newer ones", async () => {
    const demo = await makeDemo();
    await guest(demo.app, demo.env);
    demo.advance(31 * MIN);
    await guest(demo.app, demo.env);
    expect((await rows(demo, "demoGuestIp")).length).toBe(2);

    demo.advance(30 * MIN);
    await sweep(demo.auth, demo.now());
    // The first row is 61 minutes old, the second 30.
    expect((await rows(demo, "demoGuestIp")).length).toBe(1);
  });
});
