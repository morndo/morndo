import type { ApiError, ErrorCode } from "@morndo/cockpit-api";

const TITLES: Record<ErrorCode, string> = {
  badRequest: "Bad request",
  notFound: "Not found",
  forbidden: "Forbidden",
  conflict: "Conflict",
  limitReached: "Limit reached",
  skillDisabled: "Skill disabled",
  unsupportedMediaType: "Unsupported media type",
  payloadTooLarge: "Payload too large",
  methodNotAllowed: "Method not allowed",
  internal: "Internal error",
  idempotencyKeyReused: "Idempotency key reused",
  rateLimited: "Too many requests",
  unauthorized: "Unauthorized",
  step_up_required: "Step up required",
  letter_signature_required: "Letter signature required",
  letter_approval_mismatch: "Letter approval differs",
  unavailable: "Unavailable",
  signInNeeded: "Sign-in needed",
};

export function cockpitErrorCode(status: number): ErrorCode {
  if (status === 400) return "badRequest";
  if (status === 404) return "notFound";
  if (status === 405) return "methodNotAllowed";
  if (status === 409) return "conflict";
  if (status === 429) return "rateLimited";
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 503) return "unavailable";
  return "internal";
}

export function cockpitProblem(status: number, code: ErrorCode, detail: string): ApiError {
  return {
    type: `urn:morndo:cockpit:problem:${code}`,
    title: status === 401 ? "Unauthorized" : TITLES[code],
    status,
    detail,
    code,
    errors: [],
  };
}
