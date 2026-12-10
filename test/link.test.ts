import { symmetricDecrypt } from "better-auth/crypto";
import { describe, expect, it, vi } from "vitest";
import {
  BASE,
  callback,
  calls,
  type Db,
  DONE,
  env,
  fullLink,
  ISS,
  MIN,
  OOPS,
  ORIGIN,
  row,
  startLink,
  userId,
  withCookies,
} from "./helpers/link";

describe.each<Db>(["memory", "sqlite"])("link flow (%s)", (db) => {
  it("full round trip", async () => {
    const onLinked = vi.fn();
    const e = await env({ hooks: { onLinked } }, db);
    const headers = await e.signIn();
    const uid = await userId(e, headers);
    const { url, requestUri, res } = await fullLink(e, headers);

    expect(url.startsWith("https://fake-anthropic.test/oauth/authorize?")).toBe(true);
    expect(new URL(url).searchParams.get("client_id")).toBe("clid_abc");
    const par = e.fake.parParams(requestUri);
    expect(par.scope).toBe("billing:attribution");
    expect(par.redirect_uri).toBe(`${BASE}/claude-billing/callback`);
    expect(par.code_challenge_method).toBe("S256");

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(DONE);

    const r = await row(e, uid);
    expect(r.status).toBe("linked");
    expect(r.referenceType).toBe("user");
    expect(r.connectionId).toMatch(/^ocon_/);
    expect(r.userProfileId).toMatch(/^uprof_/);
    expect(r.userProfileId).toBe(par.user_profile_id);
    expect(r.linkedByUserId).toBe(uid);
    expect(new Date(r.linkedAt).getTime()).toBe(e.clock.now());
    // Operator mode never stores customer tokens.
    expect(r.refreshToken ?? null).toBeNull();
    expect(r.accessToken ?? null).toBeNull();

    expect(onLinked).toHaveBeenCalledTimes(1);
    expect(onLinked).toHaveBeenCalledWith({
      referenceId: uid,
      referenceType: "user",
      userProfileId: r.userProfileId,
      connectionId: r.connectionId,
    });
  });

  it("concurrent /link creates exactly one profile", async () => {
    const e = await env({}, db);
    const headers = await e.signIn();
    const [a, b] = await Promise.all([startLink(e, headers), startLink(e, headers)]);
    expect(a.url).not.toBe(b.url);
    expect(calls(e, "profiles.create")).toHaveLength(1);
    expect(e.fake.state.profiles.size).toBe(1);
    const r = await row(e, await userId(e, headers));
    expect(r.status).toBe("not_linked");
  });
});

