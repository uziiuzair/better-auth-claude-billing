/**
 * `better-auth-claude-billing/client`: `authClient.claudeBilling.*`.
 *
 * Endpoints (types inferred from the server plugin): `link`, `status`,
 * `unlink`, `accessToken`. `link` also sends the browser to Anthropic's
 * approval page unless `disableRedirect: true`.
 */
import type { BetterAuthClientPlugin } from "better-auth/client";
import type { claudeBilling } from "./index";

interface LinkInput {
  callbackURL: string;
  errorCallbackURL?: string;
  /** Organization customers only. */
  referenceId?: string;
  /** Return `{ url }` instead of navigating to it. */
  disableRedirect?: boolean;
  // biome-ignore lint/suspicious/noExplicitAny: Better Auth's per-call fetch options
  fetchOptions?: any;
}

export const claudeBillingClient = () =>
  ({
    id: "claudeBilling",
    $InferServerPlugin: {} as ReturnType<typeof claudeBilling>,
    pathMethods: {
      "/claude-billing/link": "POST",
      "/claude-billing/status": "GET",
      "/claude-billing/unlink": "POST",
      "/claude-billing/access-token": "POST",
    },
    getActions: ($fetch) => ({
      claudeBilling: {
        link: async ({ disableRedirect, fetchOptions, ...body }: LinkInput) => {
          const res = await $fetch<{ url: string }>("/claude-billing/link", {
            ...fetchOptions,
            method: "POST",
            body,
          });
          if (!disableRedirect && !res.error && res.data?.url && typeof window !== "undefined") {
            window.location.href = res.data.url;
          }
          return res;
        },
      },
    }),
  }) satisfies BetterAuthClientPlugin;
