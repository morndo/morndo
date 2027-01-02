// SQLite adapter for the Access context (ADR-0005). The domain never sees SQL; this maps rows to domain values.
import { letterQuestion, letterSummary, type LetterDelivery } from "@morndo/domain";
import Database from "better-sqlite3";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { assertLocalDisk } from "@morndo/service-kit";
import { log } from "./log.ts";
import { migrate } from "./migrations.ts";
import { foldPlacements } from "./placement-fold.ts";
import { Keyring } from "./record-keys.ts";
import type { PictureRow } from "./brief-pictures.ts";
import { SealError, Sealer } from "./record-seal.ts";
import { sealHead, sealMessage } from "./comment-seal.ts";
import { FINAL_DELIVERY_STATES, type DeliveryState } from "@morndo/protocol";
import {
  endpointId, pairingTokenId, sessionId, REF_STATES, START_RECORD_HOLD_MS, RECORD_CONFLICT_MS,
  isTaskBrief, type AccessEvent, type AccountUsage, type BoardChanged, type Decision, type FiledBrief, type EnginesChanged, type EscalationAnswered, type Endpoint, type LinkRequest, type LinkState, type NotificationEvent, type PairingToken, type Person,
  type RefResult, type Session, type Task, type TaskEvent, type TaskStatus, type Transcription, type UpdateCommanded, type Upload, type MergeRecord,
  type SourceHealth, type UsageNotice, type SeatRecord, type WindowReading, type LaneRecord,
} from "@morndo/domain";

// What the audit log holds: Access events, and the principal's Decisions (the words of a Decision never, only their
// length and a hash), and his changes to the engines (ADR-0013). A brief's audit names the id, version, asker and
// token, never the text (ADR-0023, as BoardChanged).
export type BriefAudit = {
  type: "BriefFiled" | "BriefRestated" | "BriefWithdrawn" | "BriefSettled" | "BriefForwarded" | "BriefDeclined";
  id: string; version: number; asker: { kind: "manager" | "worker"; name: string }; token: string; at: number;
  again?: string;
};
// ADR-0039: sign-in relay steps; no link, code, sealed value or email (SI6).
export type SignInAudit = {
  type: "SignIn"; kind: string; node: string; runtime: string; account: string; id: string; phase: string; by: string; at: number;
};
// E15: an answer the principal took back, never its words.
export type TakeBackAudit = { type: "AnswerTakenBack"; escalationId: string; endpointId: string; sessionId: string; at: number };
export type TakeBack = {
  id: string; count: number; at: number;
  taps: string[];                       // tap messages that answer nothing
  lines: string[];                      // the tap lines taken back
  told: string[];                       // askings whose [untap] line was accepted for the asker, or counted as standing
  lost: string[];                       // those whose delivery ended uncertain: not waited for
  owed: number;                         // lines still to be read, counted from `readBefore`
  readBefore: number;                   // how many lines had been read when the latest answer was given
  untaps: [string[], string[]];         // the ones read, per conversation source (window, session)
  untold: boolean;                      // one was given up or ended uncertain, and no answer was given since
  blocked: boolean;                     // one is not waited for: `lines` count only after a later [untap] line
};
export type AuditEvent = TakeBackAudit | AccessEvent | NotificationEvent | (EscalationAnswered & { length?: number; digest?: string }) | EnginesChanged | BoardChanged | BriefAudit | UpdateCommanded | SignInAudit | PersonChange;

export type BriefState = "draft" | "open" | "withdrawn" | "settled" | "expired" | "declined";
// One version of a filed brief. A restate is the next row; the earlier JSON stays.
export type BriefRecord = {
  id: string; version: number; ref: string | null;
  askerKind: "manager" | "worker"; askerName: string; tokenId: string;
  filedByKind: "manager" | "worker"; filedByName: string;
  brief: FiledBrief; state: BriefState; filedAt: number;
  letterDelivery?: LetterDelivery;
  resolution: string | null; draftedBy: string | null; closedAt: number | null;
};

// An agent token (ADR-0015, B1): the credential the manager's lane or a worker's changes the board with. Only its hash
// is kept; `role` says whether it acts as the manager or as the worker lane it names on each call, and `scopes` (U15)
// the closed list's words of what it may do beyond its role — none for every token minted before the list.
// `unboundCount` is how many usage readings a plain worker token posted; `lastUnboundAt` is when the last one was.
export type AgentToken = { id: string; name: string; role: "manager" | "worker"; scopes: readonly string[]; secretHash: string; createdAt: number; lastUsedAt: number | null; revokedAt: number | null; unboundCount: number; lastUnboundAt: number | null };

// Usage S2 (plan 4.2 to 4.5): what one row of usage_sources holds — the source's health, its last reading and the one
// before it (the sameAsPrevious rule's memory), and the cleaned hint of its last failure. `previous` keeps only what
// that rule needs of each window.
export type UsageSourceBody = {
  health: SourceHealth;
  reading: { capturedAt: number; plan: string | null; windows: WindowReading[] } | null;
  previous: { capturedAt?: number | null; windows: { id: string; usedPercent: number | null; resetsAt: number | null }[] } | null;
  hint: string | null;
  // The newest stamp this source gave, each capped at the hub's clock WHEN IT WAS RECEIVED (R3 on PR #125): what a later
  // reading's stamp is ordered against. A stamp from a clock that runs ahead is stored as the receipt time, so it never
  // outranks an honest reading that arrives after it. A row stored without it falls back to its other stamps.
  orderedAt?: number;
};
export type UsageSourceRow = { account: string; source: string; node: string; body: UsageSourceBody };
// Status-line reports can leave earlier windows in place. Keep their measurement times alongside the stored account.
export type StoredUsageAccount = AccountUsage & { statusTimes?: Partial<Record<"fiveHour" | "sevenDay" | "spend" | "limits", number>> };
export type UsageWatchKind = "plan" | "threshold" | "cycle";
export type UsageWatchRow = { account: string; kind: UsageWatchKind; key: string; body: unknown };

type Row = Record<string, unknown>;
export type StoredInvitation = { id: string; personId: string; tokenId: string; codeHash: string; topicId: string | null; invitedAt: number };
// A person's pairing records the device it paired as a device pairing records it: the endpoint, its name and the token.
type PersonChange =
  | { type: "PersonInvited" | "PersonRemoved"; personId: string; at: number }
  | { type: "PersonPaired"; personId: string; endpointId: string; name: string; tokenId: string; at: number };


// A sends row, its state first (as Store.send returned it before `workerId` and `key` were added, so a failed assertion on
// one still prints its state). `request`: "<endpoint>:<request id>" for an escalation answer, naming the endpoint whose
// request it was; `requestSession`: the session under it (who sent it, A1; null on rows from before it was kept);
// `label`: the option's label as the ask showed it when the answer was written (null for words, and on older rows).
export type SendRow = {
  state: "started" | "done"; at: number; outcome: string | null; typedAt: number | null; store: string | null; storeSeq: number | null; workerId: string | null; key: string;
  request: string | null; requestSession: string | null; label: string | null;
};
type SendRowSql = {
  key: string; state: "started" | "done"; at: number; outcome: string | null; typed_at: number | null; node_store: string | null; node_store_seq: number | null; worker_id: string | null;
  request: string | null; request_session: string | null; label: string | null;
};
const sendRow = (r: SendRowSql): SendRow =>
  ({ state: r.state, at: r.at, outcome: r.outcome, typedAt: r.typed_at, store: r.node_store, storeSeq: r.node_store_seq, workerId: r.worker_id, key: r.key, request: r.request, requestSession: r.request_session, label: r.label });
const SEND_COLUMNS = "key, state, at, outcome, typed_at, node_store, node_store_seq, worker_id, request, request_session, label";
// The first key past every key that starts with `prefix`, an ask's prefix (escalation-service.ts askPrefix), which ends
// in ":": the same with that ":" made ";", the next character. SQLite compares TEXT bytewise by default (BINARY), so
// the keys from `prefix` up to this one are exactly those that start with it
// (https://www.sqlite.org/datatype3.html#collation). Any other prefix is refused: the next code point after its last
// character may not exist, or not survive as UTF-8 (round 4.4 of the PR #55 review).
const keysPast = (prefix: string) => {
  if (!prefix.endsWith(":")) throw new Error(`an answer key prefix ends in ":", not ${JSON.stringify(prefix.slice(-1))}`);
  return `${prefix.slice(0, -1)};`;
};

export const READ_MARKS_KEPT = 500;

// One delivery of an answer or a message to the manager through the fleet's queue (fleet-clients §9.1; migration 18).
// `state` "sending": the fleet was asked and hasn't answered yet (or never did); otherwise the delivery's own state as the
// hub last heard it. An answer's `choice` is JSON (escalation-service.ts StoredChoice: its option, or its words' length
// and digest, never the words); `ask` the ask it answered (its message, or its time); `queuedAt` the hub's time, which
// is the queued Decision's own. A message's are null. `body` is the text a restart needs in order to send it again,
// and it goes when the row goes. `retry` says what the last answer was: nothing stored, a true maybe, or a session
// that already has it. An answer's words stay in `choice` as a length and a digest as well.
export type ManagerRetry = "unstored" | "maybe" | "session";
export type ManagerDeliveryState = "sending" | DeliveryState;
export type ManagerDeliveryRow = {
  deliveryId: string; kind: "answer" | "command"; escalationId: string | null; ask: string | null; choice: string | null;
  endpointId: string; sessionId: string; requestId: string; queuedAt: number; state: ManagerDeliveryState; updatedAt: number;
  body?: string | null; retry?: ManagerRetry | null; ttlMs?: number | null;
  commentTarget?: string | null;
};
type ManagerDeliverySql = {
  delivery_id: string; kind: "answer" | "command"; escalation_id: string | null; ask: string | null; choice: string | null;
  endpoint_id: string; session_id: string; request_id: string; queued_at: number; state: ManagerDeliveryState; updated_at: number;
  body?: string | null; retry?: string | null; ttl_ms?: number | null;
  comment_target?: string | null;
};
const managerRetry = (v: string | null | undefined): ManagerRetry | null =>
  v === "unstored" || v === "maybe" || v === "session" ? v : null;
// A delivery's text as the queue sends it: opened, and null when it cannot be (a key this hub does not have, a value that was
// changed): never the notice, which must not be sent to anyone.
const deliveryContext = (id: string) => ({ table: "manager_deliveries", row: id, column: "body" });
function deliveryText(r: { delivery_id: string; body?: string | null }, seals: Sealer): string | null {
  if (r.body == null) return null;
  try { return seals.open(r.body, deliveryContext(r.delivery_id)); }
  catch (e) { if (e instanceof SealError) return null; throw e; }
}
const managerDeliveryRow = (r: ManagerDeliverySql, seals: Sealer): ManagerDeliveryRow => ({
  deliveryId: r.delivery_id, kind: r.kind, escalationId: r.escalation_id, ask: r.ask, choice: r.choice, endpointId: r.endpoint_id,
  sessionId: r.session_id, requestId: r.request_id, queuedAt: r.queued_at, state: r.state, updatedAt: r.updated_at,
  body: deliveryText(r, seals), retry: managerRetry(r.retry), ttlMs: r.ttl_ms ?? null,
  ...(r.comment_target != null ? { commentTarget: r.comment_target } : {}),
});
const OPEN_STATES = "('sending', 'queued', 'typed', 'held')";

/** The Mac a link request signs in: its name, and its install id when it sent one. */
export type LinkApp = { device: string; installId: string | null };

const linkFrom = (r: Row): LinkRequest => ({
  id: r.id as string, secretHash: r.secret_hash as string, tokenSecretHash: r.token_secret_hash as string, code: r.code as string,
  createdAt: r.created_at as number, expiresAt: r.expires_at as number, state: r.state as LinkState,
  requester: JSON.parse(r.requester as string) as LinkRequest["requester"],
  tokenId: r.token_id === null ? null : pairingTokenId(r.token_id as string),
  decidedBy: r.decided_by === null ? null : endpointId(r.decided_by as string),
});

// The database file's identity, (device, inode), as the node's own open keeps it (final review I2; node-agent
// src/db/open.ts). BigInt stats: an inode can pass 2^53. The device number is kept for the record only; the inode alone
// is compared, because WSL2's distro disk, btrfs subvolumes and external volumes can come back under another one (attach
// order), and comparing it would renew the store for nothing, with sends in doubt stuck uncertain.
function fileIdentity(path: string): string {
  const st = statSync(path, { bigint: true });
  return `${st.dev}:${st.ino}`;
}
// The inode of a recorded identity ("<device>:<inode>"): the part compared.
const inodeOf = (identity: string): string => identity.slice(identity.lastIndexOf(":") + 1);

const SEALED_MARK = "record.sealed-earlier-rows";      // the one-time sealing of an earlier build's rows is done
const VACUUM_DUE = "record.vacuum-due";                // text was blanked and the file is not yet rewritten, so free pages may hold it
const KEY_IDS = "record.key-ids";                      // the ids of the keys the sealed values name
const memory = new Map<string, Keyring>();
function memoryKeys(dataDir: string): Keyring {
  const at = resolve(dataDir);
  let ring = memory.get(at);
  if (!ring) { ring = Keyring.inMemory(); memory.set(at, ring); }
  return ring;
}

/** The database was made by an unreleased build of the record (migration 36 without the `sealed` column). Said as one line. */
export class UnreleasedRecordBuild extends Error {
  readonly file: string;
  constructor(file: string) {
    super(`${file} was made by an unreleased build of the record (its chat tables lack the sealed mark): this hub will not guess at it. Start from a copy of the database made before that build ran.`);
    this.name = "UnreleasedRecordBuild";
    this.file = file;
  }
}

