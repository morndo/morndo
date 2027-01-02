// Numbered schema migrations for the hub's SQLite database (ADR-0008, A1). Design reference, not code: Signal-Desktop
// ts/sql/migrations/index.node.ts. The schema version is SQLite's user_version; every pending migration runs in one
// transaction that also sets the version and the schema floor, so a failure leaves the database as it was; a database
// written by a newer hub is refused rather than guessed at, unless the floor (ADR-0019 §11.1) says every migration up
// to its version was additive — then it opens as it is.
import type Database from "better-sqlite3";
import { migrate as runMigrations, type Migration } from "@morndo/service-kit";

export type { Migration };

export class DatabaseFromFuture extends Error {
  readonly found: number;
  readonly known: number;
  constructor(found: number, known: number) {
    super(`The database is at schema version ${found}, but this hub knows migrations only up to ${known}.`);
    this.name = "DatabaseFromFuture";
    this.found = found;
    this.known = known;
  }
}

const hasColumn = (db: Database.Database, table: string, column: string) =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(c => c.name === column);

// Each migration can run on a database that already has its change (a hub from before numbered migrations created
// these tables itself and left user_version at 0), so it checks before it changes anything.
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "the schema of increment 1 (Access, audit, decisions)",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE IF NOT EXISTS pairing_tokens (
        id TEXT PRIMARY KEY, secret_hash TEXT UNIQUE NOT NULL, issued_by TEXT NOT NULL,
        issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, redeemed_at INTEGER, redeemed_by TEXT);
      CREATE TABLE IF NOT EXISTS endpoints (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, credential_id TEXT UNIQUE NOT NULL, public_key BLOB NOT NULL,
        counter INTEGER NOT NULL, transports TEXT NOT NULL, paired_at INTEGER NOT NULL, paired_with TEXT NOT NULL,
        last_seen_at INTEGER, revoked_at INTEGER);
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, endpoint_id TEXT NOT NULL REFERENCES endpoints(id), started_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL, ended_at INTEGER, end_reason TEXT);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, type TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS decisions (escalation_id TEXT PRIMARY KEY, at INTEGER NOT NULL, body TEXT NOT NULL);
    `),
  },
  {
    version: 2,
    name: "sessions.verified_at: a session's last user verification (ADR-0006, AC7)",
    compat: "additive",
    up: db => { if (!hasColumn(db, "sessions", "verified_at")) db.exec("ALTER TABLE sessions ADD COLUMN verified_at INTEGER"); },
  },
  {
    version: 3,
    name: "sends: each request id typed at most once, across restarts (ADR-0008 phase C, S5)",
    compat: "additive",
    up: db => db.exec(`CREATE TABLE IF NOT EXISTS sends (
      key TEXT PRIMARY KEY, state TEXT NOT NULL CHECK (state IN ('started', 'done')), outcome TEXT, at INTEGER NOT NULL)`),
  },
  {
    version: 4,
    name: "uploads: the images the principal pasted, attachable after a restart (ADR-0008 phase C, S2)",
    compat: "additive",
    up: db => db.exec(`CREATE TABLE IF NOT EXISTS uploads (
      id TEXT PRIMARY KEY, endpoint_id TEXT NOT NULL, path TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, at INTEGER NOT NULL)`),
  },
  {
    version: 5,
    name: "read marks and mute per conversation, on the hub (ADR-0008 phase D, O7)",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE IF NOT EXISTS read_marks (conversation TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS conversation_prefs (conversation TEXT PRIMARY KEY, muted INTEGER NOT NULL DEFAULT 0);
    `),
  },
  {
    version: 6,
    name: "a code on pairing tokens issued from an Endpoint, and Link requests (ADR-0008 phase E, AC10, AC11)",
    compat: "additive",
    up: db => {
      if (!hasColumn(db, "pairing_tokens", "code")) db.exec("ALTER TABLE pairing_tokens ADD COLUMN code TEXT");
      db.exec(`CREATE TABLE IF NOT EXISTS link_requests (
        id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, token_secret_hash TEXT NOT NULL, code TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL, requester TEXT NOT NULL,
        token_id TEXT, decided_by TEXT, pinned TEXT, proof TEXT)`);
    },
  },
  {
    version: 7,
    name: "one push subscription per Endpoint (ADR-0008 phase F, N4)",
    compat: "additive",
    up: db => db.exec(`CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint_id TEXT PRIMARY KEY, url TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, at INTEGER NOT NULL)`),
  },
  {
    version: 8,
    name: "sends.typed_at: when the node typed it, on its own clock, for matching the echo (fleet core §3.1)",
    compat: "additive",
    up: db => { if (!hasColumn(db, "sends", "typed_at")) db.exec("ALTER TABLE sends ADD COLUMN typed_at INTEGER"); },
  },
  {
    version: 9,
    name: "ask_first_seen: when an ask without a message was first seen, so its answer key survives a hub restart",
    compat: "additive",
    up: db => db.exec("CREATE TABLE IF NOT EXISTS ask_first_seen (key TEXT PRIMARY KEY, at INTEGER NOT NULL)"),
  },
  {
    version: 10,
    name: "sends.node_store: the agent database a send in doubt went to, so a repeat can tell a lost key from a send never started (fleet core §3.1)",
    compat: "additive",
    up: db => { if (!hasColumn(db, "sends", "node_store")) db.exec("ALTER TABLE sends ADD COLUMN node_store TEXT"); },
  },
  {
    version: 11,
    name: "sends.worker_id and sends.request: an escalation answer in doubt keeps the worker it went to and the request that sent it, so its repeat asks that node (fleet core §3.1)",
    compat: "additive",
    up: db => {
      if (!hasColumn(db, "sends", "worker_id")) db.exec("ALTER TABLE sends ADD COLUMN worker_id TEXT");
      if (!hasColumn(db, "sends", "request")) db.exec("ALTER TABLE sends ADD COLUMN request TEXT");
      db.exec("CREATE INDEX IF NOT EXISTS sends_request ON sends (request)");
    },
  },
  {
    version: 12,
    name: "sends.node_store_seq: the store sequence a send or an answer in doubt saw from its store, so a repeat can tell that store's database put back from an older copy (fleet core §3.1, §5.3)",
    compat: "additive",
    up: db => { if (!hasColumn(db, "sends", "node_store_seq")) db.exec("ALTER TABLE sends ADD COLUMN node_store_seq INTEGER"); },
  },
  {
    version: 13,
    name: "the board (ADR-0015): tasks, their events with provenance, and the agent tokens the manager and the lanes change it with",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE IF NOT EXISTS board_tasks (
        key TEXT PRIMARY KEY, n INTEGER UNIQUE NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL,
        assignee TEXT, priority TEXT NOT NULL, blocked_reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        created_by TEXT NOT NULL, rev INTEGER NOT NULL, done_at INTEGER, comments INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS board_tasks_status ON board_tasks (status, assignee);
      CREATE TABLE IF NOT EXISTS board_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, rev INTEGER NOT NULL, at INTEGER NOT NULL, actor TEXT NOT NULL, change TEXT NOT NULL,
        UNIQUE (key, rev));
      CREATE TABLE IF NOT EXISTS agent_tokens (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, secret_hash TEXT UNIQUE NOT NULL,
        created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER);
    `),
  },
  {
    version: 14,
    name: "usage (ADR-0016): the latest state of each connected account, as the status lines reported it",
    compat: "additive",
    up: db => db.exec("CREATE TABLE IF NOT EXISTS usage_accounts (account TEXT PRIMARY KEY, body TEXT NOT NULL, reported_at INTEGER NOT NULL)"),
  },
  {
    version: 15,
    name: "answers waiting in the manager's inbox, one row per inbox message (ADR-0010; code review B7)",
    compat: "additive",
    up: db => db.exec(`CREATE TABLE IF NOT EXISTS pending_answers (
      key TEXT PRIMARY KEY, escalation_id TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL)`),
  },
  {
    version: 16,
    name: "one board comment per job (ADR-0017): the job id is the idempotency key, so a replayed ev.job does not comment again",
    compat: "additive",
    up: db => db.exec("CREATE TABLE IF NOT EXISTS job_notices (id TEXT PRIMARY KEY, result TEXT NOT NULL)"),
  },
  {
    version: 17,
    name: "a board result waits until the fleet acknowledges it (ADR-0017)",
    compat: "additive",
    up: db => { if (!hasColumn(db, "job_notices", "acked")) db.exec("ALTER TABLE job_notices ADD COLUMN acked INTEGER NOT NULL DEFAULT 0"); },
  },
  {
    // PR #34 (fleet-clients) merges first. 18 is that line's manager_deliveries, already running live.
    // A database at 18 runs only 19. Numbers stay contiguous, so this list and that one agree on 18.
    version: 18,
    name: "manager_deliveries (migration 18): the manager's answers and messages in the fleet's delivery queue, followed across hub restarts (fleet-clients §9.1)",
    compat: "additive",
    up: db => {
      db.exec(`CREATE TABLE IF NOT EXISTS manager_deliveries (
        delivery_id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('answer', 'command')),
        escalation_id TEXT, ask TEXT, choice TEXT, endpoint_id TEXT NOT NULL, session_id TEXT NOT NULL, request_id TEXT NOT NULL,
        queued_at INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('sending', 'queued', 'typed', 'held', 'delivered', 'uncertain', 'given_up')),
        updated_at INTEGER NOT NULL)`);
      db.exec("CREATE INDEX IF NOT EXISTS manager_deliveries_request ON manager_deliveries (endpoint_id, request_id)");
      db.exec("CREATE INDEX IF NOT EXISTS manager_deliveries_answer ON manager_deliveries (escalation_id, queued_at)");
    },
  },
  {
    version: 19,
    name: "decision briefs (ADR-0023): one row per version, so a restate keeps the earlier brief; the counter lives in settings",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE IF NOT EXISTS decision_briefs (
        id TEXT NOT NULL, version INTEGER NOT NULL, ref TEXT,
        asker_kind TEXT NOT NULL, asker_name TEXT NOT NULL, token_id TEXT NOT NULL,
        filed_by_kind TEXT NOT NULL, filed_by_name TEXT NOT NULL,
        brief TEXT NOT NULL, state TEXT NOT NULL, filed_at INTEGER NOT NULL,
        resolution TEXT, drafted_by TEXT, closed_at INTEGER,
        PRIMARY KEY (id, version));
      CREATE INDEX IF NOT EXISTS decision_briefs_state ON decision_briefs (state, asker_kind, asker_name);
    `),
  },
  {
    version: 20,
    name: "transcriptions (ADR-0021): one row per endpoint, recording and language, the body the domain already decided",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE IF NOT EXISTS transcriptions (
        id TEXT NOT NULL, recording_kind TEXT NOT NULL, recording_id TEXT NOT NULL, language TEXT NOT NULL,
        endpoint_id TEXT NOT NULL,
        accepted_at INTEGER NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY (id, recording_kind, recording_id, language, endpoint_id));
      CREATE INDEX IF NOT EXISTS transcriptions_id ON transcriptions (id);
    `),
  },
  {
    // PR #50 (transcriptions) merged first, so 20 is that line's table, already running live; this column is 21.
    // A database at 20 runs only 21.
    version: 21,
    name: "sends.request_session: the session an escalation answer was sent under, so a row in doubt settled later is recorded with its own sender's provenance (A1; review of PR #55)",
    compat: "additive",
    up: db => { if (!hasColumn(db, "sends", "request_session")) db.exec("ALTER TABLE sends ADD COLUMN request_session TEXT"); },
  },
  {
    version: 22,
    name: "sends.label: the option label an escalation answer was typed with, so an answer found typed for an earlier version of its ask keeps that version's label (E9; review of PR #55)",
    compat: "additive",
    up: db => { if (!hasColumn(db, "sends", "label")) db.exec("ALTER TABLE sends ADD COLUMN label TEXT"); },
  },
  {
    version: 23,
    name: "board_tasks.state_changed_at: the last change of status, assignee or description, which the board's own moves compare a Run with (D6), so a comment no longer stops D1; a task already there takes its updated_at",
    compat: "additive",
    up: db => {
      if (hasColumn(db, "board_tasks", "state_changed_at")) return;
      db.exec("ALTER TABLE board_tasks ADD COLUMN state_changed_at INTEGER");
      db.exec("UPDATE board_tasks SET state_changed_at = updated_at");
    },
  },
  {
    version: 24,
    name: "board_merges (B11): one recorded merge of a task's PR (repo, sha, who, when), and the override when done was accepted while it was not live; a new table only, so an older hub opens the database as it is",
    compat: "additive",
    up: db => db.exec(`CREATE TABLE IF NOT EXISTS board_merges (
      key TEXT NOT NULL, repo TEXT NOT NULL, sha TEXT NOT NULL, at INTEGER NOT NULL, by TEXT NOT NULL, override TEXT,
      PRIMARY KEY (key, repo, sha))`),
  },
  {
    version: 25,
    name: "hub_store: the store id of this database file, renewed by every restore, so a Command stamped with another store is answered uncertain and never typed twice (RL10, amending S5)",
    compat: "additive",
    up: db => {
      db.exec(`CREATE TABLE IF NOT EXISTS hub_store (
        id INTEGER PRIMARY KEY CHECK (id = 1), store TEXT NOT NULL, identity TEXT NOT NULL)`);
      // Before the updater's PR 5c met main it numbered hub_store 24, main's number for board_merges: a dev hub that
      // ran that build stands at 24 without board_merges and would never get it. Migration 24's own up, run again,
      // makes it (CREATE ... IF NOT EXISTS: a hub that has it is unchanged). No released hub ever had that numbering.
      const known = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'board_merges'").get();
      if (known === undefined) MIGRATIONS.find(m => m.version === 24)!.up(db);
    },
  },
  {
    // Usage detection S2 (plan 4.2 to 4.5): one row per source and node (its health, its last reading and the one
    // before it), the notices the hub itself wrote, the plan/threshold/cycle watches, the seat record, and the lane
    // an account is used from (written by a later slice; the table and its store methods exist now).
    version: 26,
    name: "usage (S2): per-source health and readings, notices, watches and seat records (plan 4.2 to 4.5)",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE IF NOT EXISTS usage_sources (account TEXT NOT NULL, source TEXT NOT NULL, node TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (account, source, node));
      CREATE TABLE IF NOT EXISTS usage_notices (id TEXT PRIMARY KEY, account TEXT NOT NULL, kind TEXT NOT NULL, signature TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS usage_notices_at ON usage_notices (at);
      CREATE TABLE IF NOT EXISTS usage_watch (account TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (account, kind, key));
      CREATE TABLE IF NOT EXISTS usage_seats (account TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS lane_accounts (node TEXT NOT NULL, lane TEXT NOT NULL, account TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (node, lane));
    `),
  },
  {
    // Usage detection S3 (plan 4.5 item 4, U15, U17): an agent token's scopes (comma-separated names of the closed
    // list, empty: none) and the seat records the accounts pool owns — the derived ones stay in usage_seats (S2). The
    // fix round on PR #127 (finding 4b) adds how a lane record was written: 'start' by a lane_account tap, 'report' by
    // a status-line report; every row before the column is a report. Fix round 2 on PR #127 (finding 1) adds which
    // token wrote or last confirmed a lane record (null for a hub-issued start) and until when a disagreement between
    // two tokens makes the record ambiguous; both null on every earlier row.
    version: 27,
    name: "usage (S3): agent token scopes, the pool-owned seat records, how a lane record was written and by which token (plan 4.5 item 4, U15, U17)",
    compat: "additive",
    up: db => {
      if (!hasColumn(db, "agent_tokens", "scopes")) db.exec("ALTER TABLE agent_tokens ADD COLUMN scopes TEXT NOT NULL DEFAULT ''");
      db.exec("CREATE TABLE IF NOT EXISTS usage_pool_seats (account TEXT PRIMARY KEY, body TEXT NOT NULL)");
      if (!hasColumn(db, "lane_accounts", "source")) db.exec("ALTER TABLE lane_accounts ADD COLUMN source TEXT NOT NULL DEFAULT 'report'");
      if (!hasColumn(db, "lane_accounts", "token")) db.exec("ALTER TABLE lane_accounts ADD COLUMN token TEXT");
      if (!hasColumn(db, "lane_accounts", "conflict_until")) db.exec("ALTER TABLE lane_accounts ADD COLUMN conflict_until INTEGER");
    },
  },
  {
    version: 28,
    name: "board_proofs (B14): one row per reference of a task's brief, its state as the hub read it, kept in rows of their own so a re-check never touches the task or its events; a new table only, so an older hub opens the database as it is",
    compat: "additive",
    up: db => db.exec(`CREATE TABLE IF NOT EXISTS board_proofs (
      key TEXT NOT NULL, brief_rev INTEGER NOT NULL, ref TEXT NOT NULL, state TEXT NOT NULL, detail TEXT, checked_at INTEGER NOT NULL,
      PRIMARY KEY (key, brief_rev, ref))`),
  },
  {
    // A plain worker token's usage readings: how many, and when the last one was. A manager token, or a worker token
    // with the usage-pool scope, is not counted.
    version: 29,
    name: "usage (T-430 slice 1): per-token count of readings posted with a plain worker token",
    compat: "additive",
    up: db => {
      if (!hasColumn(db, "agent_tokens", "unbound_count")) db.exec("ALTER TABLE agent_tokens ADD COLUMN unbound_count INTEGER NOT NULL DEFAULT 0");
      if (!hasColumn(db, "agent_tokens", "last_unbound_at")) db.exec("ALTER TABLE agent_tokens ADD COLUMN last_unbound_at INTEGER");
    },
  },
  {
    // The Mac app is its own endpoint (H3). It stores the passkey that approved it in approved_credential_id, and a
    // distinct credential_id, so the phone that registered that passkey keeps the unique column login looks up.
    version: 30,
    name: "app devices: a Mac signed in through the sheet is its own endpoint and keeps the passkey that approved it",
    compat: "additive",
    up: db => {
      if (!hasColumn(db, "endpoints", "kind")) db.exec("ALTER TABLE endpoints ADD COLUMN kind TEXT NOT NULL DEFAULT 'phone'");
      if (!hasColumn(db, "endpoints", "approved_credential_id")) db.exec("ALTER TABLE endpoints ADD COLUMN approved_credential_id TEXT");
    },
  },
  {
    // The Mac's install id, so signing that Mac in again replaces it. Nullable: a phone has none, and an older hub's
    // INSERT leaves it null.
    version: 31,
    name: "app install id: a later sign-in of the same Mac replaces that endpoint",
    compat: "additive",
    up: db => {
      if (!hasColumn(db, "endpoints", "install_id")) db.exec("ALTER TABLE endpoints ADD COLUMN install_id TEXT");
    },
  },
  {
    // The text a re-send needs, and whether the last answer stored nothing, was a true maybe, or reached the session.
    // A hub that stops during a hold still has the message. The row goes, and the text with it.
    version: 32,
    name: "manager deliveries: the text a restart needs to send again",
    compat: "additive",
    up: db => {
      if (!hasColumn(db, "manager_deliveries", "body")) db.exec("ALTER TABLE manager_deliveries ADD COLUMN body TEXT");
      if (!hasColumn(db, "manager_deliveries", "retry")) db.exec("ALTER TABLE manager_deliveries ADD COLUMN retry TEXT");
      if (!hasColumn(db, "manager_deliveries", "ttl_ms")) db.exec("ALTER TABLE manager_deliveries ADD COLUMN ttl_ms INTEGER");
    },
  },
  {
    // A row that is still to be sent keeps its text. Once it is delivered or given up, the text goes and the row
    // keeps the length and the hash (E9).
    version: 33,
    name: "manager deliveries: a finished row keeps the text's length and hash",
    compat: "additive",
    up: db => {
      if (!hasColumn(db, "manager_deliveries", "body_len")) db.exec("ALTER TABLE manager_deliveries ADD COLUMN body_len INTEGER");
      if (!hasColumn(db, "manager_deliveries", "body_digest")) db.exec("ALTER TABLE manager_deliveries ADD COLUMN body_digest TEXT");
    },
  },
  {
    version: 34,
    name: "cockpit page comments, their conversation and pending deliveries",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE IF NOT EXISTS cockpit_comments (
        id TEXT PRIMARY KEY,
        page_key TEXT NOT NULL,
        body TEXT NOT NULL,
        worker_id TEXT,
        worker_name TEXT,
        source_hash TEXT,
        resolved INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS cockpit_comments_page ON cockpit_comments(page_key);
      CREATE TABLE IF NOT EXISTS cockpit_comment_messages (
        position INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        comment_id TEXT NOT NULL REFERENCES cockpit_comments(id),
        body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS cockpit_comment_thread ON cockpit_comment_messages(comment_id, position);
      CREATE TABLE IF NOT EXISTS cockpit_comment_commands (
        key TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        comment_id TEXT NOT NULL REFERENCES cockpit_comments(id),
        position INTEGER NOT NULL,
        resolved INTEGER NOT NULL,
        words_changed INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cockpit_comment_outbox (
        message_id TEXT PRIMARY KEY REFERENCES cockpit_comment_messages(id),
        endpoint_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cockpit_comment_replies (
        comment_id TEXT NOT NULL REFERENCES cockpit_comments(id),
        fingerprint TEXT NOT NULL,
        PRIMARY KEY (comment_id, fingerprint)
      );
    `),
  },
  {
    version: 35,
    name: "track comment anchor changes and pin Manager comment deliveries",
    compat: "additive",
    up: db => {
      if (!hasColumn(db, "cockpit_comments", "words_changed")) db.exec("ALTER TABLE cockpit_comments ADD COLUMN words_changed INTEGER NOT NULL DEFAULT 0");
      if (!hasColumn(db, "cockpit_comment_outbox", "direct_manager_id")) db.exec("ALTER TABLE cockpit_comment_outbox ADD COLUMN direct_manager_id TEXT");
      if (!hasColumn(db, "manager_deliveries", "comment_target")) db.exec("ALTER TABLE manager_deliveries ADD COLUMN comment_target TEXT");
    },
  },
  {
    // The record (ADR-0047): one append-only line per change to a topic or a lane, and where each person last looked.
    // Their text and samples are sealed values (record-seal.ts). The comment and delivery columns keep their names: sealed
    // values are text, and a build that does not know the new tables ignores them. The guard that keeps the lines append-only
    // is a trigger, which the additive lint does not allow in a migration: the Store makes it at every start (store.ts).
    // `sealed` marks, per row, that its text is sealed (comments, their messages, pending deliveries): 0 by default, which an
    // older build that inserts a row and does not know the column leaves in place, so every start seals what it finds at 0.
    version: 36,
    name: "the record: lines, seen marks, sealed comment text",
    compat: "additive",
    up: db => {
      db.exec(`
      CREATE TABLE IF NOT EXISTS record_entries (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        at INTEGER NOT NULL,
        topic TEXT NOT NULL,
        lane TEXT,
        actor_kind TEXT NOT NULL CHECK (actor_kind IN ('person', 'agent')),
        actor_id TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('topic.opened', 'topic.renamed', 'lane.filed', 'lane.moved', 'lane.stopped', 'lane.restarted',
          'lane.removed', 'task.moved', 'access.granted', 'access.changed', 'access.ended', 'person.invited', 'person.joined')),
        decision INTEGER NOT NULL DEFAULT 0,
        sent_outside INTEGER NOT NULL DEFAULT 0,
        undoable INTEGER NOT NULL DEFAULT 0,
        undone INTEGER NOT NULL DEFAULT 0,
        count INTEGER,
        samples TEXT,
        decision_id TEXT,
        check_id TEXT,
        text TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS record_entries_topic ON record_entries(topic, seq);
      CREATE INDEX IF NOT EXISTS record_entries_lane ON record_entries(topic, lane, seq);
      CREATE TABLE IF NOT EXISTS seen_marks (
        person TEXT NOT NULL,
        target TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (person, target)
      );
    `);
      for (const table of ["cockpit_comments", "cockpit_comment_messages", "manager_deliveries"]) {
        if (!hasColumn(db, table, "sealed")) db.exec(`ALTER TABLE ${table} ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0`);
      }
    },
  },
  {
    // The answer a cockpit command gave for a key (ADR-0048, H3), kept per person for a day: the same key and body answer
    // the stored result, another body is refused. `placed` is a lane.file whose create is in doubt: the node it went to and
    // what it asked, so a retry after a restart asks that node again. The answer and `placed` are sealed values (record-seal.ts);
    // `fingerprint` is a keyed digest of the body, never a plain hash of the ask. A release that does not know the table ignores it.
    version: 37,
    name: "cockpit commands: stored answers per person and key",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE IF NOT EXISTS cockpit_commands (
        person TEXT NOT NULL,
        key TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('placed', 'done')),
        node TEXT,
        placed TEXT,
        result TEXT,
        status INTEGER,
        at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (person, key)
      );
      CREATE INDEX IF NOT EXISTS cockpit_commands_expiry ON cockpit_commands(expires_at);
    `),
  },
  {
    version: 38,
    name: "topics and their module",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE IF NOT EXISTS topics (
        id TEXT PRIMARY KEY NOT NULL,
        module TEXT NOT NULL CHECK (module IN ('gtm', 'dev')),
        kind TEXT NOT NULL CHECK ((module = 'gtm' AND kind = 'topic') OR (module = 'dev' AND kind = 'project')),
        name TEXT NOT NULL,
        icon TEXT NOT NULL,
        intro TEXT NOT NULL,
        open INTEGER NOT NULL CHECK (open IN (0, 1)),
        created_at INTEGER NOT NULL,
        created_by TEXT NOT NULL,
        created_by_kind TEXT NOT NULL CHECK (created_by_kind IN ('person', 'agent')),
        renamed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS topics_module ON topics (module, created_at, id);
    `),
  },
  {
    // A reader's own view state (ADR-0050, H39): preferences per person ('' scope), a layout per device ('device:<id>') and the
    // pins' first use per module ('module:<id>'); the pins in the order chosen, and the pages last opened, per person and module.
    // A release that does not know the tables ignores them and shows the defaults.
    version: 39,
    name: "preferences: per person, device and module; pins; recent pages",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE IF NOT EXISTS cockpit_prefs (
        person TEXT NOT NULL,
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (person, scope, key)
      );
      CREATE TABLE IF NOT EXISTS cockpit_pins (
        person TEXT NOT NULL,
        module TEXT NOT NULL CHECK (module IN ('gtm', 'dev')),
        pin_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        PRIMARY KEY (person, module, pin_id)
      );
      CREATE TABLE IF NOT EXISTS cockpit_recent (
        person TEXT NOT NULL,
        module TEXT NOT NULL CHECK (module IN ('gtm', 'dev')),
        kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (person, module, kind, target_id)
      );
    `),
  },
  {
    version: 40,
    name: "people: persons, invitations, and whose each device is",
    compat: "breaking",
    up: db => {
      db.exec(`
        CREATE TABLE people (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT NOT NULL,
          short_name TEXT NOT NULL,
          email TEXT,
          role TEXT,
          state TEXT NOT NULL CHECK (state IN ('invited', 'active', 'removed')),
          invited_at INTEGER NOT NULL,
          joined_at INTEGER,
          removed_at INTEGER,
          invited_by TEXT NOT NULL
        );
        CREATE TABLE invitations (
          id TEXT PRIMARY KEY NOT NULL,
          person_id TEXT NOT NULL REFERENCES people(id),
          token_id TEXT NOT NULL UNIQUE,
          code_hash TEXT NOT NULL,
          topic_id TEXT,
          invited_at INTEGER NOT NULL,
          withdrawn_at INTEGER
        );
        CREATE INDEX invitations_person ON invitations (person_id);
        ALTER TABLE endpoints ADD COLUMN person_id TEXT REFERENCES people(id);
        ALTER TABLE pairing_tokens ADD COLUMN person_id TEXT REFERENCES people(id);
        CREATE INDEX endpoints_person ON endpoints (person_id, revoked_at);
        CREATE INDEX pairing_tokens_person ON pairing_tokens (person_id, redeemed_at);
      `);
    },
  },
  {
    version: 41,
    name: "lanes as records: topic, lead, what was asked",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE lane_records (
        identity TEXT PRIMARY KEY NOT NULL,
        history_id TEXT UNIQUE,
        cockpit_id TEXT,
        topic TEXT REFERENCES topics(id),
        module TEXT NOT NULL CHECK (module IN ('gtm', 'dev')),
        lead_kind TEXT CHECK (lead_kind IN ('person', 'agent')),
        lead_id TEXT,
        asked TEXT,
        source TEXT,
        filed_by TEXT,
        filed_at INTEGER,
        closed_at INTEGER
      );

      CREATE INDEX lane_records_cockpit ON lane_records(cockpit_id, topic);

      -- Old placements contain only a topic and the same stable lane identity. Filing and its actor are unknown.
      INSERT INTO lane_records (identity, topic, module)
      SELECT substr(s.key, length('cockpit:placement:') + 1), t.id, t.module
      FROM settings s
      JOIN topics t ON t.id = CASE WHEN json_valid(s.value) THEN json_extract(s.value, '$') END
      WHERE s.key GLOB 'cockpit:placement:session:?*' OR s.key GLOB 'cockpit:placement:window:?*';

      DELETE FROM settings
      WHERE key GLOB 'cockpit:placement:session:?*' OR key GLOB 'cockpit:placement:window:?*';
    `),
  },
  {
    version: 42,
    name: "topic access: grants per person and topic",
    compat: "additive",
    // What a member may do in each topic (H20): all, view or none. The previous release ignores the table.
    up: db => db.exec(`
      CREATE TABLE topic_grants (
        topic TEXT NOT NULL REFERENCES topics(id),
        person TEXT NOT NULL REFERENCES people(id),
        access TEXT NOT NULL CHECK (access IN ('all', 'view', 'none')),
        granted_by TEXT NOT NULL,
        granted_at INTEGER NOT NULL,
        changed_at INTEGER NOT NULL,
        PRIMARY KEY (topic, person)
      );
      CREATE INDEX topic_grants_person ON topic_grants (person);

      -- A person invited to a topic from the console before this migration holds view of it, as an invitation from the
      -- cockpit gives. A person who was removed, or an invitation that was withdrawn, holds nothing.
      INSERT OR IGNORE INTO topic_grants (topic, person, access, granted_by, granted_at, changed_at)
      SELECT i.topic_id, i.person_id, 'view', 'owner', i.invited_at, i.invited_at
      FROM invitations i
      JOIN people p ON p.id = i.person_id AND p.state <> 'removed'
      JOIN topics t ON t.id = i.topic_id
      WHERE i.withdrawn_at IS NULL;
    `),
  },
  {
    version: 43,
    name: "a link request can sign in a Mac",
    compat: "additive",
    // The Mac's name and install id on the request it started (S8b, H23): a request with a name is the Mac's, and its
    // approval signs that Mac in. The previous release reads link rows by name and ignores both columns.
    up: db => {
      if (!hasColumn(db, "link_requests", "app_device")) db.exec("ALTER TABLE link_requests ADD COLUMN app_device TEXT");
      if (!hasColumn(db, "link_requests", "install_id")) db.exec("ALTER TABLE link_requests ADD COLUMN install_id TEXT");
    },
  },
  {
    version: 44,
    name: "Mac link collections await first authenticated use",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE IF NOT EXISTS app_link_collections (
        link_id TEXT PRIMARY KEY NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        endpoint_id TEXT,
        pending_until INTEGER,
        CHECK ((endpoint_id IS NULL) = (pending_until IS NULL))
      );
      CREATE INDEX IF NOT EXISTS app_link_pending_expiry ON app_link_collections (pending_until)
        WHERE pending_until IS NOT NULL;
    `),
  },
  {
    version: 45,
    name: "closed cockpit lanes by roster id",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE closed_lanes (
        cockpit_id TEXT PRIMARY KEY NOT NULL,
        topic TEXT REFERENCES topics(id),
        lead_id TEXT,
        closed_at INTEGER NOT NULL
      );
    `),
  },
  {
    version: 46,
    name: "session lane states observed by the hub",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE lane_state_marks (
        cockpit_id TEXT PRIMARY KEY NOT NULL,
        node TEXT NOT NULL,
        state TEXT,
        observed_at INTEGER,
        exit_at TEXT,
        exit_code INTEGER,
        exit_signal TEXT,
        stop_requested_at INTEGER,
        exit_requested INTEGER NOT NULL DEFAULT 0
      );
    `),
  },
  {
    version: 47,
    name: "answers taken back (E15)",
    compat: "additive",
    // Per ask: how many answers were taken back and when, and what keeps their tap lines from answering it again: the
    // messages that carried one, the askings whose [untap] line was accepted, those of them that ended uncertain, how
    // many lines are owed a reading and how many were read when the latest answer was given, the
    // [untap] lines already read, the tap lines taken back, and whether the asker was never told. The previous release
    // never reads the table.
    up: db => db.exec(`
      CREATE TABLE answer_takebacks (
        escalation_id TEXT PRIMARY KEY NOT NULL,
        count INTEGER NOT NULL,
        at INTEGER NOT NULL,
        taps TEXT NOT NULL,
        lines TEXT NOT NULL,
        told TEXT NOT NULL,
        lost TEXT NOT NULL,
        owed INTEGER NOT NULL,
        read_before INTEGER NOT NULL,
        untaps TEXT NOT NULL,
        untold INTEGER NOT NULL CHECK (untold IN (0, 1)),
        blocked INTEGER NOT NULL CHECK (blocked IN (0, 1))
      );
    `),
  },
  {
    // Each byte value is sealed under its own row id. Only a forward can change its brief id.
    version: 48,
    name: "decision brief pictures",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE IF NOT EXISTS brief_pictures (
        id TEXT PRIMARY KEY NOT NULL,
        brief_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        position INTEGER NOT NULL,
        mime TEXT NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        bytes BLOB NOT NULL,
        size INTEGER NOT NULL,
        UNIQUE (brief_id, version, position)
      );
    `),
  },
  {
    version: 49,
    name: "shared Later for owner asks",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE decision_later (
        ask_id TEXT PRIMARY KEY NOT NULL,
        version TEXT NOT NULL,
        until_at INTEGER NOT NULL,
        set_at INTEGER NOT NULL
      );
    `),
  },
  {
    version: 50,
    name: "scheduled workspace briefs",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE brief_editions (
        slot TEXT PRIMARY KEY NOT NULL,
        due_at INTEGER NOT NULL,
        asked_at INTEGER,
        filed_at INTEGER,
        updated_at INTEGER,
        published_at INTEGER,
        facts_at INTEGER,
        covered_at INTEGER,
        sealed_text TEXT,
        quiet INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX brief_editions_due ON brief_editions (due_at);
    `),
  },
  {
    version: 51,
    name: "relay control and independent talk history",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE relay_control (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
      CREATE TABLE relay_questions (talk TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE relay_calls (talk TEXT PRIMARY KEY, day TEXT NOT NULL);
      CREATE TABLE relay_token (id INTEGER PRIMARY KEY CHECK(id=1), hash TEXT NOT NULL);
    `),
  },
  {
    version: 52,
    name: "outside messages and their pending digest",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE outside_messages (
        id TEXT PRIMARY KEY NOT NULL,
        token_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        level TEXT NOT NULL CHECK(level IN ('now', 'later')),
        because TEXT,
        key_hash TEXT,
        body TEXT NOT NULL,
        retired_at INTEGER,
        state TEXT NOT NULL DEFAULT 'waiting' CHECK(state IN ('waiting', 'batched', 'history'))
      );
      CREATE INDEX outside_messages_at ON outside_messages (at);
      CREATE INDEX outside_messages_retired ON outside_messages (retired_at) WHERE retired_at IS NOT NULL;
      CREATE INDEX outside_messages_token_at ON outside_messages (token_id, at);
      CREATE INDEX outside_messages_key ON outside_messages (token_id, key_hash, at);
      CREATE INDEX outside_messages_state ON outside_messages (state, level, at);
      CREATE TABLE outside_digest (
        slot INTEGER PRIMARY KEY CHECK(slot = 1),
        id TEXT NOT NULL,
        lane TEXT NOT NULL,
        oldest_at INTEGER NOT NULL,
        message_count INTEGER NOT NULL CHECK(message_count >= 0),
        body TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT 'unbound',
        bound_at INTEGER
      );
    `),
  },
  {
    version: 53,
    name: "agent-written cockpit pages",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE own_pages (
        slug TEXT PRIMARY KEY NOT NULL,
        owner_token TEXT NOT NULL,
        owner_lane TEXT NOT NULL,
        title TEXT NOT NULL,
        html TEXT NOT NULL,
        by_name TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX own_pages_updated ON own_pages (updated_at);
    `),
  },
  {
    version: 54,
    name: "versioned overview sheets",
    compat: "additive",
    up: db => db.exec(`
      CREATE TABLE overview_sheets (
        version INTEGER PRIMARY KEY,
        sheet TEXT NOT NULL
      );
    `),
  },
  {
    version: 55,
    name: "delivery receipts for signed letters",
    compat: "additive",
    up: db => db.exec("ALTER TABLE decision_briefs ADD COLUMN letter_delivery TEXT"),
  },
  {
    version: 56,
    name: "require a hub that protects owner-signed letter decisions",
    compat: "breaking",
    // The runner raises the floor in the same transaction.
    up: () => {},
  },
  {
    version: 57,
    name: "require the hub that limits access to stored letters",
    compat: "breaking",
    up: db => db.exec(`
      DELETE FROM own_pages WHERE slug = 'letters'
        AND owner_token IN (SELECT id FROM agent_tokens WHERE instr(',' || scopes || ',', ',post-bridge,') > 0)
    `),
  },
];

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

// Runs every migration newer than the database's user_version, in order, in one IMMEDIATE transaction that ends by
// setting user_version and the floor. Throws DatabaseFromFuture, changing nothing, if the database's floor is above
// this hub (§11.1). Person-bound devices raise the floor because an older hub would read them as the owner's.
export function migrate(db: Database.Database, migrations: readonly Migration[] = MIGRATIONS): { from: number; to: number } {
  return runMigrations(db, migrations, (found, known) => new DatabaseFromFuture(found, known));
}
