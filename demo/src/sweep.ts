/**
 * The guest sweep (Cron Trigger, every 5 minutes). Per guest, not a global
 * wipe: only users older than 30 minutes go, so a fresh guest is never swept
 * mid-OAuth or mid-chat. Each guest's Anthropic link is unlinked first; when
 * that fails only the link row is kept, and later sweeps retry it as an orphan.
 * `claudeBillingKey` (the signing keys) is never touched.
 *
 * Robust by construction: the cheap cleanups run first, each guest and each
 * orphan is handled in its own try/catch, and a run touches at most BATCH
 * guests and BATCH orphans so it stays inside D1's per-invocation query
 * limit. Anything left over waits for the next run.
 */
import { GUEST_LIFETIME_MS } from "./app";
import type { DemoAuth } from "./auth";

const VERIFICATION_TTL_MS = 30 * 60_000;
const GUEST_IP_TTL_MS = 60 * 60_000;
/** Better Auth's rate-limit rows key on the raw IP; their windows are seconds long. */
const RATE_LIMIT_TTL_MS = 60 * 60_000;
/** Guests (and orphan links) per run: about 6-8 D1 queries each, plus an Anthropic call. */
export const BATCH = 25;

export interface SweepResult {
  deletedGuests: number;
  unlinked: number;
  pendingUnlinks: number;
  /** Guests, orphans or cleanups that threw this run; retried next run. */
  errors: number;
}

interface Link {
  id: string;
  referenceId: string;
  userProfileId: string | null;
  status: string;
  createdAt: Date;
}

type Ctx = Awaited<DemoAuth["$context"]>;

function errorCode(err: unknown): string {
  const e = err as { body?: { code?: unknown }; code?: unknown } | null;
  const code = e?.body?.code ?? e?.code;
  return typeof code === "string" ? code : "UNKNOWN";
}

/**
 * Unlinks the link's customer at Anthropic, then deletes the row. Rows already
 * `unlinked` locally still get the call: the package can mark a row unlinked
 * without telling Anthropic (a billing refusal), and the endpoint is
 * idempotent for those. Returns whether the row is gone; on failure it is
 * kept and logged.
 */
async function unlinkAndDelete(
  auth: DemoAuth,
  ctx: Ctx,
  link: Link,
  now: number,
): Promise<{ deleted: boolean; unlinked: boolean }> {
  let unlinked = false;
  if (link.userProfileId) {
    try {
      const r = await auth.api.claudeBillingUnlinkCustomer({
        body: { referenceId: link.referenceId },
      });
      unlinked = r.status === "unlinked";
    } catch (err) {
      console.warn("sweep: unlink failed", {
        referenceId: link.referenceId,
        ageMinutes: Math.floor((now - new Date(link.createdAt).getTime()) / 60_000),
        code: errorCode(err),
      });
      return { deleted: false, unlinked };
    }
  }
  await ctx.adapter.delete({
    model: "claudeBillingLink",
    where: [{ field: "id", value: link.id }],
  });
  return { deleted: true, unlinked };
}

export async function sweep(auth: DemoAuth, now: number): Promise<SweepResult> {
  const ctx = await auth.$context;
  const result: SweepResult = { deletedGuests: 0, unlinked: 0, pendingUnlinks: 0, errors: 0 };
  const attempt = async (what: string, fn: () => Promise<unknown>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      result.errors++;
      console.error(`sweep: ${what} failed`, err);
    }
  };
  const older = (ms: number) => new Date(now - ms);

  // Cheap cleanups first, so they run even if the guest pass cannot finish.
  await attempt("verification cleanup", () =>
    ctx.adapter.deleteMany({
      model: "verification",
      where: [{ field: "createdAt", operator: "lt", value: older(VERIFICATION_TTL_MS) }],
    }),
  );
  await attempt("guest-IP cleanup", () =>
    ctx.adapter.deleteMany({
      model: "demoGuestIp",
      where: [{ field: "createdAt", operator: "lt", value: older(GUEST_IP_TTL_MS) }],
    }),
  );
  await attempt("rate-limit cleanup", () =>
    ctx.adapter.deleteMany({
      model: "rateLimit",
      where: [{ field: "lastRequest", operator: "lt", value: now - RATE_LIMIT_TTL_MS }],
    }),
  );

  // Link rows that already failed this run: counted, not retried until next run.
  const failed = new Set<string>();
  const cutoff = older(GUEST_LIFETIME_MS);

  const guests = await ctx.adapter.findMany<{ id: string }>({
    model: "user",
    limit: BATCH,
    where: [{ field: "createdAt", operator: "lt", value: cutoff }],
    sortBy: { field: "createdAt", direction: "asc" },
  });
  for (const { id } of guests) {
    await attempt("guest", async () => {
      const link = await ctx.adapter.findOne<Link>({
        model: "claudeBillingLink",
        where: [{ field: "referenceId", value: id }],
      });
      if (link) {
        const r = await unlinkAndDelete(auth, ctx, link, now);
        if (r.unlinked) result.unlinked++;
        if (!r.deleted) failed.add(link.id);
      }
      // No visitor keeps access, whatever happened at Anthropic. Children first.
      for (const model of ["session", "account", "demoUsage"]) {
        await ctx.adapter.deleteMany({ model, where: [{ field: "userId", value: id }] });
      }
      await ctx.adapter.delete({ model: "user", where: [{ field: "id", value: id }] });
      result.deletedGuests++;
    });
  }

  // Orphans: link rows whose guest is gone (an earlier unlink failed). Retry.
  // Only links older than 30 minutes are scanned (their guest is past its
  // lifetime too); a younger orphan is picked up once it ages past the cutoff.
  const links = await ctx.adapter.findMany<Link>({
    model: "claudeBillingLink",
    limit: BATCH,
    where: [{ field: "createdAt", operator: "lt", value: cutoff }],
    sortBy: { field: "createdAt", direction: "asc" },
  });
  result.pendingUnlinks += failed.size;
  for (const link of links) {
    if (failed.has(link.id)) continue;
    await attempt("orphan link", async () => {
      const user = await ctx.adapter.findOne({
        model: "user",
        where: [{ field: "id", value: link.referenceId }],
      });
      if (user) return;
      const r = await unlinkAndDelete(auth, ctx, link, now);
      if (r.unlinked) result.unlinked++;
      if (!r.deleted) result.pendingUnlinks++;
    });
  }

  return result;
}
