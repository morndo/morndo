// POST /actions (H4.9). The comments and session suites exercise the supported commands.
// Each unsupported command is refused with ApiError and leaves the hub's state alone.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { commandErrors, validate } from "@morndo/cockpit-api";
import { readCockpit, signedCookie, startRosterHub, type RosterHub } from "./helpers/cockpit.ts";
import { CARRIED_OUT, COMMAND_BODIES as commands } from "./helpers/commands.ts";

let close: (() => Promise<void>) | null = null;
afterEach(async () => { await close?.(); close = null; });

type CommandVariant = { properties?: { type?: { const?: unknown } } };

function commandTypes(): string[] {
  const schema = JSON.parse(readFileSync(new URL("../../../packages/cockpit-api/schema/cockpit.schema.json", import.meta.url), "utf8")) as {
    $defs?: { Command?: { oneOf?: CommandVariant[] } };
  };
  return (schema.$defs?.Command?.oneOf ?? []).flatMap(variant => {
    const type = variant.properties?.type?.const;
    return typeof type === "string" ? [type] : [];
  });
}


function footprint(opened: RosterHub) {
  const settings = opened.hub.store.db.prepare("SELECT key, value FROM settings ORDER BY key").all();
  const audit = opened.hub.store.db.prepare("SELECT COUNT(*) AS n FROM audit").get() as { n: number };
  const screens = (panes: RosterHub["online"]["panes"]) => Object.fromEntries(Object.entries(panes).map(([id, p]) => [id, p.screen]));
  return {
    workers: opened.observation.snapshot().workers.map(w => [w.id, w.name, w.state, w.needsYou, w.offline]),
    open: opened.hub.escalations.board().items.filter(item => item.status === "open").map(item => item.id),
    typed: opened.online.typed.map(row => ({ ...row })),
    edgeTyped: opened.edge.typed.map(row => ({ ...row })),
    keys: opened.online.keysTyped.map(row => ({ ...row })),
    edgeKeys: opened.edge.keysTyped.map(row => ({ ...row })),
    keyNames: opened.online.keyNamesTyped.map(row => ({ pane: row.pane, names: [...row.names] })),
    edgeKeyNames: opened.edge.keyNamesTyped.map(row => ({ pane: row.pane, names: [...row.names] })),
    screens: screens(opened.online.panes),
    edgeScreens: screens(opened.edge.panes),
    settings,
    audit: audit.n,
  };
}

function refusal(status: number, body: unknown): string | null {
  if (body !== null && typeof body === "object" && "error" in body) return `${status} ${JSON.stringify(body)}`;
  const parsed = validate<{ status: number }>("ApiError", body);
  if (!parsed.ok) return `${status} not ApiError (${parsed.errors.join("; ")}) ${JSON.stringify(body)}`;
  if (status < 400 || parsed.value.status !== status) return `${status} ${JSON.stringify(body)}`;
  return null;
}

const SUPPORTED = CARRIED_OUT;

describe("cockpit actions", () => {
  it("refuses every unsupported command without changing hub state", async () => {
    expect(Object.keys(commands).sort()).toEqual(commandTypes().sort());
    for (const [type, command] of Object.entries(commands)) expect(commandErrors(command), type).toEqual([]);
    const opened = await startRosterHub();
    close = () => opened.close();
    const cookie = await signedCookie(opened.hub);
    const before = footprint(opened);
    const failures: string[] = [];
    for (const [type, command] of Object.entries(commands)) {
      if (SUPPORTED.has(type)) continue;
      const got = await readCockpit(opened.hub, "/api/cockpit/actions", cookie, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": `cmd-${type}` },
        body: JSON.stringify(command),
      });
      const problem = refusal(got.status, got.body);
      if (problem) failures.push(`${type} ${problem}`);
    }
    expect(footprint(opened)).toEqual(before);
    expect(failures).toEqual([]);
  });
});
