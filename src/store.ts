/**
 * Reads and writes of `claudeBillingLink` rows (one per customer).
 *
 * Tokens are written encrypted with `symmetricEncrypt` (key = Better Auth's
 * secret) and only in token mode; callers pass plaintext.
 */
import type { AuthContext } from "better-auth";
import { symmetricEncrypt } from "better-auth/crypto";
import type { AnthropicCtx } from "./anthropic/http";
import { createUserProfile } from "./anthropic/operator";
import type { ResolvedOptions } from "./options";

export const LINK_MODEL = "claudeBillingLink";

export type LinkStatus = "not_linked" | "linked" | "unlinked" | "needs_relink" | "suspended";
export type ReferenceType = "user" | "organization";

/** A `claudeBillingLink` row. Token fields hold ciphertext. */
export interface LinkRow {
  id: string;
  referenceId: string;
  referenceType: ReferenceType;
  userProfileId: string;
  connectionId?: string | null;
  status: LinkStatus;
  linkedByUserId?: string | null;
  linkedAt?: Date | null;
  unlinkedAt?: Date | null;
  unlinkReason?: string | null;
  refreshToken?: string | null;
  refreshTokenExpiresAt?: Date | null;
  accessToken?: string | null;
  accessTokenExpiresAt?: Date | null;
  refreshLockUntil: Date;
  createdAt: Date;
  updatedAt: Date;
}

/** The customer a link row belongs to (from `resolveCustomer`). */
export interface Customer {
  referenceId: string;
  referenceType: ReferenceType;
  userId: string;
}

/** Plaintext tokens to store (encrypted on write). */
export interface TokenWrite {
  refreshToken?: string | null;
  refreshTokenExpiresAt?: Date | null;
  accessToken?: string | null;
  accessTokenExpiresAt?: Date | null;
}

export interface StoreCtx {
  context: Pick<AuthContext, "secret"> & {
    adapter: Pick<AuthContext["adapter"], "findOne" | "create" | "update" | "updateMany">;
  };
}

export function findLink(ctx: StoreCtx, referenceId: string): Promise<LinkRow | null> {
  return ctx.context.adapter.findOne<LinkRow>({
    model: LINK_MODEL,
    where: [{ field: "referenceId", value: referenceId }],
  });
}

/** In-flight `ensureLinkRow` calls, per plugin instance and referenceId. */
const ensuring = new WeakMap<ResolvedOptions, Map<string, Promise<LinkRow>>>();

/**
 * The customer's link row, creating the Anthropic user profile and the row
 * only when no row exists. Concurrent callers converge: in-process ones share
 * one promise; across processes the unique `referenceId` rejects the loser,
 * which re-reads the winner's row (its own fresh profile is then unused).
 */
export function ensureLinkRow(
  ctx: StoreCtx & AnthropicCtx,
  opts: ResolvedOptions,
  customer: Customer,
  profileName: string,
): Promise<LinkRow> {
  let perInstance = ensuring.get(opts);
  if (!perInstance) {
    perInstance = new Map();
    ensuring.set(opts, perInstance);
  }
  const map = perInstance;
  const pending = map.get(customer.referenceId);
  if (pending) return pending;
  const p = createIfMissing(ctx, opts, customer, profileName).finally(() =>
    map.delete(customer.referenceId),
  );
  map.set(customer.referenceId, p);
  return p;
}

async function createIfMissing(
  ctx: StoreCtx & AnthropicCtx,
  opts: ResolvedOptions,
  customer: Customer,
  profileName: string,
): Promise<LinkRow> {
  const existing = await findLink(ctx, customer.referenceId);
  if (existing) return existing;
  const profile = await createUserProfile(ctx, opts, {
    name: profileName,
    referenceId: customer.referenceId,
  });
  try {
    return await ctx.context.adapter.create<
      Pick<LinkRow, "referenceId" | "referenceType" | "userProfileId" | "status">,
      LinkRow
    >({
      model: LINK_MODEL,
      data: {
        referenceId: customer.referenceId,
        referenceType: customer.referenceType,
        userProfileId: profile.id,
        status: "not_linked",
      },
    });
  } catch (err) {
    const winner = await findLink(ctx, customer.referenceId);
    if (winner) return winner;
    throw err;
  }
}