describe("link flow", () => {
  it("link requires session", async () => {
    const e = await env();
    await expect(
      e.auth.api.claudeBillingLink({ body: { callbackURL: DONE } }),
    ).rejects.toMatchObject({ statusCode: 401 });
    const res = await e.auth.handler(
      new Request(`${BASE}/claude-billing/link`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ callbackURL: DONE }),
      }),
    );
    expect(res.status).toBe(401);
    expect(calls(e, "par")).toHaveLength(0);
  });

  it("already linked", async () => {
    const e = await env();
    const headers = await e.signIn();
    await fullLink(e, headers);
    await expect(
      e.auth.api.claudeBillingLink({ body: { callbackURL: DONE }, headers }),
    ).rejects.toMatchObject({ statusCode: 409, body: { code: "ALREADY_LINKED" } });

    // Anthropic saying the profile is already linked maps to the same error.
    const other = await e.signIn();
    e.fake.fail(
      "par",
      new Response(JSON.stringify({ error: "user_profile_already_linked" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
      1,
    );
    await expect(
      e.auth.api.claudeBillingLink({ body: { callbackURL: DONE }, headers: other }),
    ).rejects.toMatchObject({ statusCode: 409, body: { code: "ALREADY_LINKED" } });
  });

  it("state replay rejected", async () => {
    const e = await env();
    const headers = await e.signIn();
    const { code, state, res, browser } = await fullLink(e, headers);
    expect(res.headers.get("location")).toBe(DONE);
    const again = await callback(e, { code, state, iss: ISS }, browser);
    expect(again.status).toBe(302);
    expect(new URL(again.headers.get("location") as string, ORIGIN).searchParams.get("error")).toBe(
      "LINK_STATE_INVALID",
    );
    expect(calls(e, "token.code")).toHaveLength(1);
  });

  it("expired state", async () => {
    const e = await env();
    const headers = await e.signIn();
    const { requestUri, state, browser } = await startLink(e, headers);
    const code = e.fake.approve(requestUri);
    e.clock.advance(10 * MIN + 1);
    const res = await callback(e, { code, state, iss: ISS }, browser);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${OOPS}?error=LINK_STATE_INVALID`);
    expect(calls(e, "token.code")).toHaveLength(0);
    expect((await row(e, await userId(e, headers))).status).toBe("not_linked");
  });

  it("unknown state", async () => {
    const e = await env();
    const res = await callback(e, { code: "code_x", state: "nope", iss: ISS });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${ORIGIN}/?error=LINK_STATE_INVALID`);
    const none = await callback(e, { code: "code_x", iss: ISS });
    expect(none.status).toBe(302);
    expect(none.headers.get("location")).toBe(`${ORIGIN}/?error=LINK_STATE_INVALID`);
    expect(calls(e, "token.code")).toHaveLength(0);
  });

  it("iss mismatch rejected", async () => {
    const e = await env();
    const headers = await e.signIn();
    for (const iss of ["https://evil.test", undefined]) {
      const { requestUri, state, browser } = await startLink(e, headers);
      const code = e.fake.approve(requestUri);
      const res = await callback(e, iss ? { code, state, iss } : { code, state }, browser);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(`${OOPS}?error=LINK_STATE_INVALID`);
    }
    expect(calls(e, "token.code")).toHaveLength(0);
    expect((await row(e, await userId(e, headers))).status).toBe("not_linked");
  });

  it("error=access_denied from Anthropic", async () => {
    const e = await env();
    const headers = await e.signIn();
    const { requestUri, state, browser } = await startLink(e, headers, {
      callbackURL: DONE,
      errorCallbackURL: `${OOPS}?x=1`,
    });
    e.fake.deny(requestUri);
    const res = await callback(e, { error: "access_denied", state, iss: ISS }, browser);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${OOPS}?x=1&error=LINK_DENIED`);

    // Without errorCallbackURL the error goes to callbackURL.
    const s2 = await startLink(e, headers, { callbackURL: "/done" });
    e.fake.deny(s2.requestUri);
    const res2 = await callback(
      e,
      { error: "access_denied", state: s2.state, iss: ISS },
      s2.browser,
    );
    expect(res2.headers.get("location")).toBe("/done?error=LINK_DENIED");
  });

  it("untrusted callbackURL rejected", async () => {
    const e = await env();
    const headers = await e.signIn();
    for (const body of [
      { callbackURL: "https://evil.test" },
      { callbackURL: DONE, errorCallbackURL: "https://evil.test/x" },
      { callbackURL: "//evil.test/x" },
    ]) {
      await expect(e.auth.api.claudeBillingLink({ body, headers })).rejects.toMatchObject({
        statusCode: 400,
      });
    }
    expect(calls(e, "par")).toHaveLength(0);
    expect(calls(e, "profiles.create")).toHaveLength(0);
  });

  it("user mode ignores body.referenceId", async () => {
    const e = await env();
    const headers = await e.signIn();
    const victim = await e.signIn();
    const victimId = await userId(e, victim);
    await startLink(e, headers, { callbackURL: DONE, referenceId: victimId });
    expect(await row(e, victimId)).toBeNull();
    const r = await row(e, await userId(e, headers));
    expect(r.referenceType).toBe("user");
  });

  it("re-link after unlink reuses profile", async () => {
    const e = await env();
    const headers = await e.signIn();
    const uid = await userId(e, headers);
    await fullLink(e, headers);
    const first = await row(e, uid);

    // Simulate an unlink (Task 6 adds the endpoint).
    e.fake.revokeConnection(first.connectionId, "revoked_by_app_owner");
    const ctx = await e.auth.$context;
    await ctx.adapter.update({
      model: "claudeBillingLink",
      where: [{ field: "id", value: first.id }],
      update: { status: "unlinked", connectionId: null, unlinkedAt: new Date() },
    });

    const { res } = await fullLink(e, headers);
    expect(res.headers.get("location")).toBe(DONE);
    const second = await row(e, uid);
    expect(second.status).toBe("linked");
    expect(second.userProfileId).toBe(first.userProfileId);
    expect(second.connectionId).not.toBe(first.connectionId);
    expect(calls(e, "profiles.create")).toHaveLength(1);
  });

  it("PAR 502 non-JSON → typed error, retry later succeeds", async () => {
    const e = await env();
    const headers = await e.signIn();
    e.fake.fail(
      "par",
      new Response("<html>502 Bad Gateway</html>", {
        status: 502,
        headers: { "content-type": "text/html" },
      }),
      1,
    );
    const err = await e.auth.api.claudeBillingLink({ body: { callbackURL: DONE }, headers }).then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(err).toMatchObject({ statusCode: 503, body: { code: "ANTHROPIC_UNAVAILABLE" } });
    const text = JSON.stringify((err as { body: unknown }).body);
    expect(text).not.toMatch(/assertion|verifier|eyJ|<html>/i);

    const uid = await userId(e, headers);
    expect((await row(e, uid)).status).toBe("not_linked");

    const { res } = await fullLink(e, headers);
    expect(res.headers.get("location")).toBe(DONE);
    expect((await row(e, uid)).status).toBe("linked");
    expect(calls(e, "profiles.create")).toHaveLength(1);
  });

  it("redirect_uri honours basePath", async () => {
    const e = await env({}, "memory", { basePath: "/api/v2/auth" });
    const headers = await e.signIn();
    const { requestUri, res } = await fullLink(e, headers);
    expect(e.fake.parParams(requestUri).redirect_uri).toBe(
      `${ORIGIN}/api/v2/auth/claude-billing/callback`,
    );
    const exchange = calls(e, "token.code")[0];
    expect(exchange?.body.redirect_uri).toBe(`${ORIGIN}/api/v2/auth/claude-billing/callback`);
    expect(res.headers.get("location")).toBe(DONE);
  });

  it("organization mode: authorizeCustomer false → 403", async () => {
    const authorizeCustomer = vi.fn(() => false);
    const e = await env({ customer: "organization", authorizeCustomer });
    const headers = await e.signIn();
    await expect(
      e.auth.api.claudeBillingLink({
        body: { callbackURL: DONE, referenceId: "org_1" },
        headers,
      }),
    ).rejects.toMatchObject({ statusCode: 403, body: { code: "CUSTOMER_NOT_AUTHORIZED" } });
    expect(authorizeCustomer).toHaveBeenCalledWith(
      expect.objectContaining({ referenceId: "org_1", action: "link" }),
    );
    // No referenceId and no active organization.
    await expect(
      e.auth.api.claudeBillingLink({ body: { callbackURL: DONE }, headers }),
    ).rejects.toMatchObject({ statusCode: 403, body: { code: "CUSTOMER_NOT_AUTHORIZED" } });
    expect(calls(e, "profiles.create")).toHaveLength(0);

    authorizeCustomer.mockReturnValue(true);
    await startLink(e, headers, { callbackURL: DONE, referenceId: "org_1" });
    const r = await row(e, "org_1");
    expect(r.referenceType).toBe("organization");
  });

  it("token mode requests offline_access and stores encrypted refresh token", async () => {
    const e = await env({ tokenMode: true });
    const headers = await e.signIn();
    const { requestUri, res } = await fullLink(e, headers);
    expect(res.headers.get("location")).toBe(DONE);
    expect(e.fake.parParams(requestUri).scope).toBe("billing:attribution offline_access");

    const r = await row(e, await userId(e, headers));
    const issued = [...e.fake.state.refreshTokens.keys()];
    expect(issued).toHaveLength(1);
    expect(r.refreshToken).toBeTruthy();
    expect(r.refreshToken).not.toBe(issued[0]);
    const ctx = await e.auth.$context;
    expect(await symmetricDecrypt({ key: ctx.secret, data: r.refreshToken })).toBe(issued[0]);
    expect(new Date(r.refreshTokenExpiresAt).getTime()).toBeGreaterThan(e.clock.now());
    expect(r.accessToken).toBeTruthy();
    expect(e.fake.state.accessTokens.has(r.accessToken)).toBe(false);
    expect(new Date(r.accessTokenExpiresAt).getTime()).toBeGreaterThan(e.clock.now());
  });
  it("state cookie is signed, httpOnly, SameSite=Lax, 10 min, cleared by the callback", async () => {
    const e = await env();
    const headers = await e.signIn();
    const s = await startLink(e, headers);
    const sc = s.setCookies.find((c) => c.includes("claude_billing_state")) as string;
    expect(sc).toBeTruthy();
    expect(sc).toMatch(/HttpOnly/i);
    expect(sc).toMatch(/SameSite=Lax/i);
    expect(sc).toMatch(/Max-Age=600/i);
    // Signed: the raw state is not the whole value.
    expect(decodeURIComponent(sc.split(";")[0]?.split("=").slice(1).join("=") ?? "")).not.toBe(
      s.state,
    );
    const code = e.fake.approve(s.requestUri);
    const res = await callback(e, { code, state: s.state, iss: ISS }, s.browser);
    expect(res.headers.get("location")).toBe(DONE);
    const cleared = res.headers.getSetCookie().find((c) => c.includes("claude_billing_state"));
    expect(cleared).toMatch(/Max-Age=0/i);
  });

  it("callback from a different user's session is rejected without consuming state", async () => {
    const e = await env();
    const attacker = await e.signIn();
    const victim = await e.signIn();
    const s = await startLink(e, attacker);
    const code = e.fake.approve(s.requestUri);
    // Victim's browser, even carrying the state cookie, must not complete it.
    const victimBrowser = withCookies(victim, s.setCookies);
    const res = await callback(e, { code, state: s.state, iss: ISS }, victimBrowser);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${OOPS}?error=LINK_STATE_INVALID`);
    expect(calls(e, "token.code")).toHaveLength(0);
    expect((await row(e, await userId(e, attacker))).status).toBe("not_linked");
    expect(await row(e, await userId(e, victim))).toBeNull();

    // No session at all (only the state cookie) is rejected too.
    const anon = withCookies(new Headers(), s.setCookies);
    const res2 = await callback(e, { code, state: s.state, iss: ISS }, anon);
    expect(res2.headers.get("location")).toBe(`${OOPS}?error=LINK_STATE_INVALID`);
    expect(calls(e, "token.code")).toHaveLength(0);

    // State was not consumed: the real browser still completes.
    const ok = await callback(e, { code, state: s.state, iss: ISS }, s.browser);
    expect(ok.headers.get("location")).toBe(DONE);
  });

  it("callback without the state cookie (fresh browser) is rejected", async () => {
    const e = await env();
    const headers = await e.signIn();
    const s = await startLink(e, headers);
    const code = e.fake.approve(s.requestUri);
    // Same user's session, but not the browser that started the flow.
    const res = await callback(e, { code, state: s.state, iss: ISS }, headers);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${OOPS}?error=LINK_STATE_INVALID`);
    // A state cookie for another flow does not match either.
    const other = await startLink(e, headers);
    const res2 = await callback(e, { code, state: s.state, iss: ISS }, other.browser);
    expect(res2.headers.get("location")).toBe(`${OOPS}?error=LINK_STATE_INVALID`);
    expect(calls(e, "token.code")).toHaveLength(0);
    expect((await row(e, await userId(e, headers))).status).toBe("not_linked");
  });

  it.each<Db>(["memory", "sqlite"])(
    "two approved callbacks racing link exactly once and keep the shared connection (%s)",
    async (db) => {
      const onLinked = vi.fn();
      const e = await env({ hooks: { onLinked } }, db);
      const headers = await e.signIn();
      const a = await startLink(e, headers);
      const b = await startLink(e, headers); // a second /link while one is pending is allowed
      const codeA = e.fake.approve(a.requestUri);
      const codeB = e.fake.approve(b.requestUri);
      const [ra, rb] = await Promise.all([
        callback(e, { code: codeA, state: a.state, iss: ISS }, a.browser),
        callback(e, { code: codeB, state: b.state, iss: ISS }, b.browser),
      ]);
      const locations = [ra.headers.get("location"), rb.headers.get("location")].sort();
      expect(locations).toEqual([DONE, `${OOPS}?error=ALREADY_LINKED`].sort());
      // Both exchanged (the race path). Billing-only re-approval returns the
      // same connection, so the loser must not revoke it: that is the
      // winner's link.
      expect(calls(e, "token.code")).toHaveLength(2);
      const conns = [...e.fake.state.connections.values()];
      expect(conns).toHaveLength(1);
      const live = conns.filter((c) => !c.revoked);
      expect(live).toHaveLength(1);
      expect(calls(e, "revoke")).toHaveLength(0);
      const r = await row(e, await userId(e, headers));
      expect(r.status).toBe("linked");
      expect(r.connectionId).toBe(live[0]?.id);
      expect(onLinked).toHaveBeenCalledTimes(1);
    },
  );
});

// ---- final review I2: a connection Anthropic still holds must not wedge relink ----

describe("stale connections at Anthropic", () => {
  const live = (e: Awaited<ReturnType<typeof env>>) =>
    [...e.fake.state.connections.values()].filter((c) => !c.revoked);

  it("relink of a row unlinked only locally unlinks the stale connection first (token mode)", async () => {
    const e = await env({ tokenMode: true });
    const headers = await e.signIn();
    const uid = await userId(e, headers);
    await fullLink(e, headers);
    const first = await row(e, uid);
    // Unlinked here (e.g. a customer-token 401 after the grace), still connected at Anthropic.
    const ctx = await e.auth.$context;
    await ctx.adapter.update({
      model: "claudeBillingLink",
      where: [{ field: "id", value: first.id }],
      update: {
        status: "unlinked",
        connectionId: null,
        refreshToken: null,
        unlinkedAt: new Date(),
      },
    });
    expect(live(e)).toHaveLength(1);

    const { res } = await fullLink(e, headers);
    expect(res.headers.get("location")).toBe(DONE);
    const unlinks = calls(e, "profiles.unlink");
    expect(unlinks).toHaveLength(1);
    expect(unlinks[0]?.url).toContain(first.userProfileId);
    expect(unlinks[0]?.body).toEqual({ oauth_app_id: "clid_abc" });
    const second = await row(e, uid);
    expect(second.status).toBe("linked");
    expect(second.connectionId).not.toBe(first.connectionId);
    expect(live(e).map((c) => c.id)).toEqual([second.connectionId]);
  });

  it("first link does not call the unlink API", async () => {
    const e = await env({ tokenMode: true });
    await fullLink(e, await e.signIn());
    expect(calls(e, "profiles.unlink")).toHaveLength(0);
  });

  it("token mode: exchange refused for an existing connection → NEEDS_RELINK; unlink then link recovers", async () => {
    const e = await env({ tokenMode: true });
    const headers = await e.signIn();
    const uid = await userId(e, headers);
    // The exchange succeeds at Anthropic but its answer is lost: orphaned connection.
    e.fake.fail("token.code", "drop");
    const lost = await fullLink(e, headers);
    expect(lost.res.headers.get("location")).toBe(`${OOPS}?error=ANTHROPIC_UNAVAILABLE`);
    expect((await row(e, uid)).status).toBe("not_linked");
    expect(live(e)).toHaveLength(1);

    // Re-approval with offline_access on the existing connection: invalid_grant.
    const again = await fullLink(e, headers);
    expect(again.res.headers.get("location")).toBe(`${OOPS}?error=NEEDS_RELINK`);

    // The app's recovery: unlink (removes the connection at Anthropic), then link.
    expect(await e.auth.api.claudeBillingUnlink({ headers, body: {} })).toEqual({
      status: "not_linked",
    });
    expect(live(e)).toHaveLength(0);
    const ok = await fullLink(e, headers);
    expect(ok.res.headers.get("location")).toBe(DONE);
    expect((await row(e, uid)).status).toBe("linked");
  });

  it.each<Db>(["memory", "sqlite"])(
    "a DB failure after a successful code exchange revokes the new connection (%s)",
    async (db) => {
      const e = await env({ tokenMode: true }, db);
      const headers = await e.signIn();
      const uid = await userId(e, headers);
      const ctx = await e.auth.$context;
      const original = ctx.adapter.updateMany.bind(ctx.adapter);
      const spy = vi.spyOn(ctx.adapter, "updateMany").mockImplementation(async (args) => {
        if ((args.update as Record<string, unknown>).status === "linked") {
          throw new Error("database is down");
        }
        return original(args);
      });
      const { res } = await fullLink(e, headers);
      expect(res.headers.get("location")).toBe(`${OOPS}?error=ANTHROPIC_UNAVAILABLE`);
      expect(calls(e, "revoke")).toHaveLength(1);
      expect(live(e)).toHaveLength(0);
      expect((await row(e, uid)).status).toBe("not_linked");
      // Nothing is left at Anthropic to refuse the next link.
      spy.mockRestore();
      const ok = await fullLink(e, headers);
      expect(ok.res.headers.get("location")).toBe(DONE);
    },
  );
});
