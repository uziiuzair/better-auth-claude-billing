import type { BetterAuthPluginDBSchema } from "@better-auth/core/db";
import { describe, expect, expectTypeOf, it } from "vitest";
import { createBilledAnthropic } from "../src/anthropic-client";
import { type ClaudeBillingOptions, claudeBilling, claudeBillingSchema } from "../src/index";
import { acquireRefreshLock } from "../src/token/refresh";
import { validTestOptions } from "./helpers/instance";
import { calls, type Env, env, fullLink, row, userId } from "./helpers/link";

/** Both tables and a few fields renamed, as an app with snake_case tables would. */
const SCHEMA = {
  claudeBillingLink: {
    modelName: "claude_billing_link",
    fields: {
      referenceId: "reference_id",
      userProfileId: "user_profile_id",
      refreshLockUntil: "refresh_lock_until",
      refreshLockOwner: "refresh_lock_owner",
    },
  },
  claudeBillingKey: {
    modelName: "claude_billing_key",
    fields: { publishedAt: "published_at", privateKey: "private_key" },
  },
} satisfies ClaudeBillingOptions["schema"];

function sql(e: Env) {
  if (!e.sqlite) throw new Error("needs the sqlite env");
  return e.sqlite;
}

const tables = (e: Env) =>
  (
    sql(e).prepare("select name from sqlite_master where type = 'table'").all() as {
      name: string;
    }[]
  ).map((t) => t.name);

