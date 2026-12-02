// The cockpit API contract, eighth acceptance check: contract 1.10.0, an invited person's own pending invitations
// (.keryx/runs/hub-cockpit-s9b, the S9 review's spec gap; ADR-0049, rights in the cockpit).
//
// 1.10.0 is additive over 1.9.0: Actor.pendingInvitations (optional, set on WorkspaceView.me only) lists PendingInvitation
// (id, topicId, topicName, invitedByName, invitedAt, and expiresAt while the link is unused) so an invitee can run access.accept without the owner's answer.
// The check reads the exported schema and OpenAPI document, runs compat and the generators' --check, and drives the stand-in.
// Assertion ids L1..L5. Locked: implementers do not edit it.
//
// usage: node scripts/cockpit-contract-v8-check.ts      exit 0 when every case passes
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { validate } from "@morndo/cockpit-api";

const schema = JSON.parse(readFileSync("packages/cockpit-api/schema/cockpit.schema.json", "utf8"));
const openapi = JSON.parse(readFileSync("packages/cockpit-api/schema/cockpit.openapi.json", "utf8"));
const defs = schema.$defs;
const base = "/api/cockpit";
let failures = 0;
function check(id: string, value: unknown, detail: string) {
  console.log(`${value ? "PASS" : "FAIL"} ${id} ${detail}`);
  if (!value) failures++;
}
const fields = (name: string, expected: string[]) => expected.every(field => defs[name]?.properties?.[field] && defs[name]?.required?.includes(field));
function run(args: string[]) {
  const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 120_000 });
  return { ok: result.status === 0, output: (result.stdout + result.stderr).trim() };
}

// 1.10.0 or a later 1.x minor: a later contract keeps every promise this one checks (amended for 1.11.0, hub-cockpit-fix2).
const versionOk = (version: unknown) => typeof version === "string" && /^1\.(?:[1-9]\d+)\.\d+$/.test(version);
check("L1", versionOk(schema["x-contract-version"]) && versionOk(openapi.info.version), `version is 1.10.0 or a later minor (schema ${schema["x-contract-version"]}, OpenAPI ${openapi.info.version})`);

const own = defs.Actor?.properties?.pendingInvitations;
const itemRef = JSON.stringify(own?.items ?? own);
check("L2", own && !defs.Actor?.required?.includes("pendingInvitations") && itemRef.includes("PendingInvitation")
  && fields("PendingInvitation", ["id", "topicId", "topicName", "invitedByName", "invitedAt"]) && defs.PendingInvitation?.properties?.expiresAt && !defs.PendingInvitation?.required?.includes("expiresAt")
  && defs.WorkspaceView?.properties?.me?.$ref === "#/$defs/Actor", "Actor.pendingInvitations is optional and lists PendingInvitation (id, topic, who invited, when, optional expiry)");

const baseline = spawnSync("git", ["log", "--format=%H", "-1", "-S", 'CONTRACT_VERSION: &str = "1.9.0"', "--", "crates/cockpit-api/src/wire.rs"], { encoding: "utf8" }).stdout.trim();
const versionAt = (ref: string) => spawnSync("git", ["show", `${ref}:crates/cockpit-api/src/wire.rs`], { encoding: "utf8" }).stdout;
// A squash merge leaves no commit on this branch that names 1.9.0: then compare with the tree before the last
// change of the contract version (the squashed range's parent), as the v9 check does.
const lastBump = spawnSync("git", ["log", "--format=%H", "-1", "-G", "CONTRACT_VERSION: &str", "--", "crates/cockpit-api/src/wire.rs"], { encoding: "utf8" }).stdout.trim();
const baseRef = baseline ? (versionAt(baseline).includes('CONTRACT_VERSION: &str = "1.9.0"') ? baseline : `${baseline}^`) : `${lastBump}^`;
const compat = run(["packages/cockpit-api/scripts/compat.ts", "--base-ref", baseRef]);
check("L3", compat.ok, compat.output);

const generated = ["generate.ts", "generate-swift.ts"].map(script => run([`packages/cockpit-api/scripts/${script}`, "--check"]));
const swift = readFileSync("apps/mac/Morndo/Generated/CockpitAPI.swift", "utf8");
const ts = readFileSync("packages/cockpit-api/src/generated.ts", "utf8");
check("L4", generated.every(result => result.ok) && swift.includes("struct PendingInvitation") && swift.includes("pendingInvitations") && ts.includes("PendingInvitation") && ts.includes("pendingInvitations"),
  `TypeScript and Swift have the new type and field and match the schema (${generated.map(result => result.output).join("; ")})`);

const child = spawn(process.execPath, ["apps/cockpit-standin/src/main.ts", "--module", "gtm", "--port", "0"], { stdio: ["ignore", "pipe", "pipe"] });
const exited = once(child, "exit");
try {
  const origin = await new Promise<string>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("stand-in did not start")), 15_000);
    const read = (chunk: Buffer) => {
      output += chunk;
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
      if (match) { clearTimeout(timer); resolve(match[1]!); }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("exit", () => { clearTimeout(timer); reject(new Error(output)); });
  });
  const call = (path: string, init?: RequestInit) => fetch(new URL(base + path, origin), { signal: AbortSignal.timeout(5000), ...init });
  const act = (command: unknown, as?: string) => call(`/actions${as ? `?as=${as}` : ""}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(command) });
  const invited = await act({ type: "access.invite", topicId: "seo", nameOrEmail: "mira@example.test" });
  const members = await (await call("/members")).json() as { invitations: { id: string; personId: string; nameOrEmail: string }[] };
  const mira = members.invitations.find(item => item.nameOrEmail === "mira@example.test");
  const workspace = await (await call(`/workspace?as=${mira?.personId}`)).json() as { me: { pendingInvitations?: { id: string; topicId: string | null }[] } };
  const owner = await (await call("/workspace")).json() as { me: { pendingInvitations?: unknown[] } };
  check("L5", invited.status === 200 && validate("WorkspaceView", workspace).ok && workspace.me.pendingInvitations?.length === 1
    && workspace.me.pendingInvitations[0]!.id === mira?.id && workspace.me.pendingInvitations[0]!.topicId === "seo" && (owner.me.pendingInvitations ?? []).length === 0,
  "stand-in names the invitee's own pending invitation, and not the owner's");
  const accepted = await act({ type: "access.accept", invitationId: workspace.me.pendingInvitations?.[0]?.id }, mira?.personId);
  const after = await (await call(`/workspace?as=${mira?.personId}`)).json() as { me: { pendingInvitations?: unknown[] } };
  check("L5", accepted.status === 200 && (after.me.pendingInvitations ?? []).length === 0, "stand-in drops it once it is accepted");
} catch (error) {
  check("L5", false, String(error));
} finally {
  child.kill("SIGTERM");
  await exited;
}
console.log(`cockpit contract v8: ${failures} failed`);
process.exitCode = failures ? 1 : 0;
