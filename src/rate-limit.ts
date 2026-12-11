import type { BetterAuthPlugin } from "better-auth";
import type { ResolvedOptions } from "./options";

type Rule = NonNullable<BetterAuthPlugin["rateLimit"]>[number];

/** The plugin's rules for Better Auth's rate limiter (paths are relative to `basePath`). */
export function rateLimitRules(opts: ResolvedOptions): Rule[] {
  if (opts.rateLimit === false) return [];
  const { link, status, accessToken } = opts.rateLimit;
  const exact = (path: string, rule: { window: number; max: number }): Rule => ({
    pathMatcher: (p) => p === path,
    window: rule.window,
    max: rule.max,
  });
  return [
    // Each call sends a pushed authorization request to Anthropic.
    exact("/claude-billing/link", link),
    // The limiter sees only the path, so this covers plain reads and `refresh` alike.
    exact("/claude-billing/status", status),
    exact("/claude-billing/access-token", accessToken),
  ];
}
