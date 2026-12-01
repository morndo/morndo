// App sign-in error codes (H3.6). Additive: unauthorized and step_up_required, contract 1.4.0.
import { describe, expect, it } from "vitest";
import { contractVersion, validate, type ValidationResult } from "../src/index.ts";

function why(result: ValidationResult<unknown>): string {
  return result.ok ? "" : result.errors.join("\n");
}

function problem(code: string, status: number, title: string) {
  return {
    type: `urn:morndo:cockpit:problem:${code}`,
    title,
    status,
    detail: "Sign in again to open the cockpit.",
    code,
    errors: [],
  };
}

describe("app sign-in error codes", () => {
  it("accepts unauthorized and step_up_required", () => {
    const unauthorized = validate("ErrorCode", "unauthorized");
    const stepUp = validate("ErrorCode", "step_up_required");
    const unauthorizedBody = validate("ApiError", problem("unauthorized", 401, "Unauthorized"));
    const stepUpBody = validate("ApiError", problem("step_up_required", 403, "Step up required"));
    expect(unauthorized.ok, why(unauthorized)).toBe(true);
    expect(stepUp.ok, why(stepUp)).toBe(true);
    expect(unauthorizedBody.ok, why(unauthorizedBody)).toBe(true);
    expect(stepUpBody.ok, why(stepUpBody)).toBe(true);
    expect(validate("ErrorCode", "forbidden").ok, "the codes already in the contract still validate").toBe(true);
  });

  it("keeps app sign-in codes in contract 1.7.0 and later 1.x minors", () => {
    expect(contractVersion).toMatch(/^1\.(?:[7-9]|[1-9]\d+)\.\d+$/);
  });
});
