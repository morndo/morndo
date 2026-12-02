// The journal's other hub half (RL10, docs/design/updates/README.md §11.5): at start, before the hub serves, every
// revocation revoked.log holds is made true in the database again — through the same revoke the console and the app
// use, so the domain rules (AC4: sessions and pairing tokens end with the device) hold on the re-apply too. A
// database restored from an older copy forgets a revocation; the journal does not, and no revoked device or agent
// token comes back. Answers how many entries actually revoked something: applying a second time changes nothing.
import type { BadLine, RevocationJournal } from "@morndo/service-kit";
import type { RemovalJournal } from "../adapters/removal-journal.ts";
import type { AccessService } from "./access-service.ts";
import type { AlertsService } from "./alerts-service.ts";
import type { AgentAccess } from "./agent-access.ts";

// A bad line and the journal file it came from: reported, in the log and in the Alert, under that file's name.
export type JournalBadLine = BadLine & { file: "revoked.log" | "removed-people.log" };

// A line the journal cannot read is skipped and handed back for the caller to report; the rest still applies, and
// the hub starts: refusing would crash-loop it and leave every other revocation in the journal unapplied.
export function applyRevocationJournal(journal: RevocationJournal, o: { access: AccessService; agents: AgentAccess; removals?: RemovalJournal }): { applied: number; bad: JournalBadLine[] } {
  const { entries, bad: badRevoked } = journal.read();
  const bad: JournalBadLine[] = badRevoked.map(b => ({ ...b, file: "revoked.log" }));
  let applied = 0;
  // A removed person (removed-people.log, journaled before the removal): removed again, with their invitations withdrawn
  // and their devices revoked, whatever a restored database says. Removing someone already removed changes nothing.
  const removed = o.removals?.read();
  for (const entry of removed?.entries ?? []) if (o.access.removePerson(entry.id)) applied += 1;
  if (removed) bad.push(...removed.bad.map((b): JournalBadLine => ({ ...b, file: "removed-people.log" })));
  for (const entry of entries) {
    // The revoke itself journals again when it finds the id still active (a restore brought it back): the re-apply
    // is then on record with its own time, and the next start finds nothing to do.
    if (entry.kind === "endpoint" && o.access.revoke(entry.id)) applied += 1;
    else if (entry.kind === "agent_token" && o.agents.revoke(entry.id)) applied += 1;
  }
  return { applied, bad };
}

// Each bad line, as the fleet reports its own: an urgent `journal_unreadable` Alert in the app (a revocation it held
// may not have been applied again), with the same detail.
export function raiseUnreadable(alerts: AlertsService, bad: readonly (BadLine & { file?: string })[], at: number): void {
  for (const b of bad) alerts.raise("journal_unreadable", { file: b.file ?? "revoked.log", line: b.line, why: b.why }, at);
}
