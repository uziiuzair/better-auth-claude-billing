import { createAuthEndpoint } from "better-auth/api";
import { ClaudeBillingError, withApiErrors } from "../errors";
import type { ResolvedOptions } from "../options";
import { issuerUrl } from "./assertion";
import { ensureKey, getActiveFrom, getJwks, rotateKey } from "./keys";

function requireBuiltin(opts: ResolvedOptions) {
  if (opts.identity.type !== "builtin") {
    throw new ClaudeBillingError("ANTHROPIC_CONFIG_ERROR", {
      message: "The built-in Claude billing issuer is disabled because identity.type is custom",
    });
  }
}

/**
 * Issuer endpoints. With custom identity the public ones are marked
 * SERVER_ONLY so they are not mounted on the HTTP router (404), and they throw
 * if called through `auth.api`. Keeping the keys stable keeps `auth.api` typed.
 */
export function identityEndpoints(opts: ResolvedOptions) {
  const publicMetadata = opts.identity.type === "builtin" ? {} : { SERVER_ONLY: true as const };
  const jwksUri = (ctx: { context: { baseURL: string } }) => `${issuerUrl(ctx)}/jwks`;

  return {
    claudeBillingJwks: createAuthEndpoint(
      "/claude-billing/jwks",
      { method: "GET", metadata: publicMetadata },
      withApiErrors(async (ctx) => {
        requireBuiltin(opts);
        return ctx.json(await getJwks(ctx, opts));
      }),
    ),
    claudeBillingOpenIdConfiguration: createAuthEndpoint(
      "/claude-billing/.well-known/openid-configuration",
      { method: "GET", metadata: publicMetadata },
      withApiErrors(async (ctx) => {
        requireBuiltin(opts);
        return ctx.json({ issuer: issuerUrl(ctx), jwks_uri: jwksUri(ctx) });
      }),
    ),
    /** Server-only: create the first key if none exists; returns what to register at Anthropic. */
    claudeBillingSetup: createAuthEndpoint.serverOnly(
      { method: "POST" },
      withApiErrors(async (ctx) => {
        requireBuiltin(opts);
        await ensureKey(ctx, opts);
        return ctx.json({
          issuer: issuerUrl(ctx),
          jwksUri: jwksUri(ctx),
          jwks: await getJwks(ctx, opts),
          activeFrom: await getActiveFrom(ctx, opts),
        });
      }),
    ),
    /** Server-only: publish a new key active in 15 min and retire the current one then. */
    claudeBillingRotateKey: createAuthEndpoint.serverOnly(
      { method: "POST" },
      withApiErrors(async (ctx) => {
        requireBuiltin(opts);
        const activeFrom = await rotateKey(ctx, opts);
        return ctx.json({
          issuer: issuerUrl(ctx),
          jwksUri: jwksUri(ctx),
          jwks: await getJwks(ctx, opts),
          activeFrom,
        });
      }),
    ),
  };
}
