import { APIError } from "better-auth/api";

export type RawError<K extends string = string> = { readonly code: K; message: string };

function defineErrorCodes<const T extends Record<string, string>>(
  codes: T,
): { [K in keyof T & string]: RawError<K> } {
  return Object.fromEntries(
    Object.entries(codes).map(([code, message]) => [code, { code, message, toString: () => code }]),
  ) as { [K in keyof T & string]: RawError<K> };
}

export const CLAUDE_BILLING_ERROR_CODES = defineErrorCodes({
  NOT_LINKED: "This customer has not linked a Claude account",
  ALREADY_LINKED: "This customer is already linked to a Claude account",
  CUSTOMER_NOT_AUTHORIZED: "Not authorized to manage Claude billing for this customer",
  LINK_STATE_INVALID: "The link request is invalid or has expired",
  LINK_DENIED: "The Claude account link was denied",
  ANTHROPIC_CONFIG_ERROR: "Claude billing is misconfigured",
  ANTHROPIC_UNAVAILABLE: "Claude is temporarily unavailable; try again later",
  BILLING_NOT_AUTHORIZED: "The customer has not authorized billing to this app",
  NOT_BILLABLE: "The customer's Claude account cannot be billed",
  SPEND_LIMIT_REACHED: "The customer's Claude spend limit has been reached",
  NEEDS_RELINK: "The Claude link is no longer valid; the customer must link again",
  TOKEN_MODE_DISABLED: "Token mode is not enabled",
});

export type ClaudeBillingErrorCode = keyof typeof CLAUDE_BILLING_ERROR_CODES;

const DEFAULT_STATUS: Record<ClaudeBillingErrorCode, number> = {
  NOT_LINKED: 404,
  ALREADY_LINKED: 409,
  CUSTOMER_NOT_AUTHORIZED: 403,
  LINK_STATE_INVALID: 400,
  LINK_DENIED: 403,
  ANTHROPIC_CONFIG_ERROR: 500,
  ANTHROPIC_UNAVAILABLE: 503,
  BILLING_NOT_AUTHORIZED: 403,
  NOT_BILLABLE: 402,
  SPEND_LIMIT_REACHED: 402,
  NEEDS_RELINK: 409,
  TOKEN_MODE_DISABLED: 400,
};

export class ClaudeBillingError extends Error {
  readonly code: ClaudeBillingErrorCode;
  readonly status: number;

  constructor(
    code: ClaudeBillingErrorCode,
    options: { message?: string; status?: number; cause?: unknown } = {},
  ) {
    super(options.message ?? CLAUDE_BILLING_ERROR_CODES[code].message, {
      cause: options.cause,
    });
    this.name = "ClaudeBillingError";
    this.code = code;
    this.status = options.status ?? DEFAULT_STATUS[code];
  }
}

/**
 * The HTTP form of a plugin error: Better Auth's `APIError` with the error's
 * status and `{ code, message }` body. `cause` is deliberately not carried.
 */
export function toAPIError(err: ClaudeBillingError): APIError {
  return new APIError(err.status as ConstructorParameters<typeof APIError>[0], {
    code: err.code,
    message: err.message,
  });
}

/**
 * Wrap an endpoint handler so any `ClaudeBillingError` it throws reaches the
 * client as an `APIError` with the right status and code. Used by every endpoint.
 */
export function withApiErrors<A extends unknown[], R>(
  handler: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return async (...args: A) => {
    try {
      return await handler(...args);
    } catch (err) {
      if (err instanceof ClaudeBillingError) throw toAPIError(err);
      throw err;
    }
  };
}