async function encryptTokens(ctx: StoreCtx, t: TokenWrite): Promise<Partial<LinkRow>> {
  const enc = (v: string | null | undefined) =>
    v ? symmetricEncrypt({ key: ctx.context.secret, data: v }) : Promise.resolve(v);
  const out: Partial<LinkRow> = {};
  if (t.refreshToken !== undefined) out.refreshToken = await enc(t.refreshToken);
  if (t.refreshTokenExpiresAt !== undefined) out.refreshTokenExpiresAt = t.refreshTokenExpiresAt;
  if (t.accessToken !== undefined) out.accessToken = await enc(t.accessToken);
  if (t.accessTokenExpiresAt !== undefined) out.accessTokenExpiresAt = t.accessTokenExpiresAt;
  return out;
}

async function updateRow(ctx: StoreCtx, id: string, update: Partial<LinkRow>) {
  return ctx.context.adapter.update<LinkRow>({
    model: LINK_MODEL,
    where: [{ field: "id", value: id }],
    update,
  });
}

/**
 * Atomically set status `linked` with the new connection, only if the row is
 * not already linked. Returns `false` when another callback won the race.
 * Tokens are stored only when given (token mode); otherwise they are cleared.
 */
export async function markLinked(
  ctx: StoreCtx,
  id: string,
  data: {
    connectionId: string | null;
    linkedByUserId: string;
    linkedAt: Date;
    tokens?: TokenWrite;
  },
): Promise<boolean> {
  const tokens = await encryptTokens(
    ctx,
    data.tokens ?? {
      refreshToken: null,
      refreshTokenExpiresAt: null,
      accessToken: null,
      accessTokenExpiresAt: null,
    },
  );
  const count = await ctx.context.adapter.updateMany({
    model: LINK_MODEL,
    where: [
      { field: "id", value: id },
      { field: "status", operator: "ne", value: "linked" },
    ],
    update: {
      status: "linked",
      connectionId: data.connectionId,
      linkedByUserId: data.linkedByUserId,
      linkedAt: data.linkedAt,
      unlinkedAt: null,
      unlinkReason: null,
      refreshLockUntil: new Date(0),
      updatedAt: new Date(),
      ...tokens,
    },
  });
  return count === 1;
}

function unlinkedFields(
  reason: string,
  opts: { status?: Exclude<LinkStatus, "linked">; at?: Date },
): Partial<LinkRow> {
  return {
    status: opts.status ?? "unlinked",
    unlinkReason: reason,
    unlinkedAt: opts.at ?? new Date(),
    connectionId: null,
    refreshToken: null,
    refreshTokenExpiresAt: null,
    accessToken: null,
    accessTokenExpiresAt: null,
  };
}

/** Status `unlinked` (or another not-linked status) with a reason; clears tokens. */
export function markUnlinked(
  ctx: StoreCtx,
  id: string,
  reason: string,
  opts: { status?: Exclude<LinkStatus, "linked">; at?: Date } = {},
): Promise<LinkRow | null> {
  return updateRow(ctx, id, unlinkedFields(reason, opts));
}

/**
 * Like `markUnlinked`, but only if the row is still `linked`. Returns `true`
 * for the one caller that made the transition (so a hook fires once).
 */
export async function transitionUnlinked(
  ctx: StoreCtx,
  id: string,
  reason: string,
  opts: { status?: Exclude<LinkStatus, "linked">; at?: Date } = {},
): Promise<boolean> {
  const count = await ctx.context.adapter.updateMany({
    model: LINK_MODEL,
    where: [
      { field: "id", value: id },
      { field: "status", value: "linked" },
    ],
    update: { ...unlinkedFields(reason, opts), updatedAt: new Date() },
  });
  return count === 1;
}

/** Status `linked` for a row Anthropic reports as connected (no connection id known). */
export async function reconcileLinked(ctx: StoreCtx, id: string, at: Date): Promise<boolean> {
  const count = await ctx.context.adapter.updateMany({
    model: LINK_MODEL,
    where: [
      { field: "id", value: id },
      { field: "status", operator: "in", value: ["not_linked", "unlinked"] },
    ],
    update: {
      status: "linked",
      linkedAt: at,
      unlinkedAt: null,
      unlinkReason: null,
      updatedAt: new Date(),
    },
  });
  return count === 1;
}

/** Write new tokens (encrypted) and any extra fields, e.g. `refreshLockUntil`. */
export async function updateTokens(
  ctx: StoreCtx,
  id: string,
  tokens: TokenWrite,
  extra: Partial<Pick<LinkRow, "refreshLockUntil">> = {},
): Promise<LinkRow | null> {
  return updateRow(ctx, id, { ...(await encryptTokens(ctx, tokens)), ...extra });
}
