import { SignJWT } from "jose";
import type { ResolvedOptions } from "../options";
import { getSigningKey, type IdentityCtx } from "./keys";

/** Assertion lifetime in seconds. */
export const ASSERTION_TTL_S = 300;

/** `${baseURL}/claude-billing`; Better Auth's `baseURL` already includes `basePath`. */
export function issuerUrl(ctx: { context: { baseURL: string } }): string {
  return `${ctx.context.baseURL.replace(/\/+$/, "")}/claude-billing`;
}

/**
 * A short-lived JWT for `audience` (client assertion or federation assertion).
 * Built-in identity signs with the active key; custom identity delegates to
 * `identity.getAssertion`.
 */
export async function signAssertion(
  ctx: IdentityCtx,
  opts: ResolvedOptions,
  audience: string,
): Promise<string> {
  if (opts.identity.type === "custom") return opts.identity.getAssertion({ audience });
  const { kid, privateKey, alg } = await getSigningKey(ctx, opts);
  const iat = Math.floor(opts._now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg, kid, typ: "JWT" })
    .setIssuer(issuerUrl(ctx))
    .setSubject(opts.identity.subject ?? "better-auth-claude-billing")
    .setAudience(audience)
    .setIssuedAt(iat)
    .setExpirationTime(iat + ASSERTION_TTL_S)
    .setJti(crypto.randomUUID())
    .sign(privateKey);
}
