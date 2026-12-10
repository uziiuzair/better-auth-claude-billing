import { symmetricDecrypt } from "better-auth/crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBilledAnthropic } from "../src/anthropic-client";
import { acquireRefreshLock, assertTokenModeAdapter } from "../src/token/refresh";
import { FAKE_ORIGIN } from "./helpers/fake-anthropic";
import { BASE, calls, type Db, type Env, env, fullLink, MIN, row, userId } from "./helpers/link";

const DBS: Db[] = ["memory", "sqlite"];
/** Enough to leave less than the 120 s margin on a fresh 3600 s access token. */
const EXPIRE_MS = 3600_000 - 120_000 + 1_000;

type Opts = Parameters<typeof env>[0];

async function tokenEnv(db: Db, opts: Opts = {}) {
  const e = await env({ tokenMode: true, ...opts }, db);
  const headers = await e.signIn();
  const uid = await userId(e, headers);
  await fullLink(e, headers);
  return { e, headers, uid };
}

/** A second linked customer in the same env. */
async function another(e: Env) {
  const headers = await e.signIn();
  const uid = await userId(e, headers);
  await fullLink(e, headers);
  return { headers, uid };
}

const get = (e: Env, referenceId: string) =>
  e.auth.api.getClaudeBillingAccessToken({ body: { referenceId } });

/** The plugin error code of a rejection (APIError body or ClaudeBillingError). */
async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  const err = await p.then(
    () => undefined,
    (x) => x,
  );
  return err?.body?.code ?? err?.code;
}

async function statusOf(p: Promise<unknown>): Promise<number | undefined> {
  const err = await p.then(
    () => undefined,
    (x) => x,
  );
  return err?.statusCode ?? err?.status;
}

async function decrypt(e: Env, data: string) {
  const ctx = await e.auth.$context;
  return symmetricDecrypt({ key: ctx.secret, data });
}

async function setRow(e: Env, id: string, update: Record<string, unknown>) {
  const ctx = await e.auth.$context;
  await ctx.adapter.update({
    model: "claudeBillingLink",
    where: [{ field: "id", value: id }],
    update,
  });
}

const refreshes = (e: Env) => calls(e, "token.refresh");
const lockOf = async (e: Env, uid: string) =>
  new Date((await row(e, uid)).refreshLockUntil).getTime();

/**
 * Token-mode env whose refresh sends run `onSend(n)` (n = 1, 2, ... across all
 * instances) before reaching the fake.
 */
async function hookedEnv(
  db: Db,
  onSend: (n: number, e: Env) => void | Promise<void>,
  opts: Opts = {},
) {
  const box: { e?: Env } = {};
  let n = 0;
  const hooked: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    if ((await req.clone().text()).includes("grant_type=refresh_token")) {
      await onSend(++n, box.e as Env);
    }
    return (box.e as Env).fake.fetch(req);
  };
  const e = await env({ tokenMode: true, fetch: hooked, ...opts }, db);
  box.e = e;
  const headers = await e.signIn();
  const uid = await userId(e, headers);
  await fullLink(e, headers);
  return { e, uid, id: (await row(e, uid)).id as string, sends: () => n };
}

/**
 * Another holder's lease replaces ours (as if ours had been lost). Its value
 * differs from ours: in real life a newer lease is always later than ours.
 */
async function steal(e: Env, id: string) {
  await setRow(e, id, {
    refreshLockOwner: "another-instance",
    refreshLockUntil: new Date(e.clock.now() + 29_000),
  });
}

/** The lock is free again (the other holder released it). */
const freeLock = (e: Env, id: string) =>
  setRow(e, id, { refreshLockOwner: null, refreshLockUntil: new Date(0) });

const json400 = (error: string) =>
  new Response(JSON.stringify({ error }), {
    status: 400,
    headers: { "content-type": "application/json" },
  });