export class Store {
  readonly db: Database.Database;
  // This database file's store (RL10, §11.5), as the row beside it holds it: renewed whenever the file's inode isn't
  // the one recorded with it, so a copy renamed over the file (a restore §11.4) answers as a new store and Commands the
  // old one typed stay uncertain on the devices that saw it. Every API answer names it (Morndo-Store).
  readonly storeId: string;

  // Seals the record's text (ADR-0047). Without `keys` (tests, a tool that writes no text) the keys live in memory, shared by
  // every Store of the same directory in this process; the hub's own start passes the keyring file.
  readonly seals: Sealer;
  // The keyring was missing while sealed text exists: this start made a new key, and the old text reads as sealed with a
  // key this hub does not have until the old keyring is put back (H36).
  readonly keyringLost: boolean;
  /** Where the keyring is (null: the keys live in memory). */
  readonly keyringPath: string | null;
  #letterCheckpointPending = true;
  readonly #keyIds = new Set<string>();                  // key ids this store knows are written to the settings row

  constructor(dataDir: string, options: { keys?: Keyring } = {}) {
    assertLocalDisk(dataDir);                            // before anything is created: a missing dir is judged by its parent
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const path = join(dataDir, "morndo.db");
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("secure_delete = ON");
    // NORMAL, said out loud: what the hub has always run with, since better-sqlite3 builds SQLite with
    // SQLITE_DEFAULT_WAL_SYNCHRONOUS=1 (its compile_options; checked 2026-10-08, 13.0.3), which a WAL database takes on
    // its first write. Set here, so another build can't change it unseen. A power loss may take back the last commits,
    // never corrupt (https://www.sqlite.org/pragma.html#pragma_synchronous); fleet core §16.4.
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("foreign_keys = ON");
    const keys = options.keys ?? memoryKeys(dataDir);
    this.keyringPath = keys.path;
    this.seals = new Sealer(keys, id => this.#noteKeyId(id));
    try {
      const fresh = (this.db.prepare("SELECT count(*) AS n FROM sqlite_master").get() as { n: number }).n === 0;
      migrate(this.db);                                  // numbered migrations (migrations.ts); refuses a newer database
      foldPlacements(this.db);                           // a placement an older build wrote after a rollback (ADR-0019 11.2)
      for (const t of ["cockpit_comments", "cockpit_comment_messages", "manager_deliveries"]) {
        if (!(this.db.prepare(`SELECT count(*) AS n FROM pragma_table_info('${t}') WHERE name = 'sealed'`).get() as { n: number }).n) throw new UnreleasedRecordBuild(path);
      }
      // While sealed values name a key id the keyring lacks, every start says so (H36): the ids in use are one settings row.
      this.learnKeyIds();
      const missing = this.keyIdsInUse().filter(id => !keys.has(id));
      this.keyringLost = keys.path !== null && missing.length > 0;
      if (this.keyringLost) log.warn(`the keyring ${keys.path} is missing a key its sealed text needs: this start uses ${keys.created ? "a new key" : "the keys it has"}; the old text reads as sealed with a key this hub does not have until the old keys are added: run "morndo keyring add <the old keyring file>" on this machine, then restart the hub (the old file must not overwrite ${keys.path}: text sealed since is under the new key)`);
      this.guardRecord();
      this.sealEarlierRows(fresh);
      this.mendStateChangedAt();
      this.sealFinalManagerDeliveries();
      this.storeId = this.storeOfThisFile(path);
    }
    catch (e) { this.db.close(); throw e; }
  }

  // The ids of the keys the sealed values name, kept in one settings row so a start can read them cheaply. A seal under a key
  // not yet there adds it. Not remembered while a transaction is open: it may be rolled back, and the next seal writes it again.
  private keyIdsInUse(): string[] { return this.setting<string[]>(KEY_IDS) ?? []; }
  #noteKeyId(id: string): void {
    if (this.#keyIds.has(id)) return;
    const ids = this.keyIdsInUse();
    if (!ids.includes(id)) this.saveSetting(KEY_IDS, [...ids, id]);
    if (!this.db.inTransaction) this.#keyIds.add(id);
  }

  // The record's lines are append-only: only `undone` ever changes, and nothing is deleted (C12, H38). A trigger is not
  // allowed in an additive migration (migration-lint), so it is made here, at every start; an older build never touches
  // the table, so the guard costs it nothing.
  private guardRecord(): void {
    this.db.exec(`
CREATE TRIGGER IF NOT EXISTS record_entries_no_rewrite BEFORE UPDATE ON record_entries
        WHEN NEW.seq IS NOT OLD.seq OR NEW.id IS NOT OLD.id OR NEW.at IS NOT OLD.at OR NEW.topic IS NOT OLD.topic OR NEW.lane IS NOT OLD.lane
          OR NEW.actor_kind IS NOT OLD.actor_kind OR NEW.actor_id IS NOT OLD.actor_id OR NEW.actor_name IS NOT OLD.actor_name OR NEW.kind IS NOT OLD.kind
          OR NEW.decision IS NOT OLD.decision OR NEW.sent_outside IS NOT OLD.sent_outside OR NEW.undoable IS NOT OLD.undoable OR NEW.count IS NOT OLD.count
          OR NEW.samples IS NOT OLD.samples OR NEW.decision_id IS NOT OLD.decision_id OR NEW.check_id IS NOT OLD.check_id OR NEW.text IS NOT OLD.text
        BEGIN SELECT RAISE(ABORT, 'record_entries is append-only: only undone changes'); END;
CREATE TRIGGER IF NOT EXISTS record_entries_no_delete BEFORE DELETE ON record_entries
        BEGIN SELECT RAISE(ABORT, 'record_entries is append-only: nothing is dropped'); END;
-- A delivery's text rewritten by a build that does not know \`sealed\` (a retry after a rollback) leaves the flag as it was; this build
-- flips it between 1 and 2 whenever it writes the text, so a text written without that flip is marked unsealed (0) and the
-- next start seals it. Any value but 0 means sealed.
CREATE TRIGGER IF NOT EXISTS manager_deliveries_body_unsealed AFTER UPDATE OF body ON manager_deliveries
        WHEN NEW.body IS NOT NULL AND NEW.body IS NOT OLD.body AND NEW.sealed = OLD.sealed
        BEGIN UPDATE manager_deliveries SET sealed = 0 WHERE delivery_id = NEW.delivery_id; END;
    `);
  }

  // A database a build wrote before the ids were kept (never released) still names its keys in the record's lines, which are
  // all sealed: read them once from there. Nothing is guessed from how a comment's or a delivery's text looks.
  private learnKeyIds(): void {
    if (this.setting<string[]>(KEY_IDS) !== null) return;
    const ids = new Set<string>();
    const prefixes = this.db.prepare(`
      SELECT DISTINCT substr(text, 1, 80) FROM record_entries
      UNION SELECT DISTINCT CAST(substr(bytes, 1, 80) AS TEXT) FROM brief_pictures
    `).pluck().all() as string[];
    for (const r of prefixes) {
      const id = /^s1\.([A-Za-z0-9_-]+)\./.exec(r)?.[1];
      if (id) ids.add(id);
    }
    if (ids.size > 0) this.saveSetting(KEY_IDS, [...ids]);
  }

  // Rows a build before this one wrote in the clear (comment text, a comment's quote, pending delivery text) are sealed, and the
  // plaintext blanked, at every start. Whether a row is sealed is the row's own `sealed` flag (0 until sealed; a build that
  // does not know the column inserts at 0, so a rollback's writes are found), never a guess from how its text looks: every
  // value this build writes is sealed on the way in with the flag set. The earlier build's plain sha256 hashes (the reply dedupe,
  // a saved comment command) are kept as HMACs of themselves (Sealer.earlier; a hash already kept has its own tag), and a
  // delivered message's digest once. When the pass blanked text the file is rewritten (VACUUM), so text an earlier build had
  // freed is not left in its free pages, and the log is truncated (H37): a start that stopped between the two finishes it. A
  // database this build made, and one that never held the text (v0.4.0's), is not rewritten.
  private sealEarlierRows(fresh: boolean): void {
    const db = this.db;
    const seals = this.seals;
    if (fresh) { this.saveSetting(SEALED_MARK, true); return; }
    const work: (() => void)[] = [];
    let blanked = false;
    const rows = <T>(sql: string) => db.prepare(sql).all() as T[];
    const head = db.prepare("UPDATE cockpit_comments SET body = ?, sealed = 1 WHERE id = ?");
    for (const r of rows<{ id: string; body: string }>("SELECT id, body FROM cockpit_comments WHERE sealed = 0")) {
      const sealed = sealHead(r.body, r.id, seals);
      if (sealed !== r.body) blanked = true;
      work.push(() => head.run(sealed, r.id));
    }
    const message = db.prepare("UPDATE cockpit_comment_messages SET body = ?, sealed = 1 WHERE id = ?");
    for (const r of rows<{ id: string; body: string }>("SELECT id, body FROM cockpit_comment_messages WHERE sealed = 0")) {
      const sealed = sealMessage(r.body, r.id, seals);
      if (sealed !== r.body) blanked = true;
      work.push(() => message.run(sealed, r.id));
    }
    const delivery = db.prepare("UPDATE manager_deliveries SET body = ?, sealed = 1 WHERE delivery_id = ?");
    for (const r of rows<{ delivery_id: string; body: string | null; body_len: number | null }>("SELECT delivery_id, body, body_len FROM manager_deliveries WHERE sealed = 0")) {
      if (r.body !== null || r.body_len != null) blanked = true;   // text it held (still there, or cleared with its length kept): its pages may hold it; a row that never had text does not
      work.push(() => delivery.run(r.body === null ? null : seals.seal(r.body, deliveryContext(r.delivery_id)), r.delivery_id));
    }
    const keep = (table: string, column: string, where: string) => {
      const found = rows<{ id: number; value: string }>(`SELECT rowid AS id, ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL AND ${where}`);
      const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
      for (const r of found) work.push(() => update.run(seals.earlier(r.value), r.id));
    };
    keep("cockpit_comment_replies", "fingerprint", "fingerprint NOT LIKE 'm1:%' AND fingerprint NOT LIKE 'l1:%'");
    keep("cockpit_comment_commands", "fingerprint", "fingerprint NOT LIKE 'm1:%' AND fingerprint NOT LIKE 'l1:%'");
    // A delivered message's digest says by its own form which it is: `m1:` is this build's, `l1:` a plain one already converted,
    // and a bare 64-hex is a plain sha256 an earlier build (or main, after a rollback) wrote. Every start converts the bare ones.
    const digest = db.prepare("UPDATE manager_deliveries SET body_digest = ? WHERE delivery_id = ?");
    for (const r of rows<{ delivery_id: string; body_digest: string }>("SELECT delivery_id, body_digest FROM manager_deliveries WHERE body_digest IS NOT NULL AND body_digest NOT LIKE 'm1:%' AND body_digest NOT LIKE 'l1:%'")) {
      work.push(() => digest.run(seals.earlier(r.body_digest), r.delivery_id));
    }
    const digestsDone = this.setting<boolean>(SEALED_MARK) === true;
    if (work.length > 0 || !digestsDone) {
      const secure = db.pragma("secure_delete", { simple: true }) as number;
      db.pragma("secure_delete = ON");
      try {
        db.transaction(() => {
          for (const f of work) f();
          if (blanked) this.saveSetting(VACUUM_DUE, true);
          if (!digestsDone) this.saveSetting(SEALED_MARK, true);
        }).immediate();
      } finally {
        db.pragma(`secure_delete = ${secure}`);
      }
    }
    if (this.setting<boolean>(VACUUM_DUE) === true) {
      db.exec("VACUUM");                                 // rewrites every page: free pages hold no earlier text afterwards
      db.pragma("wal_checkpoint(TRUNCATE)");
      this.saveSetting(VACUUM_DUE, false);
    }
  }

  // The store this file answers for: the row's, or, when the file's inode isn't the one recorded with it, a new one
  // stored with this identity in one transaction — before anything is sent. A database without a row yet (new, or made
  // by a hub from before migration 25) gets this file's identity, as the original; a file whose device number alone
  // changed keeps its store and gets the new identity recorded.
  private storeOfThisFile(path: string): string {
    const identity = fileIdentity(path);
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT store, identity FROM hub_store WHERE id = 1").get() as { store: string; identity: string } | undefined;
      if (row && inodeOf(row.identity) === inodeOf(identity)) {
        if (row.identity !== identity) this.db.prepare("UPDATE hub_store SET identity = ? WHERE id = 1").run(identity);
        return row.store;
      }
      const store = randomUUID();
      this.db.prepare("INSERT INTO hub_store (id, store, identity) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET store = excluded.store, identity = excluded.identity").run(store, identity);
      if (row) log.warn(`${basename(path)} is not the file this database was made in (copied or restored?): a new store; Commands sent before stay uncertain`);
      return store;
    }).immediate();
  }

  // A hub from before migration 23 opens a database at 23 as it is and saves a task without naming state_changed_at, so
  // after a rollback and an upgrade again a task can stand at a later updated_at with an older state_changed_at than
  // its last change of state (D6 would let a Run undo that move). The events say when status, assignee or description
  // last changed (a comment, a title or a priority edit is none), and both hubs write them: a task whose updated_at is
  // past its state_changed_at takes that time. A task with no such event keeps what it has.
  private mendStateChangedAt() {
    this.db.exec(`UPDATE board_tasks SET state_changed_at = COALESCE((
        SELECT MAX(e.at) FROM board_events e WHERE e.key = board_tasks.key AND (
          json_extract(e.change, '$.kind') IN ('created', 'moved', 'assigned')
          OR (json_extract(e.change, '$.kind') = 'edited' AND json_extract(e.change, '$.description') IS NOT NULL))
      ), state_changed_at)
      WHERE state_changed_at IS NULL OR updated_at > state_changed_at`);
  }

  transaction<T>(fn: () => T, mode: "deferred" | "immediate" = "deferred"): T { return this.db.transaction(fn)[mode](); }

  // The usage writes that must stand or fall together (fix round on PR #125, finding 4c): a watch and the notice that
  // goes with it commit as one, over better-sqlite3's transaction as `transaction` above (nested calls become savepoints).
  atomically<T>(fn: () => T): T { return this.db.transaction(fn)(); }

  // One usage source row by its key (finding 5a): what a report or a reading reads, instead of scanning every row.
  usageSource(account: string, source: string, node: string): UsageSourceRow | null {
    const r = this.db.prepare("SELECT account, source, node, body FROM usage_sources WHERE account = ? AND source = ? AND node = ?").get(account, source, node) as Row | undefined;
    return r ? { account: r.account as string, source: r.source as string, node: r.node as string, body: JSON.parse(r.body as string) as UsageSourceBody } : null;
  }

  // Notice retention (finding 5c): notices older than `olderThanMs` go, and all but the newest `keep`; how many went.
  pruneUsageNotices(keep: number, olderThanMs: number, now: number): number {
    const stale = this.db.prepare("DELETE FROM usage_notices WHERE at < ?").run(now - olderThanMs).changes;
    return stale + this.db.prepare("DELETE FROM usage_notices WHERE id NOT IN (SELECT id FROM usage_notices ORDER BY at DESC, rowid DESC LIMIT ?)").run(keep).changes;
  }

  setting<T>(key: string): T | null {
    const r = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    try { return r ? (JSON.parse(r.value) as T) : null; } catch { return null; }
  }
  saveSetting(key: string, value: unknown) {
    this.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, JSON.stringify(value));
  }

  deleteSetting(key: string) {
    this.db.prepare("DELETE FROM settings WHERE key = ?").run(key);
  }

  // Append-only log (ADR-0004: every device change is recorded; ADR-0006: every Decision too).
  record(events: AuditEvent[]) {
    const ins = this.db.prepare("INSERT INTO audit (at, type, body) VALUES (?, ?, ?)");
    for (const e of events) ins.run(e.at, e.type, JSON.stringify(e));
  }
  // The audit rows of one type since a time, oldest first (AC13: the additions a device hasn't seen).
  auditOf(type: string, since: number): AuditEvent[] {
    return (this.db.prepare("SELECT body FROM audit WHERE type = ? AND at > ? ORDER BY seq").all(type, since) as Row[]).map(r => JSON.parse(r.body as string) as AuditEvent);
  }
  audit(limit = 50) {
    return (this.db.prepare("SELECT seq, at, type, body FROM audit ORDER BY seq DESC LIMIT ?").all(limit) as Row[])
      .map(r => ({ seq: r.seq as number, at: r.at as number, type: r.type as string, body: JSON.parse(r.body as string) as AuditEvent }));
  }

  // The latest Decision taken here per Escalation, so "already answered" survives a restart (E8).
  saveDecision(id: string, decision: unknown) {
    this.db.prepare("INSERT INTO decisions (escalation_id, at, body) VALUES (?, ?, ?) ON CONFLICT(escalation_id) DO UPDATE SET at = excluded.at, body = excluded.body")
      .run(id, Date.now(), JSON.stringify(decision));
  }
  decision(id: string): Decision | null {
    const row = this.db.prepare("SELECT body FROM decisions WHERE escalation_id = ?").get(id) as { body: string } | undefined;
    return row ? JSON.parse(row.body) as Decision : null;
  }
  // The time and brief version identify the Decision even across a restatement in the same tick.
  replaceDecisionIf(id: string, at: number, decision: unknown, briefVersion?: number) {
    this.db.prepare(`UPDATE decisions SET body = ? WHERE escalation_id = ? AND json_extract(body, '$.at') = ?
      AND json_extract(body, '$.briefVersion') IS ?`).run(JSON.stringify(decision), id, at, briefVersion ?? null);
  }
  dropDecisionIf(id: string, at: number, briefVersion?: number) {
    this.db.prepare(`DELETE FROM decisions WHERE escalation_id = ? AND json_extract(body, '$.at') = ?
      AND json_extract(body, '$.briefVersion') IS ?`).run(id, at, briefVersion ?? null);
  }
  // The Decisions a hub start restores (E8): every one whatever its age, since an ask can stay open far longer than a
  // week (the manager's list keeps an answered item open while it works on it; issue #20). The domain applies one only
  // to its own ask, sighted again and not asked again since (Escalations.restore). A menu on a screen (`menu-…`,
  // menuEscalationId) keeps the 7-day window: its id names a pane, and a legacy pane id comes back on a later pane, whose
  // new menu an old answer must not answer (fleet core §4: old `menu-N` rows drop out of view). SQLite's substr, not
  // LIKE, whose `_` would match any character.
  decisions(menuWindowMs = 7 * 24 * 3_600_000): { id: string; decision: unknown }[] {
    return (this.db.prepare("SELECT escalation_id, body FROM decisions WHERE substr(escalation_id, 1, 5) <> 'menu-' OR at >= ?").all(Date.now() - menuWindowMs) as Row[])
      .map(r => ({ id: r.escalation_id as string, decision: JSON.parse(r.body as string) as unknown }));
  }

  hasSavedAskState(id: string): boolean {
    return this.db.prepare(`SELECT 1 WHERE EXISTS (SELECT 1 FROM decisions WHERE escalation_id = ?)
      OR EXISTS (SELECT 1 FROM decision_later WHERE ask_id = ?)
      OR EXISTS (SELECT 1 FROM manager_deliveries WHERE escalation_id = ? AND kind = 'answer' AND state IN ${OPEN_STATES})`)
      .get(id, id, id) !== undefined;
  }

  // Answers taken back (E15, migration 47). The stored Decision goes in the same step, so no restart brings it back.
  takeBack(t: TakeBack) {
    this.transaction(() => {
      this.saveTakeBack(t);
      this.db.prepare("DELETE FROM decisions WHERE escalation_id = ?").run(t.id);
    });
  }
  saveTakeBack(t: TakeBack) {
    this.db.prepare(`INSERT OR REPLACE INTO answer_takebacks (escalation_id, count, at, taps, lines, told, lost, owed, read_before, untaps, untold, blocked)
      VALUES (@id, @count, @at, @taps, @lines, @told, @lost, @owed, @readBefore, @untaps, @untold, @blocked)`).run({
      ...t, taps: JSON.stringify(t.taps), lines: JSON.stringify(t.lines), told: JSON.stringify(t.told), lost: JSON.stringify(t.lost), untaps: JSON.stringify(t.untaps), untold: Number(t.untold), blocked: Number(t.blocked),
    });
  }
  takeBacks(): TakeBack[] {
    return (this.db.prepare("SELECT * FROM answer_takebacks").all() as Row[]).map(r => ({
      id: r.escalation_id as string, count: r.count as number, at: r.at as number, owed: r.owed as number, readBefore: r.read_before as number,
      told: JSON.parse(r.told as string) as string[], lost: JSON.parse(r.lost as string) as string[],
      taps: JSON.parse(r.taps as string) as string[], lines: JSON.parse(r.lines as string) as string[],
      untaps: JSON.parse(r.untaps as string) as [string[], string[]], untold: r.untold === 1, blocked: r.blocked === 1,
    }));
  }

  // The manager's deliveries (fleet-clients §9.1, migration 18), written before the fleet is asked, so a hub that stops
  // then still follows what it may have queued. NORMAL like every hub table (plan.md, Databases): a row a power loss
  // takes back is a delivery the hub stops following, which the node still delivers once. A second write of an id
  // changes nothing: the row of its first attempt stands.
  saveManagerDelivery(r: ManagerDeliveryRow) {
    // ON CONFLICT, not OR IGNORE: that would also swallow a CHECK on a kind or a state this table doesn't know.
    this.db.prepare(`INSERT INTO manager_deliveries (delivery_id, kind, escalation_id, ask, choice, endpoint_id, session_id, request_id, queued_at, state, updated_at, body, retry, ttl_ms, comment_target, sealed)
      VALUES (@deliveryId, @kind, @escalationId, @ask, @choice, @endpointId, @sessionId, @requestId, @queuedAt, @state, @updatedAt, @body, @retry, @ttlMs, @commentTarget, 1)
      ON CONFLICT(delivery_id) DO NOTHING`).run({ ...r, body: r.body == null ? null : this.seals.seal(r.body, deliveryContext(r.deliveryId)), retry: r.retry ?? null, ttlMs: r.ttlMs ?? null, commentTarget: r.commentTarget ?? null });
  }
  // What a later process needs to send this id again, or to know the session already has it.
  setManagerDeliveryRetry(id: string, retry: ManagerRetry | null, body: string | null, ttlMs: number | null) {
    this.db.prepare("UPDATE manager_deliveries SET body = ?, retry = ?, ttl_ms = ?, sealed = CASE sealed WHEN 1 THEN 2 ELSE 1 END WHERE delivery_id = ?").run(body == null ? null : this.seals.seal(body, deliveryContext(id)), retry, ttlMs, id);
  }
  bindManagerComment(id: string, target: string): void {
    this.db.prepare("UPDATE manager_deliveries SET comment_target = ? WHERE delivery_id = ? AND comment_target = 'unbound'").run(target, id);
  }
  releaseManagerComment(id: string, target: string): void {
    this.db.prepare("UPDATE manager_deliveries SET comment_target = 'unbound' WHERE delivery_id = ? AND comment_target = ?").run(id, target);
  }
  managerDelivery(id: string): ManagerDeliveryRow | null {
    const r = this.db.prepare("SELECT * FROM manager_deliveries WHERE delivery_id = ?").get(id) as ManagerDeliverySql | undefined;
    return r ? managerDeliveryRow(r, this.seals) : null;
  }
  // The latest delivery a request made (an answer, or a message).
  managerDeliveryOfRequest(endpointId: string, requestId: string): ManagerDeliveryRow | null {
    const r = this.db.prepare("SELECT * FROM manager_deliveries WHERE endpoint_id = ? AND request_id = ? ORDER BY queued_at DESC, length(delivery_id) DESC, delivery_id DESC LIMIT 1")
      .get(endpointId, requestId) as ManagerDeliverySql | undefined;
    return r ? managerDeliveryRow(r, this.seals) : null;
  }
  // The delivery of the answer whose Decision was taken at `queuedAt`.
  answerDelivery(escalationId: string, queuedAt: number, briefVersion?: number): ManagerDeliveryRow | null {
    // The latest attempt: of ids that share a key, the longer suffix is the higher number ("~10" after "~9"; review #12).
    const r = this.db.prepare(`SELECT * FROM manager_deliveries WHERE kind = 'answer' AND escalation_id = ? AND queued_at = ?
      AND json_extract(choice, '$.briefVersion') IS ? ORDER BY length(delivery_id) DESC, delivery_id DESC LIMIT 1`)
      .get(escalationId, queuedAt, briefVersion ?? null) as ManagerDeliverySql | undefined;
    return r ? managerDeliveryRow(r, this.seals) : null;
  }
  // Every delivery under one key: the key itself, then "<key>~2", "<key>~3" … (manager-queue.ts idFor), oldest first.
  // SQLite's substr counts characters, so the prefix is counted in code points.
  managerDeliveryAttempts(base: string): ManagerDeliveryRow[] {
    const again = `${base}~`;
    return (this.db.prepare("SELECT * FROM manager_deliveries WHERE delivery_id = ? OR substr(delivery_id, 1, ?) = ? ORDER BY queued_at, delivery_id")
      // oxlint-disable-next-line typescript/no-misused-spread -- code points on purpose: SQLite's substr counts them (above)
      .all(base, [...again].length, again) as ManagerDeliverySql[]).map(r => managerDeliveryRow(r, this.seals));
  }
  // Every delivery whose id starts with `prefix` (the answers to one ask: "hub:answer:<id>:<ask>:"), oldest first.
  managerDeliveriesWithPrefix(prefix: string): ManagerDeliveryRow[] {
    return (this.db.prepare("SELECT * FROM manager_deliveries WHERE substr(delivery_id, 1, ?) = ? ORDER BY queued_at, delivery_id")
      // oxlint-disable-next-line typescript/no-misused-spread -- code points on purpose: SQLite's substr counts them (above)
      .all([...prefix].length, prefix) as ManagerDeliverySql[]).map(r => managerDeliveryRow(r, this.seals));
  }
  // The deliveries not final yet: still to be followed.
  openManagerDeliveries(): ManagerDeliveryRow[] {
    return (this.db.prepare(`SELECT * FROM manager_deliveries WHERE state IN ${OPEN_STATES} ORDER BY queued_at, delivery_id`).all() as ManagerDeliverySql[])
      .map(r => managerDeliveryRow(r, this.seals));
  }
  // One device's messages to the manager changed since `since`, oldest first.
  commandDeliveriesOf(endpointId: string, since: number): ManagerDeliveryRow[] {
    return (this.db.prepare("SELECT * FROM manager_deliveries WHERE kind = 'command' AND endpoint_id = ? AND updated_at >= ? ORDER BY queued_at, delivery_id")
      .all(endpointId, since) as ManagerDeliverySql[]).map(r => managerDeliveryRow(r, this.seals));
  }
  setManagerDeliveryState(id: string, state: ManagerDeliveryState, at: number) {
    // Any final state (delivered, uncertain, given up): the row keeps the text's length and hash, and the text itself goes.
    if (state !== "sending" && FINAL_DELIVERY_STATES.has(state)) {
      const row = this.managerDelivery(id);
      if (row?.body) {
        const length = row.body.length;
        const digest = `m1:${this.seals.hmac(row.body, "delivered")}`;
        this.db.prepare("UPDATE manager_deliveries SET state = ?, updated_at = ?, body = NULL, body_len = ?, body_digest = ? WHERE delivery_id = ?")
          .run(state, at, length, digest, id);
        return;
      }
    }
    this.db.prepare("UPDATE manager_deliveries SET state = ?, updated_at = ? WHERE delivery_id = ?").run(state, at, id);
  }
  // Rows left final with their text (an uncertain one, before every final state cleared it): the text goes, the length
  // and the hash stay (E9).
  private sealFinalManagerDeliveries(): void {
    const finals = [...FINAL_DELIVERY_STATES];
    const rows = this.db.prepare(`SELECT delivery_id, body FROM manager_deliveries WHERE body IS NOT NULL AND state IN (${finals.map(() => "?").join(",")})`)
      .all(...finals) as { delivery_id: string; body: string }[];
    const clear = this.db.prepare("UPDATE manager_deliveries SET body = NULL, body_len = ?, body_digest = ? WHERE delivery_id = ?");
    for (const r of rows) {
      const text = deliveryText(r, this.seals);                     // null: sealed with a key this hub does not have, so no length or hash to keep
      clear.run(text?.length ?? null, text === null ? null : `m1:${this.seals.hmac(text, "delivered")}`, r.delivery_id);
    }
  }
  dropManagerDelivery(id: string) { this.db.prepare("DELETE FROM manager_deliveries WHERE delivery_id = ?").run(id); }
  // Rows last changed before `before` (the node keeps a final delivery 7 days, spec §4.3; the hub keeps its row as long).
  pruneManagerDeliveries(before: number): number {
    return this.db.prepare("DELETE FROM manager_deliveries WHERE updated_at < ?").run(before).changes;
  }

  // Retention (ADR-0008, A8; the policy is in application/retention.ts): pairing tokens expired or redeemed before
  // `before`, and sessions ended (or, never ended, last seen) before `before`. Returns how many went.
  pruneTokens(before: number): number {
    return this.db.prepare(`DELETE FROM pairing_tokens WHERE (redeemed_at IS NOT NULL AND redeemed_at < @before)
      OR (redeemed_at IS NULL AND expires_at < @before)`).run({ before }).changes;
  }
  pruneSessions(before: number): number {
    return this.db.prepare(`DELETE FROM sessions WHERE (ended_at IS NOT NULL AND ended_at < @before)
      OR (ended_at IS NULL AND last_seen_at < @before)`).run({ before }).changes;
  }

  // S5: a request id's record, written "started" before typing and "done" after; kept 24 hours. `typedAt`: the node's
  // own time of the typing (fleet core §3.1), null for a row from before it was kept. `workerId`: the worker an answer
  // went to (null for a send, whose repeat names its worker itself).
  send(key: string): SendRow | null {
    const r = this.db.prepare(`SELECT ${SEND_COLUMNS} FROM sends WHERE key = ?`).get(key) as SendRowSql | undefined;
    return r ? sendRow(r) : null;
  }
  // An escalation answer, written "started" before it is typed, as a send is (fleet core §3.1; final review C1 and its
  // follow-up): under its answer key, with the worker it goes to and the request that sends it ("<endpoint>:<request
  // id>") and the session under it, so a row settled later is recorded with its own sender's provenance (A1), and the
  // option's label as the ask showed it, so an answer found typed for an earlier version keeps that version's label
  // (E9); its store and store sequence once its node answers (setSendStore). A repeat by either finds it and asks that
  // node (SteeringService's settle) instead of typing it again, after a hub that stopped while typing it too. False if a
  // row for the key is there already.
  startAnswer(key: string, at: number, o: { workerId: string | null; request: string; session?: string | null; label?: string | null }): boolean {
    return this.db.prepare("INSERT OR IGNORE INTO sends (key, state, at, worker_id, request, request_session, label) VALUES (?, 'started', ?, ?, ?, ?, ?)")
      .run(key, at, o.workerId, o.request, o.session ?? null, o.label ?? null).changes === 1;
  }
  // The answer a request sent, if any (its row, under its answer key). A request can hold rows for two versions of an
  // ask (asked again in between, its first never started): the one it wrote last, by insertion, never by the hub's
  // clock, which may step back between the two (rounds 3.6 and 4.9 of the PR #55 review). A new row's rowid is one past
  // the largest in the table (https://www.sqlite.org/autoinc.html, read 2026-10-13), so it is above every row still
  // there; the hub runs no VACUUM, the one command that may renumber them (https://www.sqlite.org/lang_vacuum.html).
  sendOfRequest(request: string): SendRow | null {
    const r = this.db.prepare(`SELECT ${SEND_COLUMNS} FROM sends WHERE request = ? ORDER BY rowid DESC LIMIT 1`).get(request) as SendRowSql | undefined;
    return r ? sendRow(r) : null;
  }
  // Every answer to one ask kept here (24 hours), whatever its choice: the rows whose answer key starts with `prefix`
  // (escalation-service.ts askPrefix), in the order they were written, by insertion as sendOfRequest's, never by the
  // hub's clock (round 5.4): what an answer settles before it is typed (E8), the first written first. A range of the
  // primary key, never a scan of every send (round 3.7 of the PR #55 review): the keys from the prefix up to the prefix
  // with its last character one higher (keysPast).
  answersOfAsk(prefix: string): SendRow[] {
    return (this.db.prepare(`SELECT ${SEND_COLUMNS} FROM sends WHERE key >= ? AND key < ? ORDER BY rowid`)
      .all(prefix, keysPast(prefix)) as SendRowSql[]).map(sendRow);
  }
  // The store of the node a send went to (fleet core §3.1), kept with its row: only that store can say it never started.
  // With it, the store sequence its answer gave (null when unknown): a lower one from that store later means its
  // database went backwards (final review I2).
  setSendStore(key: string, store: string, storeSeq: number | null = null) {
    this.db.prepare("UPDATE sends SET node_store = ?, node_store_seq = ? WHERE key = ?").run(store, storeSeq, key);
  }
  startSend(key: string, at: number): boolean {
    return this.db.prepare("INSERT OR IGNORE INTO sends (key, state, at) VALUES (?, 'started', ?)").run(key, at).changes === 1;
  }
  finishSend(key: string, typedAt: number) { this.db.prepare("UPDATE sends SET state = 'done', outcome = 'typed', typed_at = ? WHERE key = ?").run(typedAt, key); }
  dropSend(key: string) { this.db.prepare("DELETE FROM sends WHERE key = ?").run(key); }
  pruneSends(now: number, keepMs = 24 * 3_600_000): number {
    return this.db.prepare("DELETE FROM sends WHERE at < ?").run(now - keepMs).changes;
  }

  // When an ask that has no message of its own (a list item without buttons, a menu on a screen) was first seen: kept so
  // its answer key (escalation-service.ts answerKey) is the same after a restart. Keyed by the ask's own identity.
  askFirstSeen(): Map<string, number> {
    return new Map((this.db.prepare("SELECT key, at FROM ask_first_seen").all() as { key: string; at: number }[]).map(r => [r.key, r.at]));
  }
  setAskFirstSeen(key: string, at: number) { this.db.prepare("INSERT OR REPLACE INTO ask_first_seen (key, at) VALUES (?, ?)").run(key, at); }
  dropAskFirstSeen(key: string) { this.db.prepare("DELETE FROM ask_first_seen WHERE key = ?").run(key); }

  // The images the principal pasted (S1, S2): kept so an attach works after a restart, within the upload's day.
  saveUpload(u: Upload) {
    this.db.prepare("INSERT OR REPLACE INTO uploads (id, endpoint_id, path, mime, size, at) VALUES (?, ?, ?, ?, ?, ?)").run(u.id, u.endpointId, u.path, u.mime, u.size, u.at);
  }
  upload(id: string): Upload | undefined {
    const r = this.db.prepare("SELECT * FROM uploads WHERE id = ?").get(id) as Row | undefined;
    return r ? { id: r.id as string, endpointId: endpointId(r.endpoint_id as string), path: r.path as string, mime: r.mime as Upload["mime"], size: r.size as number, at: r.at as number } : undefined;
  }
  pruneUploads(before: number): number { return this.db.prepare("DELETE FROM uploads WHERE at < ?").run(before).changes; }

  // One transcription per endpoint, recording and language (ADR-0021). The body is the domain row. A row this hub
  // did not write is skipped rather than guessed at. The endpoint is part of the key, so two devices keep their own rows.
  transcriptions(): Transcription[] {
    const rows = this.db.prepare("SELECT body FROM transcriptions").all() as { body: string }[];
    const out: Transcription[] = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.body) as Transcription;
        if (parsed && typeof parsed.id === "string" && parsed.recording) out.push(parsed);
      } catch { /* a row from somewhere else */ }
    }
    return out;
  }
  saveTranscription(row: Transcription) {
    const endpointId = "endpointId" in row && typeof row.endpointId === "string" ? row.endpointId : "";
    this.db.prepare(`INSERT INTO transcriptions (id, recording_kind, recording_id, language, endpoint_id, accepted_at, body)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id, recording_kind, recording_id, language, endpoint_id) DO UPDATE SET accepted_at = excluded.accepted_at, body = excluded.body`)
      .run(row.id, row.recording.kind, row.recording.id, row.language, endpointId, row.acceptedAt, JSON.stringify(row));
  }

  // Reading (ADR-0008 phase D): one read mark per conversation (the forward-only rule is the domain's, O7), and mute.
  readMarks(): Record<string, number> {
    return Object.fromEntries((this.db.prepare("SELECT conversation, at FROM read_marks").all() as { conversation: string; at: number }[]).map(r => [r.conversation, r.at]));
  }
  // At most READ_MARKS_KEPT marks, the latest: every hello sends them all, and any name can be marked (review L6).
  saveReadMark(conversation: string, at: number) {
    this.db.prepare("INSERT INTO read_marks (conversation, at) VALUES (?, ?) ON CONFLICT(conversation) DO UPDATE SET at = excluded.at").run(conversation, at);
    this.db.prepare("DELETE FROM read_marks WHERE conversation NOT IN (SELECT conversation FROM read_marks ORDER BY at DESC LIMIT ?)").run(READ_MARKS_KEPT);
  }
  mutedConversations(): string[] {
    return (this.db.prepare("SELECT conversation FROM conversation_prefs WHERE muted = 1 ORDER BY conversation").all() as { conversation: string }[]).map(r => r.conversation);
  }
  // "Last caught up" (ADR-0009, C7): one time, in the settings table; the forward-only rule is the domain's.
  caughtUpAt(): number | null { const v = this.setting<unknown>("caught_up_at"); return typeof v === "number" ? v : null; }
  saveCaughtUp(at: number) { this.saveSetting("caught_up_at", at); }
  setMuted(conversation: string, muted: boolean) {
    if (!muted) { this.db.prepare("DELETE FROM conversation_prefs WHERE conversation = ?").run(conversation); return; }
    this.db.prepare("INSERT INTO conversation_prefs (conversation, muted) VALUES (?, 1) ON CONFLICT(conversation) DO UPDATE SET muted = 1").run(conversation);
  }

  #person(r: Row): Person {
    return {
      id: r.id as string, name: r.name as string, shortName: r.short_name as string,
      email: r.email as string | null, role: r.role as string | null, state: r.state as Person["state"],
      invitedAt: r.invited_at as number, joinedAt: r.joined_at as number | null,
      removedAt: r.removed_at as number | null, invitedBy: r.invited_by as string,
    };
  }
  person(id: string): Person | null {
    const row = this.db.prepare("SELECT * FROM people WHERE id = ?").get(id) as Row | undefined;
    return row ? this.#person(row) : null;
  }
  people(): Person[] {
    return (this.db.prepare("SELECT * FROM people ORDER BY invited_at, id").all() as Row[]).map(row => this.#person(row));
  }
  savePerson(person: Person): void {
    this.db.prepare(`INSERT INTO people (id, name, short_name, email, role, state, invited_at, joined_at, removed_at, invited_by)
      VALUES (@id, @name, @shortName, @email, @role, @state, @invitedAt, @joinedAt, @removedAt, @invitedBy)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, short_name = excluded.short_name, email = excluded.email,
        role = excluded.role, state = excluded.state, joined_at = excluded.joined_at, removed_at = excluded.removed_at`).run(person);
  }
  saveInvitation(invitation: StoredInvitation): void {
    this.db.prepare(`INSERT INTO invitations (id, person_id, token_id, code_hash, topic_id, invited_at)
      VALUES (@id, @personId, @tokenId, @codeHash, @topicId, @invitedAt)`).run(invitation);
  }
  // A person who has paired a device (the audit's PersonPaired, which retention keeps) needs no link: their invitation never lapses,
  // whichever invitation it is, and the token row may be gone too (retention deletes a used token after 30 days).
  static readonly #PAIRED = "EXISTS (SELECT 1 FROM audit a WHERE a.type = 'PersonPaired' AND json_extract(a.body, '$.personId') = i.person_id)";
  pendingInvitations(now: number): Pick<StoredInvitation, "id" | "personId" | "topicId" | "invitedAt">[] {
    return this.db.prepare(`SELECT i.id, i.person_id AS personId, i.topic_id AS topicId, i.invited_at AS invitedAt
      FROM invitations i JOIN people p ON p.id = i.person_id LEFT JOIN pairing_tokens t ON t.id = i.token_id
      WHERE i.withdrawn_at IS NULL AND p.state = 'invited'
        AND (t.id IS NULL OR t.redeemed_at IS NOT NULL OR ${Store.#PAIRED} OR (t.expires_at > t.issued_at AND t.expires_at > ?))
      ORDER BY i.invited_at, i.id`).all(now) as StoredInvitation[];
  }
  /**
   * One person's invitations that can still be accepted: not withdrawn, the person still invited. While the link is unused it must
   * be neither lapsed nor withdrawn, and `expiresAt` is when it lapses. Once the person has paired a device the invitation does not
   * lapse, and the token row may be gone, so the list never reads it then: no `expiresAt`. The owner's list (`pendingInvitations`) is the same set.
   */
  pendingInvitationsOf(personId: string, now: number): (Pick<StoredInvitation, "id" | "topicId" | "invitedAt"> & { expiresAt: number | null })[] {
    const rows = this.db.prepare(`SELECT i.id, i.topic_id AS topicId, i.invited_at AS invitedAt,
        CASE WHEN t.id IS NOT NULL AND t.redeemed_at IS NULL AND NOT ${Store.#PAIRED} THEN t.expires_at END AS expiresAt
      FROM invitations i JOIN people p ON p.id = i.person_id LEFT JOIN pairing_tokens t ON t.id = i.token_id
      WHERE i.person_id = ? AND i.withdrawn_at IS NULL AND p.state = 'invited'
        AND (t.id IS NULL OR t.redeemed_at IS NOT NULL OR ${Store.#PAIRED} OR (t.expires_at > t.issued_at AND t.expires_at > ?))
      ORDER BY i.invited_at, i.id`).all(personId, now) as (Pick<StoredInvitation, "id" | "topicId" | "invitedAt"> & { expiresAt: number | null })[];
    return rows;
  }
  withdrawInvitations(personId: string, now: number): void {
    this.db.prepare(`UPDATE pairing_tokens SET expires_at = issued_at
      WHERE person_id = ? AND redeemed_at IS NULL AND expires_at > issued_at`).run(personId);
    this.db.prepare("UPDATE invitations SET withdrawn_at = ? WHERE person_id = ? AND withdrawn_at IS NULL").run(now, personId);
  }
  auditHead(): number {
    return (this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM audit").get() as { seq: number }).seq;
  }
  peopleChanges(after: number, through: number): PersonChange[] {
    return (this.db.prepare(`SELECT body FROM audit WHERE seq > ? AND seq <= ?
      AND type IN ('PersonInvited', 'PersonPaired', 'PersonRemoved') ORDER BY seq`).all(after, through) as { body: string }[])
      .map(row => JSON.parse(row.body) as PersonChange);
  }

  saveToken(t: PairingToken) {
    this.db.prepare(`INSERT INTO pairing_tokens (id, secret_hash, issued_by, code, issued_at, expires_at, redeemed_at, redeemed_by, person_id)
      VALUES (@id, @secretHash, @issuedBy, @code, @issuedAt, @expiresAt, @redeemedAt, @redeemedBy, @personId)
      ON CONFLICT(id) DO UPDATE SET redeemed_at = excluded.redeemed_at, redeemed_by = excluded.redeemed_by, expires_at = excluded.expires_at`)
      .run({ ...t, personId: t.personId ?? null, issuedBy: JSON.stringify(t.issuedBy) });
  }
  tokenBySecretHash(hash: string): PairingToken | null {
    return this.#token(this.db.prepare(`SELECT t.*, i.code_hash FROM pairing_tokens t LEFT JOIN invitations i ON i.token_id = t.id WHERE t.secret_hash = ?`).get(hash) as Row | undefined);
  }
  // The tokens an Endpoint issued that are neither used nor past their time (whole-branch review M1).
  openTokensIssuedBy(endpointId: string, now: number): PairingToken[] {
    return (this.db.prepare("SELECT * FROM pairing_tokens WHERE redeemed_at IS NULL AND expires_at > ? AND json_extract(issued_by, '$.endpointId') = ?")
      .all(now, endpointId) as Row[]).flatMap(r => this.#token(r) ?? []);
  }
  token(id: string): PairingToken | null {
    return this.#token(this.db.prepare(`SELECT t.*, i.code_hash FROM pairing_tokens t LEFT JOIN invitations i ON i.token_id = t.id WHERE t.id = ?`).get(id) as Row | undefined);
  }
  #token(r: Row | undefined): PairingToken | null {
    return r ? {
      id: pairingTokenId(r.id as string), secretHash: r.secret_hash as string, issuedBy: JSON.parse(r.issued_by as string),
      ...(typeof r.person_id === "string" ? { personId: r.person_id } : {}),
      ...(typeof r.code_hash === "string" ? { codeHash: r.code_hash } : {}),
      code: (r.code as string | null) ?? null, issuedAt: r.issued_at as number, expiresAt: r.expires_at as number,
      redeemedAt: (r.redeemed_at as number | null) ?? null,
      redeemedBy: r.redeemed_by === null ? null : endpointId(r.redeemed_by as string),
    } : null;
  }

  // Link requests (ADR-0008 phase E, AC11). `identity`: the hub identity the approving device had pinned, and its
  // proof (an HMAC under a key only the two devices saw), handed to the new device for its fingerprint check.
  // `app`: the Mac that asked, by name and install id (S8b); a request without one is a web device's. It is set when
  // the request is made and never changed by a later answer.
  saveLink(r: LinkRequest, identity: { pinned: string; proof: string } | null = null, app: LinkApp | null = null) {
    this.db.prepare(`INSERT INTO link_requests (id, secret_hash, token_secret_hash, code, created_at, expires_at, state, requester, token_id, decided_by, pinned, proof, app_device, install_id)
      VALUES (@id, @secretHash, @tokenSecretHash, @code, @createdAt, @expiresAt, @state, @requester, @tokenId, @decidedBy, @pinned, @proof, @appDevice, @installId)
      ON CONFLICT(id) DO UPDATE SET state = excluded.state, token_id = excluded.token_id, decided_by = excluded.decided_by,
        pinned = COALESCE(excluded.pinned, link_requests.pinned), proof = COALESCE(excluded.proof, link_requests.proof)`)
      .run({
        ...r, requester: JSON.stringify(r.requester), pinned: identity?.pinned ?? null, proof: identity?.proof ?? null,
        appDevice: app?.device ?? null, installId: app?.installId ?? null,
      });
  }
  link(id: string): { request: LinkRequest; identity: { pinned: string; proof: string } | null; app: LinkApp | null } | null {
    const r = this.db.prepare("SELECT * FROM link_requests WHERE id = ?").get(id) as Row | undefined;
    if (!r) return null;
    const identity = typeof r.pinned === "string" && typeof r.proof === "string" ? { pinned: r.pinned, proof: r.proof } : null;
    const app = typeof r.app_device === "string" ? { device: r.app_device, installId: typeof r.install_id === "string" ? r.install_id : null } : null;
    return { request: linkFrom(r), identity, app };
  }
  openLinks(): LinkRequest[] {
    return (this.db.prepare("SELECT * FROM link_requests WHERE state = 'open'").all() as Row[]).map(linkFrom);
  }
  pruneLinks(before: number): number {
    return this.transaction(() => {
      const links = this.db.prepare("DELETE FROM link_requests WHERE expires_at < ?").run(before).changes;
      this.db.prepare("DELETE FROM app_link_collections WHERE link_id NOT IN (SELECT id FROM link_requests)").run();
      return links;
    });
  }

  hasAppLinkCollection(id: string): boolean {
    return this.db.prepare("SELECT 1 FROM app_link_collections WHERE link_id = ?").get(id) !== undefined;
  }
  saveAppLinkCollection(id: string, tokenHash: string, endpointId: string, until: number) {
    this.db.prepare("INSERT INTO app_link_collections (link_id, token_hash, endpoint_id, pending_until) VALUES (?, ?, ?, ?)")
      .run(id, tokenHash, endpointId, until);
  }
  pendingAppLink(tokenHash: string, now: number): { id: string; endpointId: string } | null {
    const row = this.db.prepare("SELECT link_id, endpoint_id FROM app_link_collections WHERE token_hash = ? AND pending_until > ?")
      .get(tokenHash, now) as Row | undefined;
    return row ? { id: row.link_id as string, endpointId: row.endpoint_id as string } : null;
  }
  // Keep the collection marker so a lost, expired or consumed answer cannot be collected again.
  clearPendingAppLink(id: string) {
    this.db.prepare("UPDATE app_link_collections SET endpoint_id = NULL, pending_until = NULL WHERE link_id = ?").run(id);
  }
  expirePendingAppLinks(now: number) {
    this.db.prepare("UPDATE app_link_collections SET endpoint_id = NULL, pending_until = NULL WHERE pending_until <= ?").run(now);
  }

  // Push subscriptions (ADR-0008 phase F, N4): at most one per Endpoint, as the browser gave it.
  savePushSubscription(endpointId: string, s: { endpoint: string; p256dh: string; auth: string }, at: number) {
    this.db.prepare(`INSERT INTO push_subscriptions (endpoint_id, url, p256dh, auth, at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(endpoint_id) DO UPDATE SET url = excluded.url, p256dh = excluded.p256dh, auth = excluded.auth, at = excluded.at`)
      .run(endpointId, s.endpoint, s.p256dh, s.auth, at);
  }
  pushSubscriptions(): { endpointId: string; endpoint: string; p256dh: string; auth: string }[] {
    return (this.db.prepare("SELECT endpoint_id, url, p256dh, auth FROM push_subscriptions ORDER BY at").all() as Row[])
      .map(r => ({ endpointId: r.endpoint_id as string, endpoint: r.url as string, p256dh: r.p256dh as string, auth: r.auth as string }));
  }
  deletePushSubscription(endpointId: string): boolean {
    return this.db.prepare("DELETE FROM push_subscriptions WHERE endpoint_id = ?").run(endpointId).changes > 0;
  }

  saveEndpoint(e: Endpoint) {
    // An app reuses the phone's passkey. credential_id stays unique for the phone login looks up, so the app row
    // keeps that passkey id in approved_credential_id and a distinct credential_id of its own.
    const app = e.kind === "app";
    // An app reuses the phone's passkey, which stays unique on the phone row. The app's own credential_id is a
    // random base64url id no authenticator holds, so a hub from before this column still treats it as a passkey id.
    const credentialId = app ? randomBytes(32).toString("base64url") : e.credential.id;
    this.db.prepare(`INSERT INTO endpoints (id, name, credential_id, public_key, counter, transports, paired_at, paired_with, last_seen_at, revoked_at, kind, approved_credential_id, person_id)
      VALUES (@id, @name, @credentialId, @publicKey, @counter, @transports, @pairedAt, @pairedWith, @lastSeenAt, @revokedAt, @kind, @approved, @personId)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, counter = excluded.counter,
        last_seen_at = excluded.last_seen_at, revoked_at = excluded.revoked_at,
        kind = excluded.kind, approved_credential_id = excluded.approved_credential_id`)
      .run({
        id: e.id, personId: e.personId ?? null, name: e.name, credentialId, publicKey: Buffer.from(e.credential.publicKey),
        counter: e.credential.counter, transports: JSON.stringify(e.credential.transports),
        pairedAt: e.pairedAt, pairedWith: e.pairedWith, lastSeenAt: e.lastSeenAt, revokedAt: e.revokedAt,
        kind: app ? "app" : "phone", approved: app ? e.credential.id : null,
      });
  }
  #endpoint(r: Row): Endpoint {
    const approved = r.approved_credential_id;
    const app = r.kind === "app" && typeof approved === "string" && approved !== "";
    const endpoint: Endpoint = {
      id: endpointId(r.id as string), name: r.name as string,
      credential: {
        id: app ? approved : r.credential_id as string, publicKey: new Uint8Array(r.public_key as Buffer),
        counter: r.counter as number, transports: JSON.parse(r.transports as string) as string[],
      },
      pairedAt: r.paired_at as number, pairedWith: pairingTokenId(r.paired_with as string),
      lastSeenAt: (r.last_seen_at as number | null) ?? null, revokedAt: (r.revoked_at as number | null) ?? null,
    };
    if (app) endpoint.kind = "app";
    if (typeof r.person_id === "string") endpoint.personId = r.person_id;
    return endpoint;
  }
  endpoint(id: string): Endpoint | null {
    const r = this.db.prepare("SELECT * FROM endpoints WHERE id = ?").get(id) as Row | undefined;
    return r ? this.#endpoint(r) : null;
  }
  endpointByCredential(credentialId: string): Endpoint | null {
    const r = this.db.prepare("SELECT * FROM endpoints WHERE credential_id = ? ORDER BY CASE kind WHEN 'app' THEN 1 ELSE 0 END").get(credentialId) as Row | undefined;
    return r ? this.#endpoint(r) : null;
  }
  // The phone row (credential_id) and every Mac it approved (approved_credential_id).
  endpointsHolding(credentialId: string): Endpoint[] {
    return (this.db.prepare("SELECT * FROM endpoints WHERE revoked_at IS NULL AND (credential_id = ? OR approved_credential_id = ?)").all(credentialId, credentialId) as Row[])
      .map(r => this.#endpoint(r));
  }
  appsApprovedBy(credentialId: string): Endpoint[] {
    return (this.db.prepare("SELECT * FROM endpoints WHERE kind = 'app' AND approved_credential_id = ? AND revoked_at IS NULL").all(credentialId) as Row[])
      .map(r => this.#endpoint(r));
  }
  // Active Macs that signed in with this install id. The column is not part of the domain row.
  appsByInstall(installId: string): Endpoint[] {
    return (this.db.prepare("SELECT * FROM endpoints WHERE kind = 'app' AND install_id = ? AND revoked_at IS NULL").all(installId) as Row[])
      .map(r => this.#endpoint(r));
  }
  setInstallId(id: string, installId: string): void {
    this.db.prepare("UPDATE endpoints SET install_id = ? WHERE id = ?").run(installId, id);
  }
  endpoints(): Endpoint[] {
    return (this.db.prepare("SELECT * FROM endpoints ORDER BY paired_at").all() as Row[]).map(r => this.#endpoint(r));
  }
  personEndpoints(personId: string | null): Endpoint[] {
    return (this.db.prepare("SELECT * FROM endpoints WHERE person_id IS ? ORDER BY paired_at").all(personId) as Row[]).map(row => this.#endpoint(row));
  }
  activeEndpointCount(personId: string | null = null): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM endpoints WHERE person_id IS ? AND revoked_at IS NULL")
      .get(personId) as { n: number }).n;
  }
  recentOwnerSessions(since: number, now: number): Session[] {
    return (this.db.prepare(`SELECT s.* FROM sessions s JOIN endpoints e ON e.id = s.endpoint_id
      WHERE e.person_id IS NULL AND e.revoked_at IS NULL AND s.ended_at IS NULL
        AND s.verified_at > ? AND s.verified_at <= ?`).all(since, now) as Row[]).map(row => this.#session(row));
  }

  saveSession(s: Session) {
    this.db.prepare(`INSERT INTO sessions (id, endpoint_id, started_at, last_seen_at, verified_at, ended_at, end_reason)
      VALUES (@id, @endpointId, @startedAt, @lastSeenAt, @verifiedAt, @endedAt, @endReason)
      ON CONFLICT(id) DO UPDATE SET last_seen_at = excluded.last_seen_at, verified_at = excluded.verified_at,
        ended_at = excluded.ended_at, end_reason = excluded.end_reason`)
      .run(s);
  }
  touchDevice(session: Session, at: number): boolean {
    return this.transaction(() => {
      // A console revocation may have committed since authenticate read this session.
      const touched = this.db.prepare("UPDATE sessions SET last_seen_at = MAX(last_seen_at, ?) WHERE id = ? AND ended_at IS NULL")
        .run(at, session.id);
      if (touched.changes === 0) return false;
      this.db.prepare("UPDATE endpoints SET last_seen_at = MAX(COALESCE(last_seen_at, 0), ?) WHERE id = ? AND revoked_at IS NULL")
        .run(at, session.endpointId);
      return true;
    });
  }
  #session(r: Row): Session {
    return {
      id: sessionId(r.id as string), endpointId: endpointId(r.endpoint_id as string),
      startedAt: r.started_at as number, lastSeenAt: r.last_seen_at as number,
      verifiedAt: (r.verified_at as number | null) ?? (r.started_at as number),
      endedAt: (r.ended_at as number | null) ?? null, endReason: (r.end_reason as Session["endReason"]) ?? null,
    };
  }
  session(id: string): Session | null {
    const r = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as Row | undefined;
    return r ? this.#session(r) : null;
  }
  openSessionsOf(endpoint: string): Session[] {
    return (this.db.prepare("SELECT * FROM sessions WHERE endpoint_id = ? AND ended_at IS NULL").all(endpoint) as Row[]).map(r => this.#session(r));
  }

  // The board (ADR-0015): every task, its events in order, and the key counter (B7: a number is never given twice).
  tasks(): Task[] {
    return (this.db.prepare("SELECT * FROM board_tasks ORDER BY n").all() as Row[]).map(taskFrom);
  }
  // The tasks the board shows: every open one, and Done since `doneAfter` (a week, DONE_SHOWN_MS).
  shownTasks(doneAfter: number): Task[] {
    return (this.db.prepare("SELECT * FROM board_tasks WHERE status != 'done' OR done_at > ? ORDER BY n").all(doneAfter) as Row[]).map(r => this.#withWaits(taskFrom(r)));
  }
  // The tasks in progress now (B5), by the (status, assignee) index.
  tasksInProgress(): Task[] {
    return (this.db.prepare("SELECT * FROM board_tasks WHERE status = 'doing' ORDER BY n").all() as Row[]).map(taskFrom);
  }
  // Every task in one status (the proof timer asks for review), ordered by the board's own number.
  tasksIn(status: TaskStatus): Task[] {
    return (this.db.prepare("SELECT * FROM board_tasks WHERE status = ? ORDER BY n").all(status) as Row[]).map(r => this.#withWaits(taskFrom(r)));
  }
  taskInProgressOf(lane: string): Task | null {
    const r = this.db.prepare("SELECT * FROM board_tasks WHERE status = 'doing' AND assignee = ? ORDER BY n LIMIT 1").get(lane) as Row | undefined;
    return r ? taskFrom(r) : null;
  }
  // A lane's open tasks (every status but done): what the board's own moves read for that lane (ADR-0032, D1 to D4).
  openTasksOf(lane: string): Task[] {
    return (this.db.prepare("SELECT * FROM board_tasks WHERE assignee = ? AND status <> 'done' ORDER BY n").all(lane) as Row[]).map(r => this.#withWaits(taskFrom(r)));
  }
  task(key: string): Task | null {
    const r = this.db.prepare("SELECT * FROM board_tasks WHERE key = ?").get(key) as Row | undefined;
    return r ? this.#withWaits(taskFrom(r)) : null;
  }
  // B18 (ADR-0038), B19 (ADR-0040): a blocked task's waits and decision deadline are the ones its latest move named,
  // read from that event. The record is the one place they live, so no column can keep what an older hub's later block
  // knew nothing of (an older hub's block writes a move without them, and that move is then the latest).
  #withWaits(t: Task): Task {
    if (t.status !== "blocked") return t;
    const r = this.db.prepare("SELECT change FROM board_events WHERE key = ? AND json_extract(change, '$.kind') = 'moved' ORDER BY rev DESC LIMIT 1").get(t.key) as Row | undefined;
    if (!r) return t;
    const change = JSON.parse(r.change as string) as { to?: string; waits?: unknown; decisionDue?: unknown };
    const waits = change.to === "blocked" && Array.isArray(change.waits) && change.waits.length > 0 ? change.waits as NonNullable<Task["waits"]> : undefined;
    const decisionDue = change.to === "blocked" && typeof change.decisionDue === "number" ? change.decisionDue : undefined;
    return { ...t, ...(waits !== undefined ? { waits } : {}), ...(decisionDue !== undefined ? { decisionDue } : {}) };
  }
  // The next task number, and taking it: the counter only grows, and is written in the same transaction as the task,
  // only once the task is accepted (a refused filing burns no number).
  peekTaskNumber(): number { return (this.setting<number>("board_counter") ?? 0) + 1; }
  takeTaskNumber(n: number) {
    if (n !== this.peekTaskNumber()) throw new Error(`task number ${n} is not the next one`);
    this.saveSetting("board_counter", n);
  }
  saveTask(t: Task) {
    this.db.prepare(`INSERT INTO board_tasks (key, n, title, description, status, assignee, priority, blocked_reason, created_at, updated_at, state_changed_at, created_by, rev, done_at, comments)
      VALUES (@key, @n, @title, @description, @status, @assignee, @priority, @blockedReason, @createdAt, @updatedAt, @stateChangedAt, @createdBy, @rev, @doneAt, @comments)
      ON CONFLICT(key) DO UPDATE SET title = excluded.title, description = excluded.description, status = excluded.status, assignee = excluded.assignee,
        priority = excluded.priority, blocked_reason = excluded.blocked_reason, updated_at = excluded.updated_at, state_changed_at = excluded.state_changed_at, rev = excluded.rev, done_at = excluded.done_at, comments = excluded.comments`)
      .run({ ...withoutWaits(t), createdBy: JSON.stringify(t.createdBy) });
  }
  saveTaskEvent(e: TaskEvent) {
    this.db.prepare("INSERT INTO board_events (key, rev, at, actor, change) VALUES (?, ?, ?, ?, ?)").run(e.key, e.rev, e.at, JSON.stringify(e.actor), JSON.stringify(e.change));
  }
  taskEvents(key: string): TaskEvent[] {
    return (this.db.prepare("SELECT key, rev, at, actor, change FROM board_events WHERE key = ? ORDER BY rev").all(key) as Row[])
      .map(r => ({ key: r.key as Task["key"], rev: r.rev as number, at: r.at as number, actor: JSON.parse(r.actor as string) as TaskEvent["actor"], change: JSON.parse(r.change as string) as TaskEvent["change"] }));
  }

  // The board's merge records (B11): one row per recorded merge of a task's PR. The same record again (a replayed
  // action) changes nothing; the row as it was first written stands.
  saveMerge(key: string, m: MergeRecord) {
    this.db.prepare("INSERT OR IGNORE INTO board_merges (key, repo, sha, at, by, override) VALUES (?, ?, ?, ?, ?, ?)")
      .run(key, m.repo, m.sha, m.at, m.by, m.override);
  }
  mergesOf(key: string): MergeRecord[] {
    return (this.db.prepare("SELECT repo, sha, at, by, override FROM board_merges WHERE key = ? ORDER BY at, sha").all(key) as Row[]).map(mergeFrom);
  }
  allMerges(): Map<string, MergeRecord[]> {
    const all = new Map<string, MergeRecord[]>();
    for (const r of this.db.prepare("SELECT key, repo, sha, at, by, override FROM board_merges ORDER BY key, at, sha").all() as Row[]) {
      const list = all.get(r.key as string) ?? [];
      list.push(mergeFrom(r));
      all.set(r.key as string, list);
    }
    return all;
  }
  // Done accepted while a merge was not live (B11): the reason lands on that task's morndo/morndo merges that carry no
  // override yet. Other repositories' rows are never touched: their merges never held done.
  overrideMerges(key: string, reason: string) {
    this.db.prepare("UPDATE board_merges SET override = ? WHERE key = ? AND lower(repo) = 'morndo/morndo' AND override IS NULL").run(reason, key);
  }
  // A wrong record cleared (B11): the one row this (task, repo, sha) names, and no other; the repo matches without
  // regard to case, as the domain matches it.
  deleteMerge(key: string, repo: string, sha: string) {
    this.db.prepare("DELETE FROM board_merges WHERE key = ? AND lower(repo) = lower(?) AND sha = ?").run(key, repo, sha);
  }

  // The board's proof results (B14, ADR-0035): one row per reference of a brief, `brief_rev` the rev of the `briefed`
  // event it belongs to, so rows of two rounds of work are kept apart. Results are rows, not events, so nothing here
  // ever touches board_tasks or board_events; all three are plain statements, and the caller decides about transactions.

  // One pending row per reference of a brief just filed. INSERT OR IGNORE: a row that exists (a replayed filing after a
  // crash between the event and this) stands, its state as it was checked.
  seedProofs(key: string, briefRev: number, refs: readonly string[], at: number) {
    const ins = this.db.prepare("INSERT OR IGNORE INTO board_proofs (key, brief_rev, ref, state, detail, checked_at) VALUES (?, ?, ?, 'pending', NULL, ?)");
    for (const ref of refs) ins.run(key, briefRev, ref, at);
  }
  // A reference's state as the hub read it: the row of (key, brief_rev, ref), replaced whole.
  saveProofResult(key: string, briefRev: number, r: RefResult) {
    this.db.prepare(`INSERT INTO board_proofs (key, brief_rev, ref, state, detail, checked_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(key, brief_rev, ref) DO UPDATE SET state = excluded.state, detail = excluded.detail, checked_at = excluded.checked_at`)
      .run(key, briefRev, r.ref, r.state, r.detail, r.checkedAt);
  }
  // The results of one brief, ordered by ref. A row whose state is not one this build knows (a newer hub wrote it) is
  // never guessed at: it reads as unfetchable, with the reason kept.
  proofResultsOf(key: string, briefRev: number): RefResult[] {
    return (this.db.prepare("SELECT ref, state, detail, checked_at FROM board_proofs WHERE key = ? AND brief_rev = ? ORDER BY ref").all(key, briefRev) as Row[])
      .map(r => (REF_STATES as readonly string[]).includes(r.state as string)
        ? { ref: r.ref as string, state: r.state as RefResult["state"], detail: (r.detail as string | null) ?? null, checkedAt: r.checked_at as number }
        : { ref: r.ref as string, state: "unfetchable", detail: "unknown state", checkedAt: r.checked_at as number });
  }

  // Agent tokens (ADR-0015, B1). `scopes` (U15): the closed list's names, comma-separated in the row, empty: none.
  // The unbound counters are written for a new row and left alone on conflict: a revoke saves the token again.
  saveAgentToken(t: AgentToken) {
    this.db.prepare(`INSERT INTO agent_tokens (id, name, role, secret_hash, scopes, created_at, last_used_at, revoked_at, unbound_count, last_unbound_at) VALUES (@id, @name, @role, @secretHash, @scopes, @createdAt, @lastUsedAt, @revokedAt, @unboundCount, @lastUnboundAt)
      ON CONFLICT(id) DO UPDATE SET last_used_at = excluded.last_used_at, revoked_at = excluded.revoked_at, scopes = excluded.scopes`)
      .run({ ...t, scopes: [...t.scopes].join(",") });
  }
  agentTokenBySecretHash(hash: string): AgentToken | null {
    const r = this.db.prepare("SELECT * FROM agent_tokens WHERE secret_hash = ?").get(hash) as Row | undefined;
    return r ? agentTokenFrom(r) : null;
  }
  agentToken(id: string): AgentToken | null {
    const r = this.db.prepare("SELECT * FROM agent_tokens WHERE id = ?").get(id) as Row | undefined;
    return r ? agentTokenFrom(r) : null;
  }
  agentTokens(): AgentToken[] {
    return (this.db.prepare("SELECT * FROM agent_tokens ORDER BY created_at").all() as Row[]).map(agentTokenFrom);
  }
  // Touched at most once a minute per token: a lane polls the board often.
  touchAgentToken(id: string, at: number) {
    this.db.prepare("UPDATE agent_tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)").run(at, id, at - 60_000);
  }
  // One usage reading posted with a plain worker token.
  noteUnboundReading(id: string, at: number) {
    this.db.prepare("UPDATE agent_tokens SET unbound_count = unbound_count + 1, last_unbound_at = ? WHERE id = ?").run(at, id);
  }

  // Usage (ADR-0016): the latest state of each account, whole, so the dashboard is as it was after a restart.
  usageAccounts(): StoredUsageAccount[] {
    return (this.db.prepare("SELECT body FROM usage_accounts ORDER BY account").all() as Row[]).map(r => JSON.parse(r.body as string) as StoredUsageAccount);
  }
  saveUsageAccount(a: StoredUsageAccount) {
    this.db.prepare("INSERT INTO usage_accounts (account, body, reported_at) VALUES (?, ?, ?) ON CONFLICT(account) DO UPDATE SET body = excluded.body, reported_at = excluded.reported_at")
      .run(a.account, JSON.stringify(a), a.reportedAt);
  }
  deleteUsageAccount(account: string) {
    this.db.prepare("DELETE FROM usage_accounts WHERE account = ?").run(account);
  }

  // Usage S2 (plan 4.2 to 4.5): one row per account, source and node — its health, its last reading and the one
  // before it, for the sameAsPrevious rule. `node` is "" when a source has none.
  usageSources(): UsageSourceRow[] {
    return (this.db.prepare("SELECT account, source, node, body FROM usage_sources ORDER BY account, source, node").all() as Row[])
      .map(r => ({ account: r.account as string, source: r.source as string, node: r.node as string, body: JSON.parse(r.body as string) as UsageSourceBody }));
  }
  saveUsageSource(account: string, source: string, node: string, body: UsageSourceBody) {
    this.db.prepare("INSERT INTO usage_sources (account, source, node, body) VALUES (?, ?, ?, ?) ON CONFLICT(account, source, node) DO UPDATE SET body = excluded.body")
      .run(account, source, node, JSON.stringify(body));
  }
  deleteUsageSources(account: string, source?: string, node?: string | null) {
    if (source === undefined) this.db.prepare("DELETE FROM usage_sources WHERE account = ?").run(account);
    else if (node === undefined || node === null) this.db.prepare("DELETE FROM usage_sources WHERE account = ? AND source = ?").run(account, source);
    else this.db.prepare("DELETE FROM usage_sources WHERE account = ? AND source = ? AND node = ?").run(account, source, node);
  }

  // One account's source rows, without scanning every row and filtering (PR #125 fix round 2, finding 3c).
  usageSourcesOf(account: string): UsageSourceRow[] {
    return (this.db.prepare("SELECT account, source, node, body FROM usage_sources WHERE account = ? ORDER BY source, node").all(account) as Row[])
      .map(r => ({ account: r.account as string, source: r.source as string, node: r.node as string, body: JSON.parse(r.body as string) as UsageSourceBody }));
  }

  // The notices the hub itself wrote (plan 4.4), newest first, at most `limit`. The signature is the once-only key:
  // a notice with the same signature is never told again.
  usageNotices(limit: number): UsageNotice[] {
    return (this.db.prepare("SELECT text FROM usage_notices ORDER BY at DESC, rowid DESC LIMIT ?").all(limit) as Row[])
      .map(r => JSON.parse(r.text as string) as UsageNotice);
  }
  saveUsageNotice(n: UsageNotice, signature: string) {
    const r = this.db.prepare("INSERT OR IGNORE INTO usage_notices (id, account, kind, signature, at, text) VALUES (?, ?, ?, ?, ?, ?)")
      .run(n.id, n.account, n.kind, signature, n.at, JSON.stringify(n));
    return r.changes === 1;             // false: a repeat the signature already covered (S4, who hears of a notice)
  }
  lastUsageNoticeSignature(account: string, kind: string): string | null {
    const r = this.db.prepare("SELECT signature FROM usage_notices WHERE account = ? AND kind = ? ORDER BY at DESC, rowid DESC LIMIT 1").get(account, kind) as Row | undefined;
    return r ? (r.signature as string) : null;
  }

  // The watches (plan 4.1 and 4.2): a plan watch per source (kind "plan", key the source name; PR #125 fix round 2,
  // finding 1b — a row of the old shape, key "", is never read again), a threshold watch per window (kind
  // "threshold", key the canonical window id) and a cycle book per window (kind "cycle", key the window id).
  usageWatches(account?: string): UsageWatchRow[] {
    const rows = account === undefined
      ? this.db.prepare("SELECT account, kind, key, body FROM usage_watch ORDER BY account, kind, key").all() as Row[]
      : this.db.prepare("SELECT account, kind, key, body FROM usage_watch WHERE account = ? ORDER BY kind, key").all(account) as Row[];
    return rows.map(r => ({ account: r.account as string, kind: r.kind as UsageWatchKind, key: r.key as string, body: JSON.parse(r.body as string) as unknown }));
  }
  saveUsageWatch(account: string, kind: UsageWatchKind, key: string, body: unknown) {
    this.db.prepare("INSERT INTO usage_watch (account, kind, key, body) VALUES (?, ?, ?, ?) ON CONFLICT(account, kind, key) DO UPDATE SET body = excluded.body")
      .run(account, kind, key, JSON.stringify(body));
  }
  deleteUsageWatches(account: string) {
    this.db.prepare("DELETE FROM usage_watch WHERE account = ?").run(account);
  }

  // The seat record (plan 4.5): one per account, whatever reported the limit.
  usageSeats(): { account: string; record: SeatRecord }[] {
    return (this.db.prepare("SELECT account, body FROM usage_seats ORDER BY account").all() as Row[])
      .map(r => ({ account: r.account as string, record: JSON.parse(r.body as string) as SeatRecord }));
  }
  // The one seat row of one account, or null when it has none (PR #125 fix round 2, finding 3c).
  usageSeat(account: string): { account: string; record: SeatRecord } | null {
    const r = this.db.prepare("SELECT account, body FROM usage_seats WHERE account = ?").get(account) as Row | undefined;
    return r ? { account: r.account as string, record: JSON.parse(r.body as string) as SeatRecord } : null;
  }
  saveUsageSeat(account: string, record: SeatRecord) {
    this.db.prepare("INSERT INTO usage_seats (account, body) VALUES (?, ?) ON CONFLICT(account) DO UPDATE SET body = excluded.body")
      .run(account, JSON.stringify(record));
  }
  deleteUsageSeat(account: string) {
    this.db.prepare("DELETE FROM usage_seats WHERE account = ?").run(account);
  }

  // The pool-owned seat records (S3, U15): one per account, beside the derived ones in usage_seats.
  usagePoolSeats(): { account: string; record: SeatRecord }[] {
    return (this.db.prepare("SELECT account, body FROM usage_pool_seats ORDER BY account").all() as Row[])
      .map(r => ({ account: r.account as string, record: JSON.parse(r.body as string) as SeatRecord }));
  }
  saveUsagePoolSeat(account: string, record: SeatRecord) {
    this.db.prepare("INSERT INTO usage_pool_seats (account, body) VALUES (?, ?) ON CONFLICT(account) DO UPDATE SET body = excluded.body")
      .run(account, JSON.stringify(record));
  }
  deleteUsagePoolSeat(account: string) {
    this.db.prepare("DELETE FROM usage_pool_seats WHERE account = ?").run(account);
  }

  // Which lane of which node is signed in as which account (plan 4.5 item 4): a lane's reports and starts write it,
  // its failures resolve from it. `source` says how the record was written (PR #127, finding 4b): "start" by a
  // lane_account tap, "report" by a status-line report; every row from before the column is a report. `token` and
  // `conflictUntil` (fix round 2, finding 1) say which agent token wrote or last confirmed it, and until when a
  // disagreement between two tokens makes it ambiguous; null on every row from before those columns.
  laneAccount(node: string, lane: string): LaneRecord | null {
    const r = this.db.prepare("SELECT node, lane, account, at, source, token, conflict_until FROM lane_accounts WHERE node = ? AND lane = ?").get(node, lane) as Row | undefined;
    return r ? { node: r.node as string, lane: r.lane as string, account: r.account as string, at: r.at as number, source: r.source as "start" | "report", token: (r.token as string | null) ?? null, conflictUntil: (r.conflict_until as number | null) ?? null } : null;
  }
  laneAccounts(): LaneRecord[] {
    return (this.db.prepare("SELECT node, lane, account, at, source, token, conflict_until FROM lane_accounts ORDER BY node, lane").all() as Row[])
      .map(r => ({ node: r.node as string, lane: r.lane as string, account: r.account as string, at: r.at as number, source: r.source as "start" | "report", token: (r.token as string | null) ?? null, conflictUntil: (r.conflict_until as number | null) ?? null }));
  }
  // A start record always replaces and clears any conflict, with no token bound (a hub-issued start is the principal's
  // own act). A report follows the token-bound rule (fix round 2, finding 1): a record belongs to the token that wrote
  // or last confirmed it — the same token replaces its own word, another token's same account only refreshes the stamp,
  // and another token's different account replaces nothing: while the record is fresher than RECORD_CONFLICT_MS it
  // turns the lane ambiguous for an hour instead, and past that it gives way. A start record younger than
  // START_RECORD_HOLD_MS stands against another token's report (PR #127, finding 4b): a first report of its own
  // account binds the token to it, its own bound token may move it, and any other word is ignored or ambiguous.
  saveLaneAccount(node: string, lane: string, account: string, at: number, source: "start" | "report", token: string | null = null, conflictUntil: number | null = null) {
    const write = () =>
      this.db.prepare(`INSERT INTO lane_accounts (node, lane, account, at, source, token, conflict_until) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(node, lane) DO UPDATE SET account = excluded.account, at = excluded.at, source = excluded.source, token = excluded.token, conflict_until = excluded.conflict_until`)
        .run(node, lane, account, at, source, token, conflictUntil);
    if (source === "start") { write(); return; }
    const held = this.laneAccount(node, lane);
    const conflict = () => this.db.prepare("UPDATE lane_accounts SET conflict_until = ? WHERE node = ? AND lane = ?").run(at + RECORD_CONFLICT_MS, node, lane);
    if (held === null) { write(); return; }
    if (held.source === "start" && at - held.at < START_RECORD_HOLD_MS) {
      if (held.token == null) {
        if (account === held.account) this.db.prepare("UPDATE lane_accounts SET token = ? WHERE node = ? AND lane = ?").run(token, node, lane);   // binds the token, nothing else moves
        return;                                                                                                                                    // a different account: ignored, the hold stands
      }
      if (held.token === token) { write(); return; }               // its own reporter moved: the record follows, hold and conflict gone
      if (account !== held.account) conflict();                    // another token's different account: ambiguous, never replaced
      return;
    }
    if (held.token == null || held.token === token) { write(); return; }
    if (account === held.account) {
      this.db.prepare("UPDATE lane_accounts SET at = ? WHERE node = ? AND lane = ?").run(at, node, lane);   // the same word from another token: only the stamp
      return;
    }
    if (at - held.at < RECORD_CONFLICT_MS) { conflict(); return; }
    write();
  }
  // Fix round 2 on PR #127 (finding 4): forgetting a whole account takes its lane records with it, so a later failure
  // of one of its lanes resolves nothing until a start or a report names the account again.
  deleteLaneAccountsOf(account: string) {
    this.db.prepare("DELETE FROM lane_accounts WHERE account = ?").run(account);
  }

  // One comment per job id. `open` is a claim this process still has to finish. A settled row is not taken again.
  claimJobNotice(id: string): "claimed" | "open" | "settled" {
    if (this.db.prepare("INSERT OR IGNORE INTO job_notices (id, result) VALUES (?, 'open')").run(id).changes === 1) return "claimed";
    const row = this.db.prepare("SELECT result FROM job_notices WHERE id = ?").get(id) as { result: string } | undefined;
    return row?.result === "open" ? "open" : "settled";
  }
  finishJobNotice(id: string, result: "commented" | "given_up" | "task_gone") {
    this.db.prepare("UPDATE job_notices SET result = ? WHERE id = ?").run(result, id);
  }
  jobNotices(): { id: string; result: string }[] {
    return this.db.prepare("SELECT id, result FROM job_notices").all() as { id: string; result: string }[];
  }
  unackedJobNotices(): { id: string; result: string }[] {
    return this.db.prepare("SELECT id, result FROM job_notices WHERE result != 'open' AND acked = 0").all() as { id: string; result: string }[];
  }
  ackJobNotice(id: string) {
    this.db.prepare("UPDATE job_notices SET acked = 1 WHERE id = ?").run(id);
  }

  pictureSpace(lane: string | null, replacing: string | null) {
    // Count only current draft versions. Closed and replaced rows still
    // occupy space while their retention period runs.
    const usage = this.db.prepare(`
      SELECT COALESCE(SUM(size), 0) AS bytes,
        COUNT(DISTINCT CASE WHEN b.state IN ('draft', 'task_draft') AND b.asker_name=? THEN p.brief_id END) AS drafts
      FROM brief_pictures p
      LEFT JOIN decision_briefs b ON b.id=p.brief_id AND b.version=p.version
      WHERE p.brief_id IS NOT ?
    `).get(lane, replacing) as { bytes: number; drafts: number };
    return usage;
  }

  saveBriefPictures(id: string, version: number, rows: PictureRow[]) {
    if (!rows.length) return;
    const insert = this.db.prepare("INSERT INTO brief_pictures VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const [i, { picture, mime, bytes }] of rows.entries()) {
      const sealed = this.seals.sealBytes(bytes, { table: "brief_pictures", row: picture.id, column: "bytes" });
      insert.run(picture.id, id, version, i + 1, mime, picture.width, picture.height, sealed, sealed.byteLength);
    }
  }

  briefPicture(id: string, version: number, position: number | string) {
    const key = typeof position === "number" ? "position" : "id";
    const row = this.db.prepare("SELECT id, mime, bytes FROM brief_pictures WHERE brief_id=? AND version=? AND " + key + "=?")
      .get(id, version, position) as { id: string; mime: string; bytes: Buffer } | undefined;
    if (!row) return null;
    try {
      const bytes = this.seals.openBytes(row.bytes, { table: "brief_pictures", row: row.id, column: "bytes" });
      return { id: row.id, mime: row.mime, bytes };
    } catch (error) {
      if (!(error instanceof SealError)) throw error;
      log.warn("brief picture unavailable: " + error.reason);
      return null;
    }
  }

  pruneBriefPictures(cutoff: number) {
    // Older drafts may have no successor at this id after the manager claimed a ref.
    return this.db.prepare(`DELETE FROM brief_pictures AS p WHERE
      NOT EXISTS (SELECT 1 FROM decision_briefs WHERE id=p.brief_id AND version=p.version)
      OR EXISTS (
        SELECT 1 FROM decision_briefs AS b WHERE b.id=p.brief_id AND
          ((b.version=p.version AND (b.closed_at<=? OR (b.state IN ('draft', 'task_draft') AND b.filed_at<=?)))
            OR (b.version=p.version+1 AND b.filed_at<=?))
      )`).run(cutoff, cutoff, cutoff).changes;
  }

  removeDraftPictures(id: string, version: number) {
    this.db.prepare("DELETE FROM brief_pictures WHERE brief_id=? AND version=?").run(id, version);
  }

  hasBriefPictures(id: string, version: number) {
    return !!this.db.prepare("SELECT 1 FROM brief_pictures WHERE brief_id=? AND version=?").get(id, version);
  }

  pruneBriefEditions(before: number) {
    this.db.prepare("DELETE FROM brief_editions WHERE due_at < ?").run(before);
  }

  // Decision briefs (ADR-0023). The counter only grows, and is taken in the same transaction as the insert, only once
  // the brief is accepted (a refusal burns no number, as the board's counter, B7). A ref id (ny-…) takes none.
  peekBriefNumber(): number { return (this.setting<number>("brief_counter") ?? 0) + 1; }
  takeBriefNumber(n: number) {
    if (n !== this.peekBriefNumber()) throw new Error(`brief number ${n} is not the next one`);
    this.saveSetting("brief_counter", n);
  }
  // The pictures hub projects open/settled brief rows as option-based asks. Task
  // states keep words-only rows out of its reader during a rollback.
  insertBrief({ letterDelivery: _delivery, ...r }: BriefRecord) {
    this.db.prepare(`INSERT INTO decision_briefs (
      id, version, ref, asker_kind, asker_name, token_id, filed_by_kind, filed_by_name, brief, state, filed_at, resolution, drafted_by, closed_at)
      VALUES (@id, @version, @ref, @askerKind, @askerName, @tokenId, @filedByKind, @filedByName, @brief, @state, @filedAt, @resolution, @draftedBy, @closedAt)`)
      .run({ ...r, state: isTaskBrief(r.brief) ? "task_" + r.state : r.state, brief: JSON.stringify(r.brief) });
  }
  setLetterDelivery(id: string, version: number, delivery: LetterDelivery) {
    this.db.prepare("UPDATE decision_briefs SET letter_delivery = ? WHERE id = ? AND version = ?")
      .run(JSON.stringify(delivery), id, version);
  }

  retireLetterContents(row: BriefRecord, delivery: LetterDelivery) {
    if (isTaskBrief(row.brief) || !row.brief.letter) return;
    const brief = { ...letterQuestion(row.brief.topic, row.brief.due), letterSummary: letterSummary(row.brief.letter) };
    this.transaction(() => {
      this.db.prepare("UPDATE decision_briefs SET brief = ?, letter_delivery = ? WHERE id = ? AND version = ?")
        .run(JSON.stringify(brief), JSON.stringify(delivery), row.id, row.version);
      this.db.prepare(`UPDATE decisions
        SET body = json_set(json_remove(body, '$.letterApproval'), '$.letterApprovalRetired', json('true'))
        WHERE escalation_id = ? AND json_type(body, '$.letterApproval') = 'object'`).run(row.id);
      this.removeDraftPictures(row.id, row.version);
    });
    this.#letterCheckpointPending = true;
    row.brief = brief;
    row.letterDelivery = delivery;
  }

  checkpointRetiredLetters() {
    if (!this.#letterCheckpointPending || this.db.inTransaction) return;
    const timeout = this.db.pragma("busy_timeout", { simple: true });
    try {
      this.db.pragma("busy_timeout = 0");
      const [result] = this.db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[];
      this.#letterCheckpointPending = result?.busy !== 0;
    } finally {
      this.db.pragma(`busy_timeout = ${Number(timeout)}`);
    }
  }

  setBriefState(id: string, version: number, state: BriefState, resolution: string | null, closedAt: number | null) {
    this.db.prepare("UPDATE decision_briefs SET state = CASE WHEN substr(state, 1, 5) = 'task_' THEN 'task_' || ? ELSE ? END, resolution = ?, closed_at = ? WHERE id = ? AND version = ?").run(state, state, resolution, closedAt, id, version);
  }
  // Forwarding a draft: the manager becomes the asker, and the card can say who drafted it.
  forwardBrief(id: string, version: number, askerName: string, tokenId: string, draftedBy: string) {
    this.db.prepare("UPDATE decision_briefs SET state = CASE state WHEN 'task_draft' THEN 'task_open' ELSE 'open' END, asker_kind = 'manager', asker_name = ?, token_id = ?, drafted_by = ?, closed_at = NULL, resolution = NULL WHERE id = ? AND version = ?")
      .run(askerName, tokenId, draftedBy, id, version);
  }
  // Forwarding a draft that names a list item: the open brief's id becomes that ref, so it joins the list item.
  // A withdrawn or declined row already at that id does not block; the open brief is the next version.
  private movePictures(oldId: string, version: number, ref: string, next: number) {
    this.db.prepare("UPDATE brief_pictures SET brief_id=?, version=? WHERE brief_id=? AND version=?").run(ref, next, oldId, version);
  }

  claimForward(oldId: string, version: number, ref: string, askerName: string, tokenId: string, draftedBy: string): { id: string; version: number } {
    const clash = this.brief(ref);
    if (clash && clash.id !== oldId) {
      const old = this.brief(oldId);
      if (!old) return { id: oldId, version };
      const next = clash.version + 1;
      this.insertBrief({
        ...old, id: ref, version: next, ref, state: "open", askerKind: "manager", askerName, tokenId,
        draftedBy, resolution: null, closedAt: null,
      });
      this.setBriefState(oldId, old.version, "withdrawn", null, old.filedAt);
      this.movePictures(oldId, version, ref, next);
      return { id: ref, version: next };
    }
    this.db.prepare(`UPDATE decision_briefs SET id = ?, ref = ?, state = CASE state WHEN 'task_draft' THEN 'task_open' ELSE 'open' END, asker_kind = 'manager', asker_name = ?, token_id = ?, drafted_by = ?, closed_at = NULL, resolution = NULL WHERE id = ? AND version = ?`)
      .run(ref, ref, askerName, tokenId, draftedBy, oldId, version);
    this.movePictures(oldId, version, ref, version);
    return { id: ref, version };
  }
  brief(id: string): BriefRecord | null {
    const r = this.db.prepare("SELECT * FROM decision_briefs WHERE id = ? ORDER BY version DESC LIMIT 1").get(id) as Row | undefined;
    return r ? briefFrom(r) : null;
  }
  firstLetterBrief(topic: string, manager: string, since: number): { id: string; due: number } | null {
    return (this.db.prepare(`SELECT id, json_extract(brief, '$.due') AS due FROM decision_briefs
      WHERE version = 1 AND ref IS NULL AND filed_by_kind = 'manager' AND filed_by_name = ?
        AND filed_at > ? AND json_extract(brief, '$.topic') = ?
      ORDER BY filed_at LIMIT 1`).get(manager, since, topic) as { id: string; due: number } | undefined) ?? null;
  }
  firstSignedLetterBrief(topic: string, token: string): BriefRecord | null {
    const row = this.db.prepare(`SELECT * FROM decision_briefs
      WHERE version = 1 AND token_id = ? AND json_extract(brief, '$.topic') = ?
        AND (json_type(brief, '$.letter') = 'object' OR json_type(brief, '$.letterSummary') = 'object') ORDER BY filed_at LIMIT 1`).get(token, topic) as Row | undefined;
    return row ? briefFrom(row) : null;
  }
  currentBriefs(): BriefRecord[] {
    return (this.db.prepare(`SELECT * FROM decision_briefs AS b
      WHERE version = (SELECT MAX(version) FROM decision_briefs WHERE id = b.id) ORDER BY filed_at`).all() as Row[]).map(briefFrom);
  }
  answeredBriefs(since: number): { row: BriefRecord; decision: Decision | null }[] {
    // The timestamp in the Decision is when it was given. The decisions table's at is when SQLite received it.
    const rows = this.db.prepare(`WITH candidates(id) AS (
        SELECT escalation_id FROM decisions WHERE json_extract(body, '$.at') >= ?
        UNION
        SELECT id FROM decision_briefs
          WHERE state IN ('settled', 'task_settled') AND resolution IS NOT NULL AND closed_at >= ?
      )
      SELECT b.*, d.body AS decision FROM candidates c
      JOIN decision_briefs b ON b.id = c.id AND b.version = (SELECT MAX(version) FROM decision_briefs WHERE id = c.id)
      LEFT JOIN decisions d ON d.escalation_id = b.id
        AND COALESCE(json_extract(d.body, '$.briefVersion') = b.version, json_extract(d.body, '$.at') >= b.filed_at)
      WHERE b.state IN ('open', 'settled', 'expired', 'task_open', 'task_settled', 'task_expired')
        OR (b.state IN ('withdrawn', 'task_withdrawn') AND d.escalation_id IS NOT NULL)`).all(since, since) as Row[];
    return rows.map(r => ({ row: briefFrom(r), decision: r.decision === null ? null : JSON.parse(r.decision as string) as Decision }));
  }
  openBriefCount(kind: "manager" | "worker", name: string): number {
    const r = this.db.prepare(`SELECT COUNT(*) AS n FROM decision_briefs AS b
      WHERE state IN ('open', 'task_open') AND asker_kind = ? AND asker_name = ?
      AND version = (SELECT MAX(version) FROM decision_briefs WHERE id = b.id)`).get(kind, name) as { n: number };
    return r.n;
  }

  close() { this.db.close(); }
}

// A task's waits and decision deadline are not columns (they live in its latest move, #withWaits), so they are never bound as one.
const withoutWaits = ({ waits: _waits, decisionDue: _decisionDue, ...row }: Task) => row;
const taskFrom = (r: Row): Task => ({
  key: r.key as Task["key"], n: r.n as number, title: r.title as string, description: r.description as string, status: r.status as Task["status"],
  assignee: (r.assignee as string | null) ?? null, priority: r.priority as Task["priority"], blockedReason: (r.blocked_reason as string | null) ?? null,
  createdAt: r.created_at as number, updatedAt: r.updated_at as number, stateChangedAt: (r.state_changed_at as number | null) ?? (r.updated_at as number), createdBy: JSON.parse(r.created_by as string) as Task["createdBy"],
  rev: r.rev as number, doneAt: (r.done_at as number | null) ?? null, comments: r.comments as number,
});
const agentTokenFrom = (r: Row): AgentToken => ({
  id: r.id as string, name: r.name as string, role: r.role as AgentToken["role"], secretHash: r.secret_hash as string,
  scopes: ((r.scopes as string | null) ?? "").split(",").filter(s => s !== ""),
  createdAt: r.created_at as number, lastUsedAt: (r.last_used_at as number | null) ?? null, revokedAt: (r.revoked_at as number | null) ?? null,
  unboundCount: (r.unbound_count as number | null) ?? 0, lastUnboundAt: (r.last_unbound_at as number | null) ?? null,
});
const mergeFrom = (r: Row): MergeRecord => ({
  repo: r.repo as string, sha: r.sha as string, at: r.at as number, by: r.by as string, override: (r.override as string | null) ?? null,
});
const briefFrom = (r: Row): BriefRecord => ({
  id: r.id as string, version: r.version as number, ref: (r.ref as string | null) ?? null,
  askerKind: r.asker_kind as BriefRecord["askerKind"], askerName: r.asker_name as string, tokenId: r.token_id as string,
  filedByKind: r.filed_by_kind as BriefRecord["filedByKind"], filedByName: r.filed_by_name as string,
  brief: JSON.parse(r.brief as string) as FiledBrief, state: (r.state as string).replace(/^task_/, "") as BriefState, filedAt: r.filed_at as number,
  resolution: (r.resolution as string | null) ?? null, draftedBy: (r.drafted_by as string | null) ?? null,
  closedAt: (r.closed_at as number | null) ?? null,
  ...(typeof r.letter_delivery === "string" ? { letterDelivery: JSON.parse(r.letter_delivery) as LetterDelivery } : {}),
});
