import type { BetterAuthPlugin } from "better-auth";

/** Demo-only tables. No endpoints: Better Auth just creates and migrates them. */
export function demoPlugin() {
  return {
    id: "demo",
    schema: {
      /** Messages a guest has sent (cap: 10). */
      demoUsage: {
        fields: {
          userId: {
            type: "string",
            required: true,
            unique: true,
            references: { model: "user", field: "id", onDelete: "cascade" },
          },
          count: { type: "number", required: true, defaultValue: 0 },
          updatedAt: { type: "date", required: true },
        },
      },
      /** Guest creations per hashed IP (limit: 5 an hour). */
      demoGuestIp: {
        fields: {
          ipHash: { type: "string", required: true },
          createdAt: { type: "date", required: true },
        },
      },
    },
  } satisfies BetterAuthPlugin;
}