/** `_sleep` that moves the fake clock instead of waiting. */
function clockSleep() {
  const holder: { advance?: (ms: number) => void } = {};
  const sleep = async (ms: number) => {
    holder.advance?.(ms);
    await new Promise((r) => setTimeout(r, 1));
  };
  return { holder, sleep };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(DBS)("token mode (%s)", (db) => {
  it("returns cached token when > 120 s left", async () => {
    const { e, uid } = await tokenEnv(db);
    const r = await row(e, uid);
    const before = e.fake.calls.length;
    const t = await get(e, uid);
    expect(t.accessToken).toBe(await decrypt(e, r.accessToken));
    expect(new Date(t.expiresAt).getTime()).toBe(new Date(r.accessTokenExpiresAt).getTime());
    expect(e.fake.calls.length).toBe(before);
    // Still cached with 121 s left.
    e.clock.advance(3600_000 - 121_000);
    await get(e, uid);
    expect(refreshes(e)).toHaveLength(0);
  });

  it("10 concurrent calls → exactly 1 refresh", async () => {
    const { e, uid } = await tokenEnv(db);
    e.clock.advance(EXPIRE_MS);
    const results = await Promise.all(Array.from({ length: 10 }, () => get(e, uid)));
    expect(refreshes(e)).toHaveLength(1);
    const tokens = new Set(results.map((r) => r.accessToken));
    expect(tokens.size).toBe(1);
    expect(e.fake.state.accessTokens.has([...tokens][0] as string)).toBe(true);
    expect(await lockOf(e, uid)).toBe(0);
  });

  it("lock is atomic: of 10 concurrent acquires exactly one wins", async () => {
    const { e, uid } = await tokenEnv(db);
    const r = await row(e, uid);
    const ctx = await e.auth.$context;
    const now = e.clock.now();
    const won = await Promise.all(
      Array.from({ length: 10 }, () => acquireRefreshLock({ context: ctx }, r.id, now)),
    );
    const winners = won.filter(Boolean);
    expect(winners).toHaveLength(1);
    expect(await lockOf(e, uid)).toBe(now + 30_000);
    // The winner's owner nonce is on the row.
    expect(typeof winners[0]).toBe("string");
    expect((await row(e, uid)).refreshLockOwner).toBe(winners[0]);
  });

  it("new refresh token persisted before return", async () => {
    const { e, uid } = await tokenEnv(db);
    const r0 = await row(e, uid);
    const rt0 = await decrypt(e, r0.refreshToken);
    expect(r0.refreshToken).not.toBe(rt0);

    e.clock.advance(EXPIRE_MS);
    const t1 = await get(e, uid);
    const r1 = await row(e, uid);
    const rt1 = await decrypt(e, r1.refreshToken);
    expect(rt1).not.toBe(rt0);
    expect(r1.refreshToken.includes("sk-ant-ort01")).toBe(false);
    expect(e.fake.state.refreshTokens.get(rt0)?.successor?.refresh_token).toBe(rt1);
    expect(r1.refreshSends).toBe(0);
    expect(r1.refreshFirstSentAt ?? null).toBeNull();
    expect(r1.refreshLockOwner ?? null).toBeNull();
    expect(await decrypt(e, r1.accessToken)).toBe(t1.accessToken);
    expect(new Date(r1.accessTokenExpiresAt).getTime()).toBe(e.clock.now() + 3600_000);
    expect(new Date(r1.refreshTokenExpiresAt).getTime()).toBe(e.clock.now() + 365 * 24 * 3600_000);

    e.clock.advance(EXPIRE_MS);
    const t2 = await get(e, uid);
    expect(t2.accessToken).not.toBe(t1.accessToken);
    const sent = refreshes(e).map((c) => c.body.refresh_token);
    expect(sent).toEqual([rt0, rt1]);
    expect((await row(e, uid)).status).toBe("linked");
  });

  it("a refresh answer without a refresh token keeps the stored one", async () => {
    const { e, uid } = await tokenEnv(db);
    const r0 = await row(e, uid);
    e.clock.advance(EXPIRE_MS);
    e.fake.fail(
      "token.refresh",
      new Response(JSON.stringify({ access_token: "sk-ant-oat01-norotate", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const t = await get(e, uid);
    expect(t.accessToken).toBe("sk-ant-oat01-norotate");
    const r1 = await row(e, uid);
    expect(r1.refreshToken).toBe(r0.refreshToken);
    expect(new Date(r1.refreshTokenExpiresAt).getTime()).toBe(
      new Date(r0.refreshTokenExpiresAt).getTime(),
    );
  });

  // ---- one test per RefreshOutcome ----------------------------------------

  it("ok → linked, tokens rotated, 1 call", async () => {
    const { e, uid } = await tokenEnv(db);
    e.clock.advance(EXPIRE_MS);
    await get(e, uid);
    expect(refreshes(e)).toHaveLength(1);
    expect((await row(e, uid)).status).toBe("linked");
  });

  it("unreachable → ANTHROPIC_UNAVAILABLE 503, 0 calls, tokens kept, lock released", async () => {
    const { e, uid } = await tokenEnv(db);
    const r0 = await row(e, uid);
    e.clock.advance(EXPIRE_MS);
    e.fake.fail("token.refresh", "network");
    const p = get(e, uid);
    expect(await codeOf(p)).toBe("ANTHROPIC_UNAVAILABLE");
    expect(await statusOf(p)).toBe(503);
    expect(refreshes(e)).toHaveLength(0);
    const r1 = await row(e, uid);
    expect(r1.status).toBe("linked");
    expect(r1.refreshToken).toBe(r0.refreshToken);
    expect(r1.accessToken).toBe(r0.accessToken);
    expect(await lockOf(e, uid)).toBe(0);
  });

  it("retry_later (429) → ANTHROPIC_UNAVAILABLE, 1 call, tokens kept", async () => {
    const { e, uid } = await tokenEnv(db);
    const r0 = await row(e, uid);
    e.clock.advance(EXPIRE_MS);
    e.fake.fail(
      "token.refresh",
      new Response(JSON.stringify({ error: "rate_limited" }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "5" },
      }),
    );
    const p = get(e, uid);
    expect(await statusOf(p)).toBe(503);
    expect(refreshes(e)).toHaveLength(1);
    const r1 = await row(e, uid);
    expect(r1.status).toBe("linked");
    expect(r1.refreshToken).toBe(r0.refreshToken);
    expect(await lockOf(e, uid)).toBe(0);
    // The token was never consumed: a later call refreshes normally.
    e.clock.advance(MIN);
    await get(e, uid);
    expect(refreshes(e)).toHaveLength(2);
  });

  it("config_error → ANTHROPIC_CONFIG_ERROR, 1 call, tokens kept", async () => {
    const { e, uid } = await tokenEnv(db);
    const r0 = await row(e, uid);
    e.clock.advance(EXPIRE_MS);
    e.fake.fail(
      "token.refresh",
      new Response(JSON.stringify({ error: "invalid_client" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );
    expect(await codeOf(get(e, uid))).toBe("ANTHROPIC_CONFIG_ERROR");
    expect(refreshes(e)).toHaveLength(1);
    const r1 = await row(e, uid);
    expect(r1.status).toBe("linked");
    expect(r1.refreshToken).toBe(r0.refreshToken);
    expect(await lockOf(e, uid)).toBe(0);
  });

  it("maybe_sent then ok on the immediate resend → 2 calls, same token, linked", async () => {
    const { e, uid } = await tokenEnv(db);
    const rt0 = await decrypt(e, (await row(e, uid)).refreshToken);
    e.clock.advance(EXPIRE_MS);
    e.fake.fail("token.refresh", "drop");
    const t = await get(e, uid);
    const sent = refreshes(e).map((c) => c.body.refresh_token);
    expect(sent).toEqual([rt0, rt0]);
    expect(e.fake.state.accessTokens.has(t.accessToken)).toBe(true);
    const r1 = await row(e, uid);
    expect(r1.status).toBe("linked");
    expect(await decrypt(e, r1.refreshToken)).toBe(
      e.fake.state.refreshTokens.get(rt0)?.successor?.refresh_token,
    );
  });

  it("maybe_sent twice → exactly 2 calls, ANTHROPIC_UNAVAILABLE, breaker open, token never sent again", async () => {
    const onRefreshFailed = vi.fn();
    const { e, uid } = await tokenEnv(db, { hooks: { onRefreshFailed } });
    const other = await another(e);
    const r0 = await row(e, uid);
    e.clock.advance(EXPIRE_MS);
    e.fake.fail("token.refresh", new Response("upstream", { status: 502 }), 2);
    expect(await codeOf(get(e, uid))).toBe("ANTHROPIC_UNAVAILABLE");
    expect(refreshes(e)).toHaveLength(2);
    const r1 = await row(e, uid);
    expect(r1.status).toBe("linked");
    expect(r1.refreshToken).toBe(r0.refreshToken);
    expect(await lockOf(e, uid)).toBe(0);
    expect(r1.refreshLockOwner).toBeNull();
    // The send state is on the row, not only in this process.
    expect(r1.refreshSends).toBe(2);
    expect(new Date(r1.refreshFirstSentAt).getTime()).toBe(e.clock.now());
    // Breaker open: another customer's refresh is not attempted.
    expect(await codeOf(get(e, other.uid))).toBe("ANTHROPIC_UNAVAILABLE");
    expect(refreshes(e)).toHaveLength(2);

    // After the breaker clears, the same refresh token is never sent again
    // (more than 30 s after its first send): needs relink instead.
    e.clock.advance(61_000);
    expect(await codeOf(get(e, uid))).toBe("NEEDS_RELINK");
    expect(refreshes(e)).toHaveLength(2);
    const r2 = await row(e, uid);
    expect(r2.status).toBe("needs_relink");
    expect(r2.refreshToken).toBeNull();
    expect(r2.accessToken).toBeNull();
    expect(onRefreshFailed).toHaveBeenCalledTimes(1);
    expect(onRefreshFailed.mock.calls[0]?.[0]).toMatchObject({ referenceId: uid });
    // The other customer refreshes normally now.
    await get(e, other.uid);
    expect(refreshes(e)).toHaveLength(3);
  });

  it("timeout_no_answer → needs_relink, NEEDS_RELINK, 1 call, no resend", async () => {
    const onRefreshFailed = vi.fn();
    const { e, uid } = await tokenEnv(db, { hooks: { onRefreshFailed } });
    e.clock.advance(EXPIRE_MS);
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => real(20));
    e.fake.fail("token.refresh", "timeout");
    expect(await codeOf(get(e, uid))).toBe("NEEDS_RELINK");
    expect(refreshes(e)).toHaveLength(1);
    const r = await row(e, uid);
    expect(r.status).toBe("needs_relink");
    expect(r.refreshToken).toBeNull();
    expect(r.accessToken).toBeNull();
    expect(onRefreshFailed).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(onRefreshFailed.mock.calls)).not.toMatch(/sk-ant/);
    // Later calls fail fast without contacting Anthropic.
    expect(await codeOf(get(e, uid))).toBe("NEEDS_RELINK");
    expect(refreshes(e)).toHaveLength(1);
  });

  it("invalid_grant (connection revoked) → needs_relink, NEEDS_RELINK, 1 call", async () => {
    const onRefreshFailed = vi.fn();
    const { e, uid } = await tokenEnv(db, { hooks: { onRefreshFailed } });
    const r0 = await row(e, uid);
    e.fake.revokeConnection(r0.connectionId);
    e.clock.advance(EXPIRE_MS);
    expect(await codeOf(get(e, uid))).toBe("NEEDS_RELINK");
    expect(refreshes(e)).toHaveLength(1);
    const r = await row(e, uid);
    expect(r.status).toBe("needs_relink");
    expect(r.refreshToken).toBeNull();
    expect(r.accessToken).toBeNull();
    expect(onRefreshFailed).toHaveBeenCalledTimes(1);
  });

  it("invalid_grant while the profile is still connected → suspended, token kept, NOT_BILLABLE", async () => {
    const onRefreshFailed = vi.fn();
    const { e, uid } = await tokenEnv(db, { hooks: { onRefreshFailed } });
    const r0 = await row(e, uid);
    e.clock.advance(EXPIRE_MS);
    e.fake.fail(
      "token.refresh",
      new Response(JSON.stringify({ error: "invalid_grant" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    );
    expect(await codeOf(get(e, uid))).toBe("NOT_BILLABLE");
    expect(refreshes(e)).toHaveLength(1);
    const r = await row(e, uid);
    expect(r.status).toBe("suspended");
    expect(r.refreshToken).toBe(r0.refreshToken);
    expect(r.accessToken).toBeNull();
    expect(await lockOf(e, uid)).toBe(0);
    expect(await codeOf(get(e, uid))).toBe("NOT_BILLABLE");
    expect(refreshes(e)).toHaveLength(1);
  });

  it("invalid_grant and the status check fails → needs_relink", async () => {
    const { e, uid } = await tokenEnv(db);
    e.clock.advance(EXPIRE_MS);
    e.fake.fail(
      "token.refresh",
      new Response(JSON.stringify({ error: "invalid_grant" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    );
    e.fake.fail("profiles.get", "network");
    expect(await codeOf(get(e, uid))).toBe("NEEDS_RELINK");
    expect(refreshes(e)).toHaveLength(1);
    expect((await row(e, uid)).status).toBe("needs_relink");
  });

  // ---- breaker and lock ---------------------------------------------------

  it("breaker blocks other customers until success, auto-clears at 60 s", async () => {
    const { e, uid } = await tokenEnv(db);
    const c = await another(e);
    e.clock.advance(EXPIRE_MS);
    const b = await another(e); // fresh tokens
    e.fake.fail("token.refresh", "drop", 2);
    expect(await codeOf(get(e, uid))).toBe("ANTHROPIC_UNAVAILABLE");
    expect(refreshes(e)).toHaveLength(2);

    // Cached tokens are still served; expired ones wait for the breaker.
    const before = e.fake.calls.length;
    await get(e, b.uid);
    expect(e.fake.calls.length).toBe(before);
    expect(await codeOf(get(e, c.uid))).toBe("ANTHROPIC_UNAVAILABLE");
    e.clock.advance(59_000);
    expect(await codeOf(get(e, c.uid))).toBe("ANTHROPIC_UNAVAILABLE");
    expect(refreshes(e)).toHaveLength(2);

    e.clock.advance(1_000);
    await get(e, c.uid);
    expect(refreshes(e)).toHaveLength(3);
  });

  it("breaker clears when the resend succeeds", async () => {
    const { e, uid } = await tokenEnv(db);
    const c = await another(e);
    e.clock.advance(EXPIRE_MS);
    e.fake.fail("token.refresh", "drop");
    await Promise.all([get(e, uid), get(e, c.uid)]);
    expect(refreshes(e)).toHaveLength(3);
    expect((await row(e, uid)).status).toBe("linked");
    expect((await row(e, c.uid)).status).toBe("linked");
  });

  it("other customers wait on the pending resend, then refresh once it succeeds", async () => {
    let inner: typeof fetch = () => Promise.reject(new Error("unset"));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let refreshCount = 0;
    const order: string[] = [];
    const gated: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const text = await req.clone().text();
      if (text.includes("grant_type=refresh_token")) {
        const n = ++refreshCount;
        order.push(`send${n}`);
        // Hold the resend (2nd send) until released.
        if (n === 2) await gate;
      }
      return inner(req);
    };
    const e = await env({ tokenMode: true, fetch: gated }, db);
    inner = e.fake.fetch;
    const ha = await e.signIn();
    const a = await userId(e, ha);
    await fullLink(e, ha);
    const c = await another(e);
    e.clock.advance(EXPIRE_MS);
    e.fake.fail("token.refresh", "drop");
    const pa = get(e, a);
    while (refreshCount < 2) await new Promise((r) => setTimeout(r, 1));
    const pc = get(e, c.uid);
    await new Promise((r) => setTimeout(r, 20));
    expect(refreshCount).toBe(2); // c is waiting, not refreshing
    order.push("release");
    release();
    await Promise.all([pa, pc]);
    expect(order).toEqual(["send1", "send2", "release", "send3"]);
    expect((await row(e, c.uid)).status).toBe("linked");
  });

  it("startup check names an adapter without updateMany", () => {
    expect(() => assertTokenModeAdapter({ context: { adapter: { id: "weird-db" } } })).toThrow(
      /weird-db/,
    );
    expect(() =>
      assertTokenModeAdapter({ context: { adapter: { id: "ok", updateMany: () => 1 } } }),
    ).not.toThrow();
  });

  // ---- fix round 1 ----------------------------------------------------------

  it("maybe_sent then config_error on the resend → ANTHROPIC_UNAVAILABLE, breaker closed", async () => {
    const { e, uid } = await tokenEnv(db);
    const c = await another(e);
    const r0 = await row(e, uid);
    e.clock.advance(EXPIRE_MS);
    e.fake.fail("token.refresh", new Response("upstream", { status: 502 }));
    e.fake.fail("token.refresh", json400("invalid_client"));
    expect(await codeOf(get(e, uid))).toBe("ANTHROPIC_UNAVAILABLE");
    expect(refreshes(e)).toHaveLength(2);
    const r1 = await row(e, uid);
    expect(r1.status).toBe("linked");
    expect(r1.refreshToken).toBe(r0.refreshToken);
    // A 4xx is a confirmed answer: the breaker is closed, others refresh at once.
    await get(e, c.uid);
    expect(refreshes(e)).toHaveLength(3);
  });

  it("maybe_sent then invalid_grant on the resend → invalid_grant path (suspended), breaker closed", async () => {
    const onRefreshFailed = vi.fn();
    const { e, uid } = await tokenEnv(db, { hooks: { onRefreshFailed } });
    const c = await another(e);
    const r0 = await row(e, uid);
    e.clock.advance(EXPIRE_MS);
    e.fake.fail("token.refresh", new Response("upstream", { status: 502 }));
    e.fake.fail("token.refresh", json400("invalid_grant"));
    expect(await codeOf(get(e, uid))).toBe("NOT_BILLABLE");
    expect(refreshes(e)).toHaveLength(2);
    const r1 = await row(e, uid);
    expect(r1.status).toBe("suspended");
    expect(r1.refreshToken).toBe(r0.refreshToken);
    expect(r1.accessToken).toBeNull();
    expect(onRefreshFailed).toHaveBeenCalledTimes(1);
    await get(e, c.uid);
    expect(refreshes(e)).toHaveLength(3);
  });

  it("resend refused when the first send's answer came after 25 s → needs_relink, 1 call", async () => {
    const onRefreshFailed = vi.fn();
    const { e, uid, sends } = await hookedEnv(
      db,
      (n, env) => {
        if (n === 1) env.clock.advance(26_000);
      },
      { hooks: { onRefreshFailed } },
    );
    e.clock.advance(EXPIRE_MS);
    e.fake.fail("token.refresh", new Response("upstream", { status: 502 }));
    expect(await codeOf(get(e, uid))).toBe("NEEDS_RELINK");
    expect(sends()).toBe(1);
    const r = await row(e, uid);
    expect(r.status).toBe("needs_relink");
    expect(r.unlinkReason).toBe("refresh_unconfirmed");
    expect(r.refreshToken).toBeNull();
    expect(onRefreshFailed).toHaveBeenCalledTimes(1);
  });

  it("lease renewed before each send: a second instance never sends while the holder resends", async () => {
    const { holder, sleep } = clockSleep();
    let other: Promise<string | undefined> | undefined;
    const { e, uid, sends } = await hookedEnv(db, async (n, env) => {
      if (n === 1) env.clock.advance(20_000); // slow first answer (inside the 25 s window)
      if (n === 2) {
        // Past the first lease (acquired at t0, t0 + 30 s), inside the renewed one.
        env.clock.advance(15_000);
        const twin = env.twin({ _sleep: sleep });
        other = codeOf(twin.api.getClaudeBillingAccessToken({ body: { referenceId: uid } }));
        expect(await other).toBe("ANTHROPIC_UNAVAILABLE");
      }
    });
    holder.advance = e.clock.advance;
    e.clock.advance(EXPIRE_MS);
    e.fake.fail("token.refresh", new Response("upstream", { status: 502 }));
    const t = await get(e, uid);
    expect(other).toBeDefined();
    expect(sends()).toBe(2); // the twin never sent
    const r = await row(e, uid);
    expect(await decrypt(e, r.accessToken)).toBe(t.accessToken);
    expect(r.status).toBe("linked");
  });

  it("lease lost before the resend → the holder does not resend", async () => {
    const { e, uid, id, sends } = await hookedEnv(db, async (n, env) => {
      if (n === 1) await steal(env, id);
    });
    const r0 = await row(e, uid);
    e.clock.advance(EXPIRE_MS);
    e.fake.fail("token.refresh", new Response("upstream", { status: 502 }));
    expect(await codeOf(get(e, uid))).toBe("ANTHROPIC_UNAVAILABLE");
    expect(sends()).toBe(1);
    const r1 = await row(e, uid);
    expect(r1.status).toBe("linked");
    expect(r1.refreshToken).toBe(r0.refreshToken);
    // The other holder's lock is untouched.
    expect(await lockOf(e, uid)).toBe(e.clock.now() + 29_000);
  });

  it("ok answered after the lease was stolen → no overwrite; old token repeated once inside the window", async () => {
    let stealIt = true;
    const { e, uid, id, sends } = await hookedEnv(db, async (n, env) => {
      if (n === 1 && stealIt) await steal(env, id);
    });
    const r0 = await row(e, uid);
    const rt0 = await decrypt(e, r0.refreshToken);
    e.clock.advance(EXPIRE_MS);
    expect(await codeOf(get(e, uid))).toBe("ANTHROPIC_UNAVAILABLE");
    expect(sends()).toBe(1);
    const r1 = await row(e, uid);
    expect(r1.refreshToken).toBe(r0.refreshToken);
    expect(r1.accessToken).toBe(r0.accessToken);
    expect(r1.status).toBe("linked");

    // The other holder lets go; a later attempt 10 s on (sends 1 < 2, inside 25 s) succeeds.
    stealIt = false;
    await freeLock(e, id);
    e.clock.advance(10_000);
    const t = await get(e, uid);
    expect(refreshes(e).map((c) => c.body.refresh_token)).toEqual([rt0, rt0]);
    const r2 = await row(e, uid);
    expect(await decrypt(e, r2.accessToken)).toBe(t.accessToken);
    expect(await decrypt(e, r2.refreshToken)).toBe(
      e.fake.state.refreshTokens.get(rt0)?.successor?.refresh_token,
    );
  });

  it("ok answered after the lease was stolen, next attempt after 25 s → needs_relink, no send", async () => {
    let stealIt = true;
    const { e, uid, id, sends } = await hookedEnv(db, async (n, env) => {
      if (n === 1 && stealIt) await steal(env, id);
    });
    e.clock.advance(EXPIRE_MS);
    expect(await codeOf(get(e, uid))).toBe("ANTHROPIC_UNAVAILABLE");
    stealIt = false;
    await freeLock(e, id);
    e.clock.advance(26_000);
    expect(await codeOf(get(e, uid))).toBe("NEEDS_RELINK");
    expect(sends()).toBe(1);
    expect((await row(e, uid)).status).toBe("needs_relink");
  });

  it("ok answered but the DB write fails → error; old token repeated once inside the window", async () => {
    const { e, uid } = await tokenEnv(db);
    const rt0 = await decrypt(e, (await row(e, uid)).refreshToken);
    const ctx = await e.auth.$context;
    const original = ctx.adapter.updateMany.bind(ctx.adapter);
    let failed = false;
    vi.spyOn(ctx.adapter, "updateMany").mockImplementation(async (args) => {
      const u = args.update as Record<string, unknown>;
      if (!failed && typeof u.accessToken === "string") {
        failed = true;
        throw new Error("database is down");
      }
      return original(args);
    });
    e.clock.advance(EXPIRE_MS);
    const err = await get(e, uid).then(
      () => undefined,
      (x) => x,
    );
    expect(failed).toBe(true);
    // Wrapped: no driver text.
    expect(err?.body?.code).toBe("ANTHROPIC_UNAVAILABLE");
    expect(JSON.stringify({ m: err?.message, b: err?.body })).not.toContain("database is down");
    expect(await lockOf(e, uid)).toBe(0);
    e.clock.advance(5_000);
    const t = await get(e, uid);
    expect(refreshes(e).map((c) => c.body.refresh_token)).toEqual([rt0, rt0]);
    expect(e.fake.state.accessTokens.has(t.accessToken)).toBe(true);
    expect((await row(e, uid)).status).toBe("linked");
  });

  // ---- fix round 2 ----------------------------------------------------------

  it("lock matching does not depend on the stored timestamp's precision", async () => {
    const { e, uid, id, sends } = await hookedEnv(db, async (n, env) => {
      if (n === 1) {
        // As if the database kept the lease to a coarser precision.
        const r = await row(env, uid);
        await setRow(env, id, {
          refreshLockUntil: new Date(new Date(r.refreshLockUntil).getTime() - 999),
        });
      }
    });
    e.clock.advance(EXPIRE_MS);
    const t = await get(e, uid);
    expect(sends()).toBe(1);
    const r = await row(e, uid);
    expect(await decrypt(e, r.accessToken)).toBe(t.accessToken);
    expect(await lockOf(e, uid)).toBe(0);
  });

  for (const later of [0, 26_000]) {
    it(`another instance never sends a token left unconfirmed (${later / 1000} s later) → needs_relink`, async () => {
      const onRefreshFailed = vi.fn();
      const { e, uid, sends } = await hookedEnv(db, () => undefined, {
        hooks: { onRefreshFailed },
      });
      e.clock.advance(EXPIRE_MS);
      e.fake.fail("token.refresh", new Response("upstream", { status: 502 }), 2);
      expect(await codeOf(get(e, uid))).toBe("ANTHROPIC_UNAVAILABLE");
      expect(sends()).toBe(2);
      expect(await lockOf(e, uid)).toBe(0);
      e.clock.advance(later);
      const b = e.twin();
      expect(await codeOf(b.api.getClaudeBillingAccessToken({ body: { referenceId: uid } }))).toBe(
        "NEEDS_RELINK",
      );
      expect(sends()).toBe(2);
      const r = await row(e, uid);
      expect(r.status).toBe("needs_relink");
      expect(r.refreshToken).toBeNull();
      expect(r.refreshSends).toBe(0);
      expect(onRefreshFailed).toHaveBeenCalledTimes(1);
    });
  }

  it("first send dropped and the holder lost: another instance repeats it once within 25 s", async () => {
    let stealIt = true;
    const { e, uid, id, sends } = await hookedEnv(db, async (n, env) => {
      if (n === 1 && stealIt) await steal(env, id);
    });
    const rt0 = await decrypt(e, (await row(e, uid)).refreshToken);
    e.clock.advance(EXPIRE_MS);
    e.fake.fail("token.refresh", "drop");
    // A's first send "might have worked"; A can no longer resend (lease lost).
    expect(await codeOf(get(e, uid))).toBe("ANTHROPIC_UNAVAILABLE");
    expect(sends()).toBe(1);
    expect((await row(e, uid)).refreshSends).toBe(1);
    stealIt = false;
    await freeLock(e, id);
    e.clock.advance(10_000);
    const b = e.twin();
    const t = await b.api.getClaudeBillingAccessToken({ body: { referenceId: uid } });
    expect(sends()).toBe(2);
    expect(refreshes(e).map((c) => c.body.refresh_token)).toEqual([rt0, rt0]);
    const r = await row(e, uid);
    expect(r.status).toBe("linked");
    expect(await decrypt(e, r.accessToken)).toBe(t.accessToken);
    expect(r.refreshSends).toBe(0);
  });

  it("a token never sent (unreachable) or refused (429) stays usable after 25 s", async () => {
    const { e, uid } = await tokenEnv(db);
    e.clock.advance(EXPIRE_MS);
    e.fake.fail("token.refresh", "network");
    expect(await codeOf(get(e, uid))).toBe("ANTHROPIC_UNAVAILABLE");
    e.fake.fail(
      "token.refresh",
      new Response(JSON.stringify({ error: "rate_limited" }), {
        status: 429,
        headers: { "content-type": "application/json" },
      }),
    );
    expect(await codeOf(get(e, uid))).toBe("ANTHROPIC_UNAVAILABLE");
    expect((await row(e, uid)).refreshSends ?? 0).toBe(0);
    e.clock.advance(60_000);
    await get(e, uid);
    expect((await row(e, uid)).status).toBe("linked");
  });

  it("lock expires after 30 s if holder dies", async () => {
    const { holder, sleep } = clockSleep();
    const { e, uid } = await tokenEnv(db, { _sleep: sleep });
    holder.advance = e.clock.advance;
    const r = await row(e, uid);
    e.clock.advance(EXPIRE_MS);
    const start = e.clock.now();
    // A holder that died mid-refresh.
    await setRow(e, r.id, { refreshLockUntil: new Date(start + 30_000) });
    expect(await codeOf(get(e, uid))).toBe("ANTHROPIC_UNAVAILABLE");
    expect(refreshes(e)).toHaveLength(0);
    // The lease runs out: the next call takes the lock and refreshes.
    e.clock.advance(start + 30_001 - e.clock.now());
    const t = await get(e, uid);
    expect(refreshes(e)).toHaveLength(1);
    expect(e.fake.state.accessTokens.has(t.accessToken)).toBe(true);
    expect(await lockOf(e, uid)).toBe(0);
  });

  it("waiter gives up after 10 s with retryable error, never refreshes without lock", async () => {
    const { holder, sleep } = clockSleep();
    const { e, uid } = await tokenEnv(db, { _sleep: sleep });
    holder.advance = e.clock.advance;
    const r = await row(e, uid);
    e.clock.advance(EXPIRE_MS);
    const start = e.clock.now();
    await setRow(e, r.id, { refreshLockUntil: new Date(start + 30_000) });
    const p = get(e, uid);
    expect(await statusOf(p)).toBe(503);
    const waited = e.clock.now() - start;
    expect(waited).toBeGreaterThanOrEqual(10_000);
    expect(waited).toBeLessThan(12_000);
    expect(refreshes(e)).toHaveLength(0);
    expect(await lockOf(e, uid)).toBe(start + 30_000);
  });

  it("waiter returns the token the lock holder wrote", async () => {
    const { holder, sleep } = clockSleep();
    const { e, uid } = await tokenEnv(db, { _sleep: sleep });
    const r = await row(e, uid);
    e.clock.advance(EXPIRE_MS);
    await setRow(e, r.id, { refreshLockUntil: new Date(e.clock.now() + 30_000) });
    // The "other holder" writes a fresh token on the waiter's second poll.
    let polls = 0;
    const fresh = await (await e.auth.$context).adapter.findOne<{ accessToken: string }>({
      model: "claudeBillingLink",
      where: [{ field: "id", value: r.id }],
    });
    holder.advance = (ms) => {
      e.clock.advance(ms);
      if (++polls === 2) {
        void setRow(e, r.id, {
          accessToken: fresh?.accessToken,
          accessTokenExpiresAt: new Date(e.clock.now() + 3600_000),
          refreshLockUntil: new Date(0),
        });
      }
    };
    const t = await get(e, uid);
    expect(t.accessToken).toBe(await decrypt(e, r.accessToken));
    expect(refreshes(e)).toHaveLength(0);
  });

  // ---- endpoint -----------------------------------------------------------

  it("access-token disabled when tokenMode false", async () => {
    const e = await env({}, db);
    const headers = await e.signIn();
    await fullLink(e, headers);
    const res = await e.auth.handler(
      new Request(`${BASE}/claude-billing/access-token`, {
        method: "POST",
        headers: new Headers({
          cookie: headers.get("cookie") ?? "",
          "content-type": "application/json",
        }),
        body: "{}",
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "TOKEN_MODE_DISABLED" });
    const uid = await userId(e, headers);
    expect(await codeOf(get(e, uid))).toBe("TOKEN_MODE_DISABLED");
  });

  it("POST /claude-billing/access-token returns the session customer's token", async () => {
    const { e, headers, uid } = await tokenEnv(db);
    const res = await e.auth.handler(
      new Request(`${BASE}/claude-billing/access-token`, {
        method: "POST",
        headers: new Headers({
          cookie: headers.get("cookie") ?? "",
          "content-type": "application/json",
        }),
        body: "{}",
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    const r = await row(e, uid);
    expect(body.accessToken).toBe(await decrypt(e, r.accessToken));
    expect(new Date(body.expiresAt).getTime()).toBe(new Date(r.accessTokenExpiresAt).getTime());
    expect(Object.keys(body).sort()).toEqual(["accessToken", "expiresAt"]);
  });

  it("access-token requires a session", async () => {
    const { e } = await tokenEnv(db);
    const res = await e.auth.handler(
      new Request(`${BASE}/claude-billing/access-token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(res.status).toBe(401);
  });

  it("not linked → NOT_LINKED", async () => {
    const e = await env({ tokenMode: true }, db);
    const headers = await e.signIn();
    expect(await codeOf(e.auth.api.claudeBillingAccessToken({ headers, body: {} }))).toBe(
      "NOT_LINKED",
    );
  });

  it("customer linked before token mode → NEEDS_RELINK", async () => {
    const { e, uid } = await tokenEnv(db);
    // As if linked in operator mode: no tokens stored.
    const r = await row(e, uid);
    await setRow(e, r.id, {
      refreshToken: null,
      refreshTokenExpiresAt: null,
      accessToken: null,
      accessTokenExpiresAt: null,
    });
    expect(await codeOf(get(e, uid))).toBe("NEEDS_RELINK");
    expect(refreshes(e)).toHaveLength(0);
    expect((await row(e, uid)).status).toBe("linked");
  });

  it("responses and errors never carry the refresh token", async () => {
    const logged: string[] = [];
    const { e, uid } = await tokenEnv(db);
    const ctx = await e.auth.$context;
    vi.spyOn(ctx.logger, "error").mockImplementation((m: string) => void logged.push(m));
    const rt = await decrypt(e, (await row(e, uid)).refreshToken);
    e.clock.advance(EXPIRE_MS);
    e.fake.fail("token.refresh", new Response("bad", { status: 500 }), 2);
    const err = await get(e, uid).then(
      () => undefined,
      (x) => x,
    );
    expect(JSON.stringify({ m: err?.message, b: err?.body, c: String(err?.cause) })).not.toContain(
      rt,
    );
    expect(logged.join("\n")).not.toContain(rt);
  });

  // ---- SDK ----------------------------------------------------------------

  it("SDK as customer sends bearer only, no profile header, no billing_policy, no x-api-key", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-from-env");
    const { e, headers, uid } = await tokenEnv(db);
    const client = await createBilledAnthropic(e.auth, { headers }, { as: "customer" });
    const msg = await client.messages.create({
      model: "claude-fake",
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
      // @ts-expect-error not in the SDK's params
      billing_policy: { type: "billing_policy", bill_to: "user_profile" },
    });
    expect(msg.content[0]).toMatchObject({ type: "text", text: "ok" });
    const call = calls(e, "messages").at(-1);
    const r = await row(e, uid);
    expect(call?.url).toBe(`${FAKE_ORIGIN}/v1/messages`);
    expect(call?.headers.authorization).toBe(`Bearer ${await decrypt(e, r.accessToken)}`);
    expect(call?.headers["x-api-key"]).toBeUndefined();
    expect(call?.headers["anthropic-user-profile-id"]).toBeUndefined();
    expect(call?.headers["anthropic-version"]).toBe("2026-10-21");
    expect(call?.body.billing_policy).toBeUndefined();
    vi.unstubAllEnvs();
  });

  it("SDK as customer uses a fresh token per request and keeps the allowlist", async () => {
    const { e, uid } = await tokenEnv(db);
    const client = await createBilledAnthropic(e.auth, { referenceId: uid }, { as: "customer" });
    e.clock.advance(EXPIRE_MS);
    await client.messages.create({
      model: "claude-fake",
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(refreshes(e)).toHaveLength(1);
    const r = await row(e, uid);
    expect(calls(e, "messages").at(-1)?.headers.authorization).toBe(
      `Bearer ${await decrypt(e, r.accessToken)}`,
    );
    const sent = e.fake.calls.length;
    await expect(
      client.post("/v1/complete", { body: { model: "claude-fake", prompt: "hi" } }),
    ).rejects.toMatchObject({ code: "NOT_BILLABLE" });
    await expect(client.get("/v1/files")).rejects.toMatchObject({ code: "NOT_BILLABLE" });
    expect(e.fake.calls.length).toBe(sent);
  });

  it("SDK as customer never retries a failed refresh", async () => {
    const { e, uid } = await tokenEnv(db);
    const client = await createBilledAnthropic(e.auth, { referenceId: uid }, { as: "customer" });
    e.clock.advance(EXPIRE_MS);
    e.fake.fail("token.refresh", new Response("upstream", { status: 502 }), 2);
    const err = await client.messages
      .create({ model: "claude-fake", max_tokens: 16, messages: [{ role: "user", content: "hi" }] })
      .then(
        () => undefined,
        (x) => x,
      );
    // Raised as-is, not retried by the SDK as a connection error.
    expect(err).toMatchObject({ code: "ANTHROPIC_UNAVAILABLE" });
    expect(refreshes(e)).toHaveLength(2);
    expect(calls(e, "messages")).toHaveLength(0);
    expect((await row(e, uid)).status).toBe("linked");
  });

  it("SDK as customer: fetch without our middleware refuses, never refreshes", async () => {
    const { e, uid } = await tokenEnv(db);
    const client = await createBilledAnthropic(e.auth, { referenceId: uid }, { as: "customer" });
    e.clock.advance(EXPIRE_MS);
    // The client's own fetch, called directly (bypassing the middleware chain).
    const raw = (client as unknown as { fetch: typeof fetch }).fetch;
    const err = await raw(`${FAKE_ORIGIN}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-fake", max_tokens: 1, messages: [] }),
    }).then(
      () => undefined,
      (x) => x,
    );
    expect(err).toMatchObject({ code: "ANTHROPIC_CONFIG_ERROR" });
    expect(refreshes(e)).toHaveLength(0);
    expect(calls(e, "messages")).toHaveLength(0);
  });

  it("SDK as customer: 401 within 15 s of link only drops the cached access token", async () => {
    const onUnlinked = vi.fn();
    const { e, uid } = await tokenEnv(db, { hooks: { onUnlinked } });
    const client = await createBilledAnthropic(e.auth, { referenceId: uid }, { as: "customer" });
    const r0 = await row(e, uid);
    const ask = () =>
      client.messages.create({
        model: "claude-fake",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      });
    // Within the grace: the cached access token is dropped, the link kept.
    e.fake.fail(
      "messages",
      new Response(JSON.stringify({ type: "error", error: { type: "authentication_error" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(ask()).rejects.toMatchObject({ status: 401 });
    const r1 = await row(e, uid);
    expect(r1.status).toBe("linked");
    expect(r1.accessToken).toBeNull();
    expect(r1.refreshToken).toBe(r0.refreshToken);
    expect(onUnlinked).not.toHaveBeenCalled();
    // The next request refreshes instead of reusing the dropped token.
    await ask();
    expect(refreshes(e)).toHaveLength(1);
  });

  it("SDK as customer: 401 after the grace unlinks with billing_not_authorized", async () => {
    const onUnlinked = vi.fn();
    const { e, uid } = await tokenEnv(db, { hooks: { onUnlinked } });
    const client = await createBilledAnthropic(e.auth, { referenceId: uid }, { as: "customer" });
    e.clock.advance(20_000);
    e.fake.fail(
      "messages",
      new Response(JSON.stringify({ type: "error", error: { type: "authentication_error" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(
      client.messages.create({
        model: "claude-fake",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    ).rejects.toMatchObject({ status: 401 });
    const r = await row(e, uid);
    expect(r.status).toBe("unlinked");
    expect(r.unlinkReason).toBe("billing_not_authorized");
    expect(r.refreshToken).toBeNull();
    expect(onUnlinked).toHaveBeenCalledTimes(1);
  });

  it("SDK as customer in operator mode → TOKEN_MODE_DISABLED", async () => {
    const e = await env({}, db);
    const headers = await e.signIn();
    await fullLink(e, headers);
    await expect(
      createBilledAnthropic(e.auth, { headers }, { as: "customer" }),
    ).rejects.toMatchObject({ code: "TOKEN_MODE_DISABLED" });
  });
});

// ---- Better Auth versioned secrets (final review I1) ------------------------

describe("secret rotation", () => {
  const S1 = "first-secret-first-secret-first-secret-1";
  const S2 = "second-secret-second-secret-second-sec-2";
  const PLAIN = "test-secret-test-secret-test-secret-1234";

  it("rotating to a new versioned secret keeps signing keys and tokens decryptable", async () => {
    const e = await env({ tokenMode: true }, "memory", { secrets: [{ version: 1, value: S1 }] });
    const headers = await e.signIn();
    const uid = await userId(e, headers);
    await fullLink(e, headers);
    const r0 = await row(e, uid);
    expect(r0.refreshToken.startsWith("$ba$1$")).toBe(true);
    // The app rotates: version 2 is current, version 1 kept for old data.
    const rotated = e.twin(
      {},
      {
        secrets: [
          { version: 2, value: S2 },
          { version: 1, value: S1 },
        ],
      },
    );
    // Cached access token (written under version 1) still decrypts.
    const cachedToken = await rotated.api.getClaudeBillingAccessToken({
      body: { referenceId: uid },
    });
    expect(e.fake.state.accessTokens.has(cachedToken.accessToken)).toBe(true);
    // A refresh signs an assertion (private key, version 1) and sends the stored refresh token.
    e.clock.advance(EXPIRE_MS);
    const t = await rotated.api.getClaudeBillingAccessToken({ body: { referenceId: uid } });
    expect(e.fake.state.accessTokens.has(t.accessToken)).toBe(true);
    expect(refreshes(e)).toHaveLength(1);
    // New writes use the current version.
    expect((await row(e, uid)).refreshToken.startsWith("$ba$2$")).toBe(true);
  });

  it("tokens and keys written with the plain secret still decrypt after moving to versioned secrets", async () => {
    const e = await env({ tokenMode: true });
    const headers = await e.signIn();
    const uid = await userId(e, headers);
    await fullLink(e, headers);
    // Bare (unversioned) ciphertext, as written with a plain `secret`.
    expect((await row(e, uid)).refreshToken.startsWith("$ba$")).toBe(false);
    const moved = e.twin(
      {},
      {
        secrets: [
          { version: 1, value: S2 },
          { version: 0, value: PLAIN },
        ],
      },
    );
    await moved.api.getClaudeBillingAccessToken({ body: { referenceId: uid } });
    e.clock.advance(EXPIRE_MS);
    const t = await moved.api.getClaudeBillingAccessToken({ body: { referenceId: uid } });
    expect(e.fake.state.accessTokens.has(t.accessToken)).toBe(true);
    expect((await row(e, uid)).refreshToken.startsWith("$ba$1$")).toBe(true);
  });
});

// ---- final review: I5 / I4 / suspended send state -----------------------------

describe("refresh token expiry", () => {
  const YEAR_MS = 365 * 24 * 3600_000;

  it("a refresh token past its 1-year expiry → needs_relink (refresh_token_expired), nothing sent, not suspended", async () => {
    const onRefreshFailed = vi.fn();
    const { e, uid } = await tokenEnv("memory", { hooks: { onRefreshFailed } });
    // The connection outlives the refresh token at Anthropic.
    e.clock.advance(YEAR_MS + 1_000);
    expect(await codeOf(get(e, uid))).toBe("NEEDS_RELINK");
    expect(refreshes(e)).toHaveLength(0);
    const r = await row(e, uid);
    expect(r.status).toBe("needs_relink");
    expect(r.unlinkReason).toBe("refresh_token_expired");
    expect(r.refreshToken).toBeNull();
    expect(onRefreshFailed).toHaveBeenCalledTimes(1);
    expect(onRefreshFailed.mock.calls[0]?.[0]).toMatchObject({
      referenceId: uid,
      reason: "refresh_token_expired",
    });
  });

  it("invalid_grant once the stored expiry has passed skips the suspension check", async () => {
    const { e, uid } = await hookedEnv("memory", (n, env) => {
      // The expiry passes while the refresh is on the wire.
      if (n === 1) env.clock.advance(20_000);
    });
    e.clock.advance(EXPIRE_MS);
    const r0 = await row(e, uid);
    await setRow(e, r0.id, { refreshTokenExpiresAt: new Date(e.clock.now() + 10_000) });
    e.fake.fail("token.refresh", json400("invalid_grant"));
    expect(await codeOf(get(e, uid))).toBe("NEEDS_RELINK");
    expect(calls(e, "profiles.get")).toHaveLength(0);
    const r = await row(e, uid);
    expect(r.status).toBe("needs_relink");
    expect(r.unlinkReason).toBe("refresh_token_expired");
  });
});

describe("suspended send state", () => {
  it("suspended after a resend keeps the send record (the first send may have rotated the token)", async () => {
    const { e, uid } = await tokenEnv("memory");
    e.clock.advance(EXPIRE_MS);
    e.fake.fail("token.refresh", new Response("upstream", { status: 502 }));
    e.fake.fail("token.refresh", json400("invalid_grant"));
    expect(await codeOf(get(e, uid))).toBe("NOT_BILLABLE");
    const r = await row(e, uid);
    expect(r.status).toBe("suspended");
    expect(r.refreshSends).toBe(2);
    expect(r.refreshFirstSentAt).not.toBeNull();
  });

  it("suspended on the first send restores the prior (unsent) state", async () => {
    const { e, uid } = await tokenEnv("memory");
    e.clock.advance(EXPIRE_MS);
    e.fake.fail("token.refresh", json400("invalid_grant"));
    expect(await codeOf(get(e, uid))).toBe("NOT_BILLABLE");
    const r = await row(e, uid);
    expect(r.status).toBe("suspended");
    expect(r.refreshSends).toBe(0);
    expect(r.refreshFirstSentAt).toBeNull();
  });
});

describe("refresh send accounting", () => {
  it.each([
    ["unreachable", "network" as const],
    [
      "429",
      () =>
        new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error" } }), {
          status: 429,
          headers: { "content-type": "application/json" },
        }),
    ],
  ])(
    "a resend answered %s is not counted: another instance may still repeat inside the window",
    async (_name, failure) => {
      const { e, uid } = await tokenEnv("memory");
      e.clock.advance(EXPIRE_MS);
      e.fake.fail("token.refresh", new Response("upstream", { status: 502 }));
      e.fake.fail("token.refresh", typeof failure === "function" ? failure() : failure);
      expect(await codeOf(get(e, uid))).toBe("ANTHROPIC_UNAVAILABLE");
      const r1 = await row(e, uid);
      expect(r1.status).toBe("linked");
      // Only the first send (which might have rotated the token) is recorded.
      expect(r1.refreshSends).toBe(1);
      // Another process (its own breaker) repeats the token once, inside the window.
      e.clock.advance(5_000);
      const other = e.twin();
      const t = await other.api.getClaudeBillingAccessToken({ body: { referenceId: uid } });
      expect(e.fake.state.accessTokens.has(t.accessToken)).toBe(true);
      expect((await row(e, uid)).status).toBe("linked");
    },
  );
});
