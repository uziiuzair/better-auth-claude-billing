/**
 * Encryption at rest for signing keys and customer tokens, with Better Auth's
 * secret: its versioned `secretConfig` when the app uses `secrets` /
 * `BETTER_AUTH_SECRETS` (new data is written under the current version and
 * old versions still decrypt, as Better Auth's own `jwt` plugin does), else
 * the plain `secret`.
 */
import type { AuthContext } from "better-auth";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";

type SecretConfig = AuthContext["secretConfig"];

/** The slice of a Better Auth context that encryption needs. */
export interface SecretCtx {
  context: Pick<AuthContext, "secret"> & { secretConfig?: SecretConfig };
}

const keyOf = (ctx: SecretCtx) => ctx.context.secretConfig ?? ctx.context.secret;

export function encryptSecret(ctx: SecretCtx, data: string): Promise<string> {
  return symmetricEncrypt({ key: keyOf(ctx), data });
}

/**
 * Decrypt `data`. Bare (unversioned) ciphertext, as written before versioned
 * secrets were turned on, is also tried with every configured secret version
 * and the plain secret, so moving from `secret` to `secrets` keeps old rows
 * readable as long as the old value is still one of the versions.
 */
export async function decryptSecret(ctx: SecretCtx, data: string): Promise<string> {
  const key = keyOf(ctx);
  try {
    return await symmetricDecrypt({ key, data });
  } catch (err) {
    if (typeof key === "string" || data.startsWith("$ba$")) throw err;
    const candidates = new Set([...key.keys.values(), ctx.context.secret]);
    for (const secret of candidates) {
      try {
        return await symmetricDecrypt({ key: secret, data });
      } catch {}
    }
    throw err;
  }
}
