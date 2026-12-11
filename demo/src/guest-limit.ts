/**
 * At most 5 guests per IP an hour, on top of Better Auth's own rate limit.
 * Only a keyed SHA-256 (HMAC with BETTER_AUTH_SECRET) of the IP is stored.
 */
import { APIError, createAuthMiddleware } from "better-auth/api";

export const GUESTS_PER_IP = 5;
export const GUEST_IP_WINDOW_MS = 60 * 60_000;
const MODEL = "demoGuestIp";

async function hashIp(secret: string, ip: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(ip)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Cloudflare sets cf-connecting-ip and overwrites any client value; nothing else is trusted. */
function clientIp(headers: Headers | undefined): string {
  return headers?.get("cf-connecting-ip")?.trim() || "unknown";
}

/** A `hooks.before` middleware for `/sign-in/anonymous`. */
export function guestLimit(secret: string, now: () => number = Date.now) {
  return createAuthMiddleware(async (ctx) => {
    if (ctx.path !== "/sign-in/anonymous") return;
    const ipHash = await hashIp(secret, clientIp(ctx.headers));
    const at = now();
    // Insert first, then count (our row included): concurrent sign-ins can
    // only over-refuse, never let a sixth guest through.
    const row = await ctx.context.adapter.create<{ id: string }>({
      model: MODEL,
      data: { ipHash, createdAt: new Date(at) },
    });
    const recent = await ctx.context.adapter.count({
      model: MODEL,
      where: [
        { field: "ipHash", value: ipHash },
        { field: "createdAt", operator: "gt", value: new Date(at - GUEST_IP_WINDOW_MS) },
      ],
    });
    if (recent > GUESTS_PER_IP) {
      await ctx.context.adapter.delete({ model: MODEL, where: [{ field: "id", value: row.id }] });
      throw new APIError("TOO_MANY_REQUESTS", {
        code: "TOO_MANY_GUESTS",
        message: "Too many demo guests from this network; try again in an hour",
      });
    }
  });
}
