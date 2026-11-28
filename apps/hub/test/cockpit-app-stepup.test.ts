// Step-up for a cockpit command (H3.7). A stale passkey is 403 step_up_required.
// POST /step-up/app?endpoint= with a fresh assertion steps that app session up, and the command passes the gate.
import { afterEach, describe, expect, it } from "vitest";
import { STEP_UP_CHOICES } from "@morndo/domain";
import { hashSecret } from "../src/application/access-service.ts";
import {
  DEVICE, exchange, fileCommand, issuedCode, phoneEndpoint, problemCode, stepUp, stringField,
} from "./helpers/app-auth.ts";
import { ORIGIN, startInProcessHub, type InProcessHub } from "./inprocess-hub.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

async function hub(now?: () => number): Promise<InProcessHub> {
  const started = await startInProcessHub({ officeName: "North Annex", ...(now ? { now } : {}) });
  close = () => started.close();
  return started;
}

describe("cockpit step-up", () => {
  it("a command past the step-up window answers 403 step_up_required", async () => {
    let now = Date.parse("2026-06-01T12:00:00Z");
    const started = await hub(() => now);
    const cookie = await started.cookie();
    now += STEP_UP_CHOICES["1h"];
    const got = await fileCommand(started, { cookie: `__Host-morndo=${cookie}`, origin: ORIGIN });
    expect({ status: got.status, code: problemCode(got.json) }, "a command past the step-up window is step_up_required").toEqual({
      status: 403, code: "step_up_required",
    });
  });

  it("a fresh assertion at /step-up/app steps that app session up and the command passes", async () => {
    let now = Date.parse("2026-06-01T12:00:00Z");
    const started = await hub(() => now);
    const phone = phoneEndpoint(started, await started.cookie());
    const issued = await issuedCode(started, phone?.credential.id ?? "cred-missing", "state-north-annex");
    const signed = await exchange(started, { code: issued.code, codeVerifier: issued.verifier, deviceName: DEVICE });
    const token = stringField(signed.json, "token");
    const endpointId = stringField(signed.json, "endpointId") ?? phone?.id ?? "missing";
    now += STEP_UP_CHOICES["1h"];
    const stale = await fileCommand(started, { authorization: `Bearer ${token ?? "missing"}` });
    const before = token ? started.store.session(hashSecret(token))?.verifiedAt ?? null : null;
    await stepUp(started, endpointId, phone?.credential.id ?? "cred-missing");
    const after = token ? started.store.session(hashSecret(token))?.verifiedAt ?? null : null;
    const again = await fileCommand(started, { authorization: `Bearer ${token ?? "missing"}` });
    const againCode = problemCode(again.json);
    const passed = againCode !== "step_up_required" && (again.status === 200 || (again.status === 400 && againCode === "badRequest"));
    expect({
      stale: problemCode(stale.json),
      stepped: after !== null && before !== null && after > before,
      passed,
    }, "a fresh assertion steps the app session up and the command is no longer step_up_required").toEqual({
      stale: "step_up_required",
      stepped: true,
      passed: true,
    });
  });
});
