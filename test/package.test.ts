import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const sdk = JSON.parse(
  readFileSync(new URL("../node_modules/@anthropic-ai/sdk/package.json", import.meta.url), "utf8"),
);

describe("package", () => {
  it("peer @anthropic-ai/sdk is limited to the 1.x versions with middleware that is never retried (>= 1.18.0)", () => {
    expect(pkg.peerDependencies["@anthropic-ai/sdk"]).toBe(">=1.18.0 <2");
    expect(pkg.peerDependenciesMeta["@anthropic-ai/sdk"]).toEqual({ optional: true });
    // The version tested here is inside that range.
    const [major, minor] = String(sdk.version).split(".").map(Number);
    expect(major).toBe(1);
    expect(minor).toBeGreaterThanOrEqual(18);
  });

  it("peer @better-auth/core (for the plugin registry augmentation) has the same range as better-auth", () => {
    expect(pkg.peerDependencies["@better-auth/core"]).toBe(pkg.peerDependencies["better-auth"]);
  });
});
