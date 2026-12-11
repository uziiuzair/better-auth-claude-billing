/**
 * `POST /demo/message`: one billed `/v1/messages` call for the session's
 * guest, through the package's `createBilledAnthropic`, plus what was sent.
 *
 * The cap is reserved before the call with one guarded atomic increment
 * (`count < 10`), so concurrent sends cannot overshoot it, and refunded if
 * the call fails.
 */
import { APIError as AnthropicAPIError } from "@anthropic-ai/sdk";
import { isAPIError } from "better-auth/api";
import {
  CLAUDE_BILLING_ERROR_CODES,
  type ClaudeBillingErrorCode,
} from "better-auth-claude-billing";
import { createBilledAnthropic } from "better-auth-claude-billing/anthropic";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { DemoAuth } from "./auth";
import type { Deps } from "./env";
import { capturingFetch } from "./inspector";

export const MESSAGE_CAP = 10;
export const MAX_PROMPT = 500;
export const MODEL = "claude-haiku-4-5";
export const MAX_TOKENS = 300;
const USAGE = "demoUsage";

type ErrorBody = { error: { code: string; message: string } };
type Failure = { status: ContentfulStatusCode; body: ErrorBody };

const fail = (status: number, code: string, message: string): Failure => ({
  status: status as ContentfulStatusCode,
  body: { error: { code, message } },
});

/** Anthropic's `error.details.error_code` for billing refusals → the package's codes. */
const BILLING_ERRORS: Record<string, { code: ClaudeBillingErrorCode; status: number }> = {
  user_profile_billing_not_authorized: { code: "BILLING_NOT_AUTHORIZED", status: 403 },
  user_profile_not_billable: { code: "NOT_BILLABLE", status: 402 },
  linked_organization_spend_limit_reached: { code: "SPEND_LIMIT_REACHED", status: 402 },
};

function packageError(code: ClaudeBillingErrorCode, status: number): Failure {
  return fail(status, code, CLAUDE_BILLING_ERROR_CODES[code].message);
}

/** A `ClaudeBillingError` (by shape: the package's entry points bundle separately). */
function asBillingError(err: unknown): { code: string; status: number; message: string } | null {
  const e = err as { name?: unknown; code?: unknown; status?: unknown; message?: unknown } | null;
  if (
    e?.name === "ClaudeBillingError" &&
    typeof e.code === "string" &&
    typeof e.status === "number"
  )
    return { code: e.code, status: e.status, message: String(e.message) };
  return null;
}

/** Any error from creating the client or calling Anthropic → `{ error: { code, message } }`. */
export function toFailure(err: unknown): Failure {
  const billing = asBillingError(err) ?? asBillingError((err as { cause?: unknown })?.cause);
  if (billing) return fail(billing.status, billing.code, billing.message);
  if (isAPIError(err)) {
    const body = (err.body ?? {}) as { code?: unknown; message?: unknown };
    return fail(
      err.statusCode,
      typeof body.code === "string" ? body.code : String(err.status),
      typeof body.message === "string" ? body.message : err.message,
    );
  }
  if (err instanceof AnthropicAPIError) {
    const details = (err.error as { error?: { details?: { error_code?: unknown } } } | undefined)
      ?.error?.details;
    const mapped =
      typeof details?.error_code === "string" ? BILLING_ERRORS[details.error_code] : undefined;
    if (mapped) return packageError(mapped.code, mapped.status);
    if (err.status === undefined || err.status === 429 || err.status >= 500)
      return packageError("ANTHROPIC_UNAVAILABLE", 503);
    return fail(502, "ANTHROPIC_ERROR", `Claude refused the request (HTTP ${err.status})`);
  }
  return fail(500, "INTERNAL", "Something went wrong");
}

type UsageRow = { id: string; count: number };

async function usageAdapter(auth: DemoAuth) {
  return (await auth.$context).adapter;
}

/** Takes one of the guest's messages; the new count, or null when none are left. */
async function reserve(auth: DemoAuth, userId: string): Promise<number | null> {
  const adapter = await usageAdapter(auth);
  const take = () =>
    adapter.incrementOne<UsageRow>({
      model: USAGE,
      where: [
        { field: "userId", value: userId },
        { field: "count", operator: "lt", value: MESSAGE_CAP },
      ],
      increment: { count: 1 },
      set: { updatedAt: new Date() },
    });
  const taken = await take();
  if (taken) return taken.count;
  const existing = await adapter.findOne<UsageRow>({
    model: USAGE,
    where: [{ field: "userId", value: userId }],
  });
  if (existing) return null;
  try {
    await adapter.create({
      model: USAGE,
      data: { userId, count: 0, updatedAt: new Date() },
    });
  } catch {
    // A concurrent first send created it (userId is unique).
  }
  return (await take())?.count ?? null;
}

/** Gives the message back. Never throws: it runs on the error path, which must keep its answer. */
async function refund(auth: DemoAuth, userId: string): Promise<void> {
  try {
    const adapter = await usageAdapter(auth);
    await adapter.incrementOne({
      model: USAGE,
      where: [
        { field: "userId", value: userId },
        { field: "count", operator: "gt", value: 0 },
      ],
      increment: { count: -1 },
      set: { updatedAt: new Date() },
    });
  } catch (err) {
    console.error("demo: refund failed", err);
  }
}

export function messageRoutes(auth: DemoAuth, deps: Deps) {
  const app = new Hono();

  app.post("/message", async (c) => {
    const headers = c.req.raw.headers;
    const session = await auth.api.getSession({ headers });
    if (!session) return c.json(fail(401, "NO_SESSION", "Start the demo first").body, 401);

    const input = (await c.req.json().catch(() => null)) as { prompt?: unknown } | null;
    const raw = typeof input?.prompt === "string" ? input.prompt : "";
    const prompt = raw.trim();
    if (!prompt || prompt.length > MAX_PROMPT) {
      return c.json(
        fail(400, "BAD_PROMPT", `Write a prompt of 1 to ${MAX_PROMPT} characters`).body,
        400,
      );
    }

    const capture = capturingFetch(deps.fetch ?? fetch);
    let anthropic: Awaited<ReturnType<typeof createBilledAnthropic>>;
    try {
      // Checks the link first: an unlinked guest gets NOT_LINKED and spends nothing.
      anthropic = await createBilledAnthropic(
        auth,
        { headers },
        { client: { fetch: capture.fetch, maxRetries: 0 } },
      );
    } catch (err) {
      const f = toFailure(err);
      return c.json(f.body, f.status);
    }

    const userId = session.user.id;
    const count = await reserve(auth, userId);
    if (count === null) {
      return c.json(
        fail(429, "OUT_OF_MESSAGES", `This guest has used all ${MESSAGE_CAP} messages`).body,
        429,
      );
    }

    try {
      const res = await anthropic.messages.create({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        messages: [{ role: "user", content: prompt }],
      });
      const reply = res.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("")
        .trim();
      return c.json({
        reply,
        usage: { input_tokens: res.usage.input_tokens, output_tokens: res.usage.output_tokens },
        inspector: capture.last() ?? null,
        messagesLeft: Math.max(0, MESSAGE_CAP - count),
      });
    } catch (err) {
      // A failed call does not count against the guest.
      await refund(auth, userId);
      const f = toFailure(err);
      return c.json(f.body, f.status);
    }
  });

  return app;
}
