import { describe, expect, expectTypeOf, it } from "vitest";
import type { claudeBilling } from "../src/index";
import { makeAuth } from "./helpers/instance";

// `expectTypeOf` is checked by `pnpm typecheck` (tsc covers test/); at run time it is a no-op.
describe("plugin registry", () => {
  it("ctx.context.getPlugin('claudeBilling') is typed as this plugin", async () => {
    const { auth } = await makeAuth();
    const ctx = await auth.$context;
    const plugin = ctx.getPlugin("claudeBilling");
    expectTypeOf(plugin).toEqualTypeOf<ReturnType<typeof claudeBilling> | null>();
    expectTypeOf(plugin).not.toBeAny();
    expect(plugin?.id).toBe("claudeBilling");
    expect(typeof plugin?.endpoints.claudeBillingLink).toBe("function");
  });
});
