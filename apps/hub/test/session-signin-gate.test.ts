// Slice A of cli-signin-detect. The implementation must provide the optional third constructor argument
// new SessionCommands(lanes, now, { signin }), where signin.accounts has the SignInService signature.
import { describe, expect, it, vi } from "vitest";
import type { AccountRow } from "@morndo/protocol";
import { cockpitLaneId } from "../src/application/cockpit.ts";
import { SessionCommands } from "../src/application/session-commands.ts";
import type { OpOutcome, SessionLanes } from "../src/application/session-lanes.ts";
import type { SignInService } from "../src/application/signin-service.ts";
import { carryOut } from "./helpers/session-execute.ts";

type Signin = Pick<SignInService, "accounts">;
const SessionCommandsWithSignin = SessionCommands as new (
  lanes: SessionLanes, now?: () => number, options?: { signin: Signin },
) => SessionCommands;

type Call = { node: string; op: string; args: Record<string, unknown>; key: string | undefined };
const NODE = "node-a";
const SID = "3f1c2d4e-5b6a-4c7d-8e9f-0a1b2c3d4e5f";
const LANE = `${NODE}.session.${SID}`;
const FILE = { type: "lane.file", text: "Check the queue.", engine: "claude" };
const KEY = "11111111-1111-4111-8111-111111111111";
const CLAUDE_CREATE = {
  node: NODE, op: "session.create", args: { title: FILE.text, engine: "claude", prompt: FILE.text }, key: `cockpit:${KEY}`,
};
const FILED = { ok: true, laneId: cockpitLaneId(LANE) };

function account(name: string, signedIn: AccountRow["signedIn"]): AccountRow {
  return { name, signedIn, retired: false, email: signedIn === "ok" ? "ada@example.test" : null, plan: signedIn === "ok" ? "max" : null };
}

function signinWith(readRows: () => AccountRow[]) {
  const accounts = vi.fn<Signin["accounts"]>(async (node, runtime) => ({
    ok: true, view: { node, runtime, accounts: readRows() },
  })).mockName("signin.accounts");
  return { accounts };
}

function setup(signin?: Signin, now: () => number = Date.now) {
  const calls: Call[] = [];
  const lanes = {
    nodeForCreate: () => NODE,
    titles: () => [],
    registeredNames: async () => [],
    noteCreated: (_node: string, result: { laneId: string }) => result.laneId,
    op: async (node: string, op: string, args: Record<string, unknown>, opts: { key?: string } = {}): Promise<OpOutcome> => {
      calls.push({ node, op, args, key: opts.key });
      return { ok: true, result: { sessionId: SID, laneId: LANE } };
    },
  } as unknown as SessionLanes;
  const commands = signin ? new SessionCommandsWithSignin(lanes, now, { signin }) : new SessionCommands(lanes, now);
  return { commands, calls };
}

describe("sign-in before filing a Claude lane", () => {
  it("refuses the lane before creating a session when the node's main account is signed out", async () => {
    const signin = signinWith(() => [account("pool-a", "ok"), account("main", "missing")]);
    const { commands, calls } = setup(signin);

    const outcome = await carryOut(commands, FILE, KEY);
    const creates = calls.filter(call => call.op === "session.create");
    expect({ outcome, creates }).toMatchObject({
      outcome: {
        ok: false, status: 409, code: "signInNeeded", detail: expect.stringContaining(NODE),
        signIn: { node: NODE, runtime: "claude", account: "main" },
      },
      creates: [],
    });
    expect(calls).toEqual([]);
  });

  it("creates the session when the node's main account is signed in", async () => {
    const signin = signinWith(() => [account("pool-a", "missing"), account("main", "ok")]);
    const { commands, calls } = setup(signin);

    expect(await carryOut(commands, FILE, KEY)).toEqual(FILED);
    expect(calls).toEqual([CLAUDE_CREATE]);
  });

  it("creates the session when sign-in is unknown, the lookup throws, or the service is absent", async () => {
    const cases: [string, Signin?][] = [
      ["unknown sign-in", signinWith(() => [account("main", "unknown")])],
      ["lookup throws", signinWith(() => { throw new Error("Account lookup failed."); })],
      ["no sign-in service"],
    ];
    for (const [label, signin] of cases) {
      const { commands, calls } = setup(signin);
      expect(await carryOut(commands, FILE, KEY), label).toEqual(FILED);
      expect(calls, label).toEqual([CLAUDE_CREATE]);
    }
  });

  it("remembers a signed-in account for 60 seconds and checks again immediately after a signed-out answer", async () => {
    let now = 1_800_000_000_000;
    let signedIn: AccountRow["signedIn"] = "ok";
    const signin = signinWith(() => [account("main", signedIn)]);
    const { commands } = setup(signin, () => now);

    expect(await carryOut(commands, FILE, KEY)).toEqual(FILED);
    signedIn = "missing";
    now += 59_000;
    expect(await carryOut(commands, { ...FILE, text: "Check the board." }, null)).toEqual(FILED);
    expect(signin.accounts).toHaveBeenCalledTimes(1);
    expect(signin.accounts).toHaveBeenCalledWith(NODE, "claude");

    now += 2_000;
    const next = { ...FILE, text: "Check the shelf." };
    expect(await carryOut(commands, next, null)).toMatchObject({ ok: false, code: "signInNeeded" });
    expect(signin.accounts).toHaveBeenCalledTimes(2);

    signedIn = "ok";
    expect(await carryOut(commands, next, null)).toEqual(FILED);
    expect(signin.accounts).toHaveBeenCalledTimes(3);
  });

  it("creates a pty session without checking sign-in", async () => {
    const signin = signinWith(() => [account("main", "missing")]);
    const { commands, calls } = setup(signin);

    expect(await carryOut(commands, { ...FILE, engine: "pty" }, KEY)).toEqual(FILED);
    expect(calls).toEqual([
      { node: NODE, op: "session.create", args: { title: FILE.text, engine: "pty" }, key: `cockpit:${KEY}` },
    ]);
    expect(signin.accounts).not.toHaveBeenCalled();
  });
});
