import type { BetterAuthPluginDBSchema } from "better-auth";

export const claudeBillingSchema = {
  claudeBillingLink: {
    fields: {
      referenceId: { type: "string", required: true, unique: true },
      referenceType: { type: "string", required: true },
      userProfileId: { type: "string", required: true, unique: true },
      connectionId: { type: "string", required: false },
      status: { type: "string", required: true, defaultValue: "not_linked" },
      linkedByUserId: { type: "string", required: false },
      linkedAt: { type: "date", required: false },
      unlinkedAt: { type: "date", required: false },
      unlinkReason: { type: "string", required: false },
      refreshToken: { type: "string", required: false },
      refreshTokenExpiresAt: { type: "date", required: false },
      accessToken: { type: "string", required: false },
      accessTokenExpiresAt: { type: "date", required: false },
      refreshLockUntil: { type: "date", required: true, defaultValue: () => new Date(0) },
      /** Random nonce of the current lock holder; null when free. */
      refreshLockOwner: { type: "string", required: false },
      /** When the stored refresh token was first sent; null when never sent. */
      refreshFirstSentAt: { type: "date", required: false },
      /** How many times the stored refresh token has been sent (max 2). */
      refreshSends: { type: "number", required: false, defaultValue: 0 },
      createdAt: { type: "date", required: true, defaultValue: () => new Date() },
      updatedAt: {
        type: "date",
        required: true,
        defaultValue: () => new Date(),
        onUpdate: () => new Date(),
      },
    },
  },
  claudeBillingKey: {
    fields: {
      publicKey: { type: "string", required: true },
      privateKey: { type: "string", required: true },
      alg: { type: "string", required: true },
      publishedAt: { type: "date", required: true },
      activeFrom: { type: "date", required: true },
      retiredAt: { type: "date", required: false },
    },
  },
} satisfies BetterAuthPluginDBSchema;