const columns = (e: Env, table: string) =>
  (sql(e).prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

// biome-ignore lint/suspicious/noExplicitAny: raw SQLite rows
const physicalLink = (e: Env, referenceId: string): any =>
  sql(e).prepare("select * from claude_billing_link where reference_id = ?").get(referenceId);

describe("schema option", () => {
  it("defaults to the plugin's own schema", () => {
    expect(claudeBilling(validTestOptions).schema).toEqual(claudeBillingSchema);
  });

  it("sets modelName per table and fieldName per field, keeping everything else", () => {
    // Typed as the default schema (as Better Auth's own plugins are); read it as the generic shape.
    const schema: BetterAuthPluginDBSchema = claudeBilling({
      ...validTestOptions,
      schema: SCHEMA,
    }).schema;
    expect(schema.claudeBillingLink?.modelName).toBe("claude_billing_link");
    expect(schema.claudeBillingLink?.fields.referenceId).toEqual({
      ...claudeBillingSchema.claudeBillingLink.fields.referenceId,
      fieldName: "reference_id",
    });
    expect(schema.claudeBillingLink?.fields.status).toEqual(
      claudeBillingSchema.claudeBillingLink.fields.status,
    );
    expect(schema.claudeBillingKey?.modelName).toBe("claude_billing_key");
    expect(schema.claudeBillingKey?.fields.publishedAt?.fieldName).toBe("published_at");
    // The exported default is not mutated.
    expect("modelName" in claudeBillingSchema.claudeBillingLink).toBe(false);
    expect("fieldName" in claudeBillingSchema.claudeBillingLink.fields.referenceId).toBe(false);
  });

  it("is typed against the plugin's tables and fields", () => {
    expectTypeOf<{ claudeBillingLink: { modelName: string } }>().toExtend<
      NonNullable<ClaudeBillingOptions["schema"]>
    >();
    const badField: ClaudeBillingOptions["schema"] = {
      // @ts-expect-error unknown field
      claudeBillingLink: { fields: { nope: "x" } },
    };
    // @ts-expect-error unknown table
    const badTable: ClaudeBillingOptions["schema"] = { claudeBillingNope: { modelName: "x" } };
    expect([badField, badTable]).toHaveLength(2);
  });

  it("SQLite: renamed tables and columns are what the database holds", async () => {
    const e = await env({ schema: SCHEMA }, "sqlite");
    const t = tables(e);
    expect(t).toContain("claude_billing_link");
    expect(t).toContain("claude_billing_key");
    expect(t).not.toContain("claudeBillingLink");
    expect(t).not.toContain("claudeBillingKey");

    const link = columns(e, "claude_billing_link");
    for (const c of ["reference_id", "user_profile_id", "refresh_lock_until", "refresh_lock_owner"])
      expect(link).toContain(c);
    for (const c of ["referenceId", "userProfileId", "refreshLockUntil", "refreshLockOwner"])
      expect(link).not.toContain(c);
    // Fields not renamed keep their names.
    expect(link).toContain("status");
    expect(link).toContain("connectionId");

    const key = columns(e, "claude_billing_key");
    expect(key).toEqual(expect.arrayContaining(["published_at", "private_key", "publicKey"]));
    expect(key).not.toContain("publishedAt");
    // claudeBillingSetup wrote the signing key through the renamed table.
    expect(sql(e).prepare("select count(*) as n from claude_billing_key").get()).toEqual({
      n: 1,
    });
  });

  it("SQLite: link → status → billed call → unlink with renamed tables and columns", async () => {
    const e = await env({ schema: SCHEMA }, "sqlite");
    const headers = await e.signIn();
    const uid = await userId(e, headers);
    const { res } = await fullLink(e, headers);
    expect(res.status).toBe(302);

    const phys = physicalLink(e, uid);
    expect(phys).toMatchObject({ reference_id: uid, status: "linked" });
    expect(phys.user_profile_id).toMatch(/^uprof_/);
    // Logical names still work through the adapter.
    expect(await row(e, uid)).toMatchObject({
      referenceId: uid,
      userProfileId: phys.user_profile_id,
    });

    const status = await e.auth.api.claudeBillingStatus({ headers, query: { refresh: true } });
    expect(status).toMatchObject({ status: "linked" });
    expect(calls(e, "profiles.get").length).toBeGreaterThan(0);

    const client = await createBilledAnthropic(e.auth, { headers });
    const msg = await client.messages.create({
      model: "claude-fake",
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(msg.content[0]).toMatchObject({ type: "text", text: "ok" });
    expect(calls(e, "messages").at(-1)?.headers["anthropic-user-profile-id"]).toBe(
      phys.user_profile_id,
    );

    await e.auth.api.claudeBillingUnlink({ headers, body: {} });
    expect(physicalLink(e, uid)).toMatchObject({ reference_id: uid, status: "unlinked" });
    await expect(createBilledAnthropic(e.auth, { headers })).rejects.toMatchObject({
      body: { code: "NOT_LINKED" },
    });
  });

  it("SQLite token mode: refresh under the lock with renamed lock columns", async () => {
    const e = await env({ schema: SCHEMA, tokenMode: true }, "sqlite");
    const headers = await e.signIn();
    const uid = await userId(e, headers);
    await fullLink(e, headers);
    const r = await row(e, uid);

    // The lock is a conditional updateMany on the renamed columns: one winner.
    const ctx = await e.auth.$context;
    const now = e.clock.now();
    const won = (
      await Promise.all(
        Array.from({ length: 5 }, () => acquireRefreshLock({ context: ctx }, r.id, now)),
      )
    ).filter(Boolean);
    expect(won).toHaveLength(1);
    const locked = physicalLink(e, uid);
    expect(locked.refresh_lock_owner).toBe(won[0]);
    expect(new Date(locked.refresh_lock_until).getTime()).toBe(now + 30_000);

    // Let the manual lock lapse, expire the access token, then refresh concurrently.
    e.clock.advance(3600_000);
    const tokens = await Promise.all(
      Array.from({ length: 5 }, () =>
        e.auth.api.getClaudeBillingAccessToken({ body: { referenceId: uid } }),
      ),
    );
    expect(calls(e, "token.refresh")).toHaveLength(1);
    expect(new Set(tokens.map((t) => t.accessToken)).size).toBe(1);
    const after = physicalLink(e, uid);
    expect(after.status).toBe("linked");
    expect(after.refresh_lock_owner).toBeNull();
    expect(after.accessToken).not.toBe(r.accessToken);
  });
});
