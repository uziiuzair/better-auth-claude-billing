import { describe, expect, it } from "vitest";
import { capturingFetch, HIGHLIGHT, redactHeaders } from "../src/inspector";

describe("redactHeaders", () => {
  it("drops credentials in any case and masks the profile id", () => {
    const out = redactHeaders(
      new Headers({
        Authorization: "Bearer sk-op-secret",
        "X-Api-Key": "sk-ant-secret",
        cookie: "session=abc",
        "anthropic-user-profile-id": "uprof_0123456789abcdef",
        "anthropic-beta": "user-profiles-billing-2025",
        "content-type": "application/json",
      }),
    );
    expect(Object.keys(out).map((k) => k.toLowerCase())).not.toContain("authorization");
    expect(Object.keys(out).map((k) => k.toLowerCase())).not.toContain("x-api-key");
    expect(Object.keys(out).map((k) => k.toLowerCase())).not.toContain("cookie");
    expect(out["anthropic-user-profile-id"]).toBe("uprof_012…cdef");
    expect(out["anthropic-beta"]).toBe("user-profiles-billing-2025");
    expect(out["content-type"]).toBe("application/json");
    expect(JSON.stringify(out)).not.toContain("secret");
  });

  it("highlights the billing evidence", () => {
    expect(HIGHLIGHT).toEqual(["anthropic-user-profile-id", "anthropic-beta", "billing_policy"]);
  });
});

describe("capturingFetch", () => {
  it("records the last POST /v1/messages request, redacted, and passes it on", async () => {
    const seen: string[] = [];
    const inner = (async (url: string | URL | Request) => {
      seen.push(String(url));
      return new Response("{}");
    }) as typeof fetch;
    const cap = capturingFetch(inner);
    await cap.fetch("https://api.example/v1/models", { method: "GET" });
    expect(cap.last()).toBeUndefined();
    await cap.fetch("https://api.example/v1/messages", {
      method: "POST",
      headers: { authorization: "Bearer x", "anthropic-user-profile-id": "uprof_0123456789abcdef" },
      body: JSON.stringify({ model: "m", billing_policy: { bill_to: "user_profile" } }),
    });
    expect(seen).toHaveLength(2);
    const last = cap.last();
    expect(last?.method).toBe("POST");
    expect(last?.url).toBe("https://api.example/v1/messages");
    expect(last?.headers.authorization).toBeUndefined();
    expect(last?.body).toEqual({ model: "m", billing_policy: { bill_to: "user_profile" } });
    expect(last?.highlight).toEqual(HIGHLIGHT);
  });
});
