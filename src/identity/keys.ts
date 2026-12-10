import type { AuthContext } from "better-auth";
import { exportJWK, generateKeyPair, importJWK, type JWK } from "jose";
import { decryptSecret, encryptSecret, type SecretCtx } from "../crypto";
import { ClaudeBillingError } from "../errors";
import type { ResolvedOptions } from "../options";

/** A key is published this long before it may sign (Anthropic's pre-publish rule). */
export const KEY_ACTIVATION_DELAY_MS = 15 * 60_000;
/** A retired key stays in the JWKS this long after `retiredAt`. */
export const RETIRED_KEY_GRACE_MS = 2 * 60 * 60_000;

const MODEL = "claudeBillingKey";
/** Enough to cover every key that can still be in the JWKS. */
const MAX_KEYS_READ = 100;

/** The slice of a Better Auth endpoint context the identity code needs. */
export interface IdentityCtx {
  context: SecretCtx["context"] &
    Pick<AuthContext, "baseURL"> & {
      adapter: Pick<AuthContext["adapter"], "findMany" | "create" | "update">;
    };
}

export type KeyAlgorithm = "ES256" | "RS256";

export interface PublicJwk extends JWK {
  kid: string;
  alg: KeyAlgorithm;
  use: "sig";
}

export interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  alg: KeyAlgorithm;
}

interface KeyRow {
  id: string;
  publicKey: string;
  privateKey: string;
  alg: string;
  publishedAt: Date;
  activeFrom: Date;
  retiredAt: Date | null;
}

const ms = (d: Date | string | number | null | undefined) =>
  d === null || d === undefined ? null : new Date(d).getTime();

function algorithmOf(opts: ResolvedOptions): KeyAlgorithm {
  return opts.identity.type === "builtin" ? (opts.identity.keyAlgorithm ?? "ES256") : "ES256";
}

async function listKeys(ctx: IdentityCtx): Promise<KeyRow[]> {
  return ctx.context.adapter.findMany<KeyRow>({
    model: MODEL,
    sortBy: { field: "publishedAt", direction: "desc" },
    limit: MAX_KEYS_READ,
  });
}

/** Not retired as of `now` (it may still be waiting for `activeFrom`). */
const isLive = (k: KeyRow, now: number) => {
  const retired = ms(k.retiredAt);
  return retired === null || retired > now;
};

async function createKey(ctx: IdentityCtx, opts: ResolvedOptions, now: number): Promise<KeyRow> {
  const alg = algorithmOf(opts);
  const pair = await generateKeyPair(alg, { extractable: true, modulusLength: 2048 });
  const [publicJwk, privateJwk] = await Promise.all([
    exportJWK(pair.publicKey),
    exportJWK(pair.privateKey),
  ]);
  const privateKey = await encryptSecret(ctx, JSON.stringify(privateJwk));
  return ctx.context.adapter.create<Omit<KeyRow, "id">, KeyRow>({
    model: MODEL,
    data: {
      publicKey: JSON.stringify(publicJwk),
      privateKey,
      alg,
      publishedAt: new Date(now),
      activeFrom: new Date(now + KEY_ACTIVATION_DELAY_MS),
      retiredAt: null,
    },
  });
}

/**
 * In-flight key creation per database adapter, so concurrent first calls in
 * one process create a single key. Across processes two keys can still be
 * created; both are published and valid, which is harmless.
 */
const pending = new WeakMap<object, Promise<void>>();

/** Create a key if there is no live (unretired) key. */
export function ensureKey(ctx: IdentityCtx, opts: ResolvedOptions): Promise<void> {
  const lockKey = ctx.context.adapter as object;
  const inFlight = pending.get(lockKey);
  if (inFlight) return inFlight;
  const p = (async () => {
    const now = opts._now();
    const keys = await listKeys(ctx);
    if (!keys.some((k) => isLive(k, now))) await createKey(ctx, opts, now);
  })().finally(() => pending.delete(lockKey));
  pending.set(lockKey, p);
  return p;
}

function toPublicJwk(k: KeyRow): PublicJwk {
  const { d: _d, ...jwk } = JSON.parse(k.publicKey) as JWK;
  return { ...jwk, kid: k.id, alg: k.alg as KeyAlgorithm, use: "sig" };
}

/** Keys that are live, or retired less than 2 h ago. Newest first. */
export async function getJwks(
  ctx: IdentityCtx,
  opts: ResolvedOptions,
): Promise<{ keys: PublicJwk[] }> {
  await ensureKey(ctx, opts);
  const now = opts._now();
  const keys = (await listKeys(ctx)).filter((k) => {
    const retired = ms(k.retiredAt);
    return retired === null || retired + RETIRED_KEY_GRACE_MS > now;
  });
  return { keys: keys.map(toPublicJwk) };
}

/** Earliest time any live key can sign (in the past if one already can). */
export async function getActiveFrom(ctx: IdentityCtx, opts: ResolvedOptions): Promise<Date> {
  const now = opts._now();
  const live = (await listKeys(ctx)).filter((k) => isLive(k, now));
  const times = live.map((k) => ms(k.activeFrom) as number);
  return new Date(times.length ? Math.min(...times) : now + KEY_ACTIVATION_DELAY_MS);
}

/**
 * The newest key with `activeFrom <= now` that is not retired. Throws
 * ANTHROPIC_CONFIG_ERROR when no key is usable yet.
 */
export async function getSigningKey(ctx: IdentityCtx, opts: ResolvedOptions): Promise<SigningKey> {
  await ensureKey(ctx, opts);
  const now = opts._now();
  const usable = (await listKeys(ctx))
    .filter((k) => isLive(k, now) && (ms(k.activeFrom) as number) <= now)
    .sort((a, b) => (ms(b.activeFrom) as number) - (ms(a.activeFrom) as number));
  const key = usable[0];
  if (!key) {
    throw new ClaudeBillingError("ANTHROPIC_CONFIG_ERROR", {
      message:
        "No active Claude billing signing key. Run auth.api.claudeBillingSetup(), register " +
        "the issuer with Anthropic, and wait 15 min for the new key to become active.",
    });
  }
  let jwk: JWK;
  try {
    jwk = JSON.parse(await decryptSecret(ctx, key.privateKey));
  } catch {
    // Deliberately no `cause`: never surface key material.
    throw new ClaudeBillingError("ANTHROPIC_CONFIG_ERROR", {
      message:
        "Could not decrypt the Claude billing signing key. Was the Better Auth secret changed " +
        "(with `secrets`, keep the old version listed)? " +
        "Run auth.api.claudeBillingRotateKey() and wait 15 min.",
    });
  }
  const alg = key.alg as KeyAlgorithm;
  const privateKey = (await importJWK(jwk, alg)) as CryptoKey;
  return { kid: key.id, privateKey, alg };
}

/**
 * Publish a new key active in 15 min; every currently unretired key retires
 * when the new one becomes active. Returns the new key's `activeFrom`.
 */
export async function rotateKey(ctx: IdentityCtx, opts: ResolvedOptions): Promise<Date> {
  const now = opts._now();
  const previous = (await listKeys(ctx)).filter((k) => !k.retiredAt);
  const created = await createKey(ctx, opts, now);
  const activeFrom = new Date(ms(created.activeFrom) as number);
  for (const k of previous) {
    await ctx.context.adapter.update({
      model: MODEL,
      where: [{ field: "id", value: k.id }],
      update: { retiredAt: activeFrom },
    });
  }
  return activeFrom;
}
