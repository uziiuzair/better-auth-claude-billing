/**
 * The 30-minute sweep (Cron Trigger). Per guest, not a global wipe: only users
 * older than 30 minutes go, so a fresh guest is never swept mid-OAuth or
 * mid-chat. Each guest's Anthropic link is unlinked first; when that fails
 * only the link row is kept, and later sweeps retry it as an orphan.
 * `claudeBillingKey` (the signing keys) is never touched.
 */
import { GUEST_LIFETIME_MS } from "./app";
import type { DemoAuth } from "./auth";

const VERIFICATION_TTL_MS = 30 * 60_000;
const GUEST_IP_TTL_MS = 60 * 60_000;
/** Rows per pass (the adapter's default is 100). Any excess waits for the next run. */
const BATCH = 500;

export interface SweepResult {
  deletedGuests: number;
  unlinked: number;
  pendingUnlinks: number;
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
 * Unlinks the link's customer at Anthropic when needed, then deletes the row.
 * Returns whether the row is gone; on failure it is kept and logged.
 */
async function unlinkAndDelete(
  auth: DemoAuth,
  ctx: Ctx,
  link: Link,
  now: number,
): Promise<{ deleted: boolean; unlinked: boolean }> {
  let unlinked = false;
  if (link.userProfileId && link.status !== "unlinked") {
    try {
      await auth.api.claudeBillingUnlinkCustomer({ body: { referenceId: link.referenceId } });
      unlinked = true;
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
  let unlinked = 0;
  let pendingUnlinks = 0;
  // Link rows that already failed this run: counted, not retried until next run.
  const failed = new Set<string>();

  const guests = await ctx.adapter.findMany<{ id: string }>({
    model: "user",
    limit: BATCH,
    where: [{ field: "createdAt", operator: "lt", value: new Date(now - GUEST_LIFETIME_MS) }],
  });
  for (const { id } of guests) {
    const link = await ctx.adapter.findOne<Link>({
      model: "claudeBillingLink",
      where: [{ field: "referenceId", value: id }],
    });
    if (link) {
      const r = await unlinkAndDelete(auth, ctx, link, now);
      if (r.unlinked) unlinked++;
      if (!r.deleted) failed.add(link.id);
    }
    // No visitor keeps access, whatever happened at Anthropic. Children first.
    for (const model of ["session", "account", "demoUsage"]) {
      await ctx.adapter.deleteMany({ model, where: [{ field: "userId", value: id }] });
    }
    await ctx.adapter.delete({ model: "user", where: [{ field: "id", value: id }] });
  }

  // Orphans: link rows whose guest is gone (an earlier unlink failed). Retry.
  const links = await ctx.adapter.findMany<Link>({ model: "claudeBillingLink", limit: BATCH });
  for (const link of links) {
    if (failed.has(link.id)) {
      pendingUnlinks++;
      continue;
    }
    const user = await ctx.adapter.findOne({
      model: "user",
      where: [{ field: "id", value: link.referenceId }],
    });
    if (user) continue;
    const r = await unlinkAndDelete(auth, ctx, link, now);
    if (r.unlinked) unlinked++;
    if (!r.deleted) pendingUnlinks++;
  }

  await ctx.adapter.deleteMany({
    model: "verification",
    where: [{ field: "createdAt", operator: "lt", value: new Date(now - VERIFICATION_TTL_MS) }],
  });
  await ctx.adapter.deleteMany({
    model: "demoGuestIp",
    where: [{ field: "createdAt", operator: "lt", value: new Date(now - GUEST_IP_TTL_MS) }],
  });

  return { deletedGuests: guests.length, unlinked, pendingUnlinks };
}
