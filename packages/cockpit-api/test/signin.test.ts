import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { commandErrors, contractVersion, validate } from "../src/index.ts";

const target = { node: "sample-node", runtime: "claude", account: "main" };
const signInId = "si-Sample_1";
const recipient = `age1${"q".repeat(58)}`;
const sealed = Buffer.from("age-encryption.org/v1\n-> X25519 sample\n--- sample\nfixture").toString("base64");
const waiting = {
  id: signInId, ...target, phase: "waiting", link: "https://example.com/cli/approve",
  userCode: "SAMPLE-DEVICE", needsCode: true, recipient, expiresAt: "2026-06-01T12:10:30.000Z", problem: null,
};
const redacted = { ...waiting, link: null, userCode: null };
const badIds = ["sample", "si-", "si-sample/other", `si-${"a".repeat(65)}`];

it.each([
  {
    body: { type: "account.signIn.start", ...target },
    invalid: [
      { runtime: "claude", account: "main" },
      { node: target.node, account: "main" },
      { node: target.node, runtime: "claude" },
      { ...target, create: true },
      { ...target, account: 1 },
    ],
  },
  {
    body: { type: "account.signIn.code", signInId, sealed },
    invalid: [
      { id: signInId, sealed },
      { signInId },
      { signInId, code: "sample-code" },
      { signInId, sealed: 123 },
      { signInId, sealed: "not-base64!" },
      { signInId, sealed: "YQ" },
      { signInId, sealed: "YQ===" },
      { signInId, sealed: "YWFh".repeat(1025) },
      ...badIds.map(id => ({ signInId: id, sealed })),
    ],
  },
  {
    body: { type: "account.signIn.cancel", signInId },
    invalid: [
      { id: signInId },
      { signInId, sealed },
      ...badIds.map(id => ({ signInId: id })),
    ],
  },
])("validates $body.type and rejects malformed bodies", ({ body, invalid }) => {
  expect(commandErrors(body)).toEqual([]);
  expect(validate("Command", body)).toEqual({ ok: true, value: body });
  for (const fields of invalid) {
    const example = { type: body.type, ...fields };
    expect(validate("Command", example).ok, JSON.stringify(example)).toBe(false);
    expect(commandErrors(example), JSON.stringify(example)).not.toEqual([]);
  }
});

it("validates the six sign-in phases and the redacted replay state", () => {
  const states = [
    waiting,
    redacted,
    { ...redacted, phase: "checking" },
    { ...redacted, phase: "done", recipient: null },
    { ...redacted, phase: "failed", problem: "The sample sign-in expired." },
    { ...redacted, phase: "expired" },
    { ...redacted, phase: "cancelled" },
  ];
  for (const state of states) expect(validate("SignInState", state), state.phase).toEqual({ ok: true, value: state });

  for (const example of [
    { ...waiting, phase: "signed-in" },
    { ...waiting, id: "sample" },
    { ...waiting, link: false },
    { ...waiting, userCode: 123 },
    { ...waiting, needsCode: "yes" },
    { ...waiting, expiresAt: Date.parse(waiting.expiresAt) },
    { ...waiting, expiresAt: "tomorrow" },
    { ...waiting, problem: undefined },
    { ...waiting, recipient: `key1${"q".repeat(58)}` },
    { ...waiting, recipient: `age1${"q".repeat(57)}` },
    { ...waiting, recipient: `age1${"b".repeat(58)}` },
    { ...waiting, identity: { email: "sample@example.com", plan: null } },
    { ...waiting, create: false },
    { ...waiting, startedAt: "2026-06-01T12:00:00.000Z" },
    { ...waiting, sealed },
  ]) {
    expect(validate("SignInState", example).ok, JSON.stringify(example)).toBe(false);
  }
});

it("validates an optional nullable sign-in state in CommandResult", () => {
  const result = { ok: true, events: [], laneId: null, receipt: null, message: null };
  for (const example of [result, { ...result, signIn: null }, { ...result, signIn: waiting }, { ...result, signIn: redacted }]) {
    expect(validate("CommandResult", example)).toEqual({ ok: true, value: example });
  }
  const invalid = { ...result, signIn: { ...waiting, phase: "signed-in" } };
  expect(validate("CommandResult", invalid).ok, "CommandResult.signIn accepts an invalid phase").toBe(false);
});

it("describes the sign-in read and its not-found response in OpenAPI", () => {
  const path = new URL("../schema/cockpit.openapi.json", import.meta.url);
  const openapi = JSON.parse(readFileSync(path, "utf8")) as { paths: Record<string, unknown> };
  const read = openapi.paths["/api/cockpit/signins/{id}"];
  expect(read, "Missing GET /api/cockpit/signins/{id}").toBeDefined();
  expect(read).toMatchObject({
    get: {
      responses: {
        "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/SignInState" } } } },
        "404": { content: { "application/problem+json": { schema: { $ref: "#/components/schemas/ApiError" } } } },
      },
    },
  });
});

it("releases sign-in in cockpit contract 1.13.0, compatible with 1.0.0", () => {
  const compat = fileURLToPath(new URL("../scripts/compat.ts", import.meta.url));
  const run = spawnSync(process.execPath, [compat], { encoding: "utf8" });
  expect(run.status, run.stderr).toBe(0);
  expect(run.stdout.trim()).toBe("Cockpit schema 1.13.0 is compatible with 1.0.0.");
  expect(contractVersion).toBe("1.13.0");
});
