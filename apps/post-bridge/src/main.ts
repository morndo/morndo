#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { CommandFailure, commands, credentials, Failure, settings, Stop } from "./commands.ts";
import { brief, DAY, digestOf, guard, hash, keyOf, letters, notices, opened, page, parts, reference, sender, topicOf, validDecision, validDigest } from "./letters.ts";

type Entry = { digest: string; due: number; decision?: string; finished?: boolean; reject?: "redaction" | "private" | "display" | "decision" };
type Decision = { id: string; version: number; status: string; topic: string; answer: null | { byOwner: boolean; kind: string; key?: string }; brief: ReturnType<typeof brief> };
const closed = (request: Decision) => ["withdrawn", "expired", "settled", "declined"].includes(request.status);
const notice = {
  private: "An outgoing letter was discarded by the private word rule.",
  redaction: "An outgoing letter was discarded by the redaction rule.",
  display: "An outgoing letter was discarded by the literal display rule.",
  decision: "An outgoing letter was discarded.",
};

const healthNotice = {
  full: "The letter home or mailbox reached a limit.",
  refused: "The letter home or mailbox refused an operation.",
  held: "Outgoing letters are waiting for mailbox acceptance.",
};
type Condition = keyof typeof healthNotice;
class HomeStopped extends Error {}

async function pass(config: ReturnType<typeof settings>, state: DatabaseSync) {
  const { run, check } = commands(config);
  const post = async (args: string[]) => {
    const fetching = args[0] === "list" || args[0] === "read";
    try { return await run("post", args, undefined, undefined, fetching ? 50_000 : 8_000); }
    catch (error) {
      if (error instanceof CommandFailure && error.code === 70) throw new HomeStopped();
      throw error;
    }
  };
  try {
    const status = JSON.parse(await post(["status", "--json"])) as { stopped?: boolean; drafts?: boolean; joined?: boolean };
    if (status.stopped === true) return;
    if (status.drafts !== true || status.joined !== true || status.stopped !== false) throw new Failure("post home must be joined in draft mode");
    const keys = credentials(config);
    const filtering = guard(config.home, keys);
    const decide = (args: string[], input?: string) => run("decide", args, input, keys.manager);
    const capabilities = JSON.parse(await decide(["list", "--capabilities", "--json"])) as { postBridgeDecisionVersion?: number };
    if (capabilities?.postBridgeDecisionVersion !== 2) throw new Failure("The hub needs post bridge decision support.");
    const tell = (key: string, from: string, input: string) => run("board", ["tell", "--from", from, "--key", key, "-"], input, keys.outside);
    const conditions = new Set<Condition>();
    const history = async () => {
      const raw = await post(["history", "--json"]);
      for (const note of notices(raw)) {
        if (note.startsWith("REFUSED a letter:")) conditions.add(note === "REFUSED a letter: the held quota is full" ? "full" : "refused");
      }
      return letters(raw);
    };
    const show = async (id: string): Promise<Decision> => {
      const value = JSON.parse(await decide(["show", id, "--json"])) as Decision;
      if (value?.id !== id || !value.brief || typeof value.version !== "number" || typeof value.status !== "string") {
        throw new Failure("decision JSON invalid");
      }
      if (value.answer !== null && typeof value.answer?.byOwner !== "boolean") {
        throw new Failure("The hub needs post bridge decision support.");
      }
      return value;
    };

    const read = state.prepare("SELECT value FROM bridge WHERE id = ?");
    const write = state.prepare("INSERT INTO bridge (id,value) VALUES (?,?) ON CONFLICT (id) DO UPDATE SET value=excluded.value");
    const remove = state.prepare("DELETE FROM bridge WHERE id = ?");
    const get = (id: string) => read.get(id)?.value as string | undefined;
    const put = (ref: string, entry: Entry) => write.run("out/" + ref, JSON.stringify(entry));
    const recover = async (ref: string) => {
      const values = JSON.parse(await decide(["list", "--json"])) as { id: string; topic: string }[];
      const matches = values.filter(item => item.topic === topicOf(ref));
      if (matches.length > 1 || (matches[0] && !validDecision(matches[0].id))) throw new Failure("decision recovery ambiguous");
      return matches[0]?.id;
    };

    const drafts = letters(await post(["drafts", "--json"]));
    const before = await history();
    const byRef = new Map(before.filter(l => l.direction === "outgoing").map(l => [reference(l), l]));
    for (const draft of drafts) byRef.set(reference(draft), draft);
    let incomplete = false;
    const attempt = async (label: string, work: () => Promise<void>) => {
      try { await work(); }
      catch (err) {
        if (err instanceof Stop || err instanceof HomeStopped) throw err;
        if (err instanceof CommandFailure && err.message.startsWith("post ")) {
          if (err.code === 67) { conditions.add("refused"); return; }
          if (err.code === 75 || err.code === 77) { conditions.add("full"); return; }
          if (err.code === 78 || (err.code === 66 && /^post (read|release|discard) /.test(err.message))) return;
        }
        incomplete = true;
        console.error(label + " " + (err instanceof Failure ? err.message : "invalid response or state"));
      }
    };
    const tracked = state.prepare("SELECT substr(id, 5) AS ref FROM bridge WHERE id LIKE 'out/%'").all();
    const draftRefs = new Set([...tracked.map(row => String(row.ref)), ...drafts.map(reference)]);
    for (const ref of draftRefs) {
      await attempt(keyOf(ref), async () => {
        const letter = byRef.get(ref);
        const saved = get("out/" + ref);
        const id = letter?.id;
        let entry = saved ? JSON.parse(saved) as Entry : undefined;
        if (!letter || !id) {
          if (entry?.decision && !entry.finished && validDecision(entry.decision) && !closed(await show(entry.decision))) {
            await decide(["settle", entry.decision]);
          }
          remove.run("out/" + ref);
          return;
        }
        if (entry?.finished) return;
        if (letter.text === null) throw new Failure("outgoing letter content missing");
        if (!entry) {
          if (!validDigest(letter.digest)) throw new Failure("draft digest invalid");
          entry = { digest: letter.digest, due: Date.now() + DAY };
          const rule = filtering.rule(letter);
          if (rule) entry.reject = rule;
          else if (!letter.line || digestOf(letter) !== entry.digest) entry.reject = "decision";
          put(ref, entry);
        }
        if (!validDigest(entry.digest) || (entry.decision !== undefined && !validDecision(entry.decision))) throw new Failure("bridge state invalid");
        const matching = letter.line !== null && letter.digest === entry.digest && digestOf(letter) === entry.digest;
        if (!entry.decision && !entry.reject) {
          // A lost response from new can leave an already-filed decision under this draft's unique topic.
          const recovered = saved ? await recover(ref) : undefined;
          if (recovered) entry.decision = recovered;
          if (!entry.decision && (!matching || letter.state !== "draft" || Date.now() >= entry.due)) entry.reject = "decision";
          if (!entry.decision && !entry.reject) {
            const rule = filtering.rule(letter);
            if (rule) entry.reject = rule;
            else {
              const result = (await decide(["new", "-", "--json"], JSON.stringify(brief(letter, entry.due)))).trim();
              if (!validDecision(result)) throw new Failure("decision id invalid");
              entry.decision = result;
              put(ref, entry);
              return;
            }
          }
          put(ref, entry);
        }
        // Already released letters are immutable and may still be awaiting a mailbox receipt.
        const request = entry.decision ? await show(entry.decision) : undefined;
        if (letter.state === "held") return;
        if (letter.state !== "sent" && !entry.reject) {
          const expected = brief(letter, entry.due);
          const intact = matching && request?.version === 1 && request.topic === expected.topic &&
            request.brief.due === entry.due && isDeepStrictEqual(request.brief.blocks, expected.blocks) &&
            isDeepStrictEqual(request.brief.options, expected.options);
          if (letter.state === "draft" && intact && request && !closed(request)) {
            if (request.status !== "open" || request.answer?.byOwner !== true) return;
            if (request.answer.kind === "option" && request.answer.key === "A") {
              // show is the last child before release. Part A checks the same digest again under the home lock.
              try { await post(["release", id, entry.digest, "--json"]); }
              catch (err) {
                if (!(err instanceof CommandFailure) || err.code !== 68) throw err;
                entry.reject = "decision";
              }
            } else entry.reject = "decision";
          } else entry.reject = "decision";
          if (entry.reject) put(ref, entry);
        }
        if (entry.reject && letter.state !== "sent") {
          await post(["discard", id]);
          await tell("letter:" + keyOf(ref) + ":discard", "Post bridge", notice[entry.reject]);
        }
        if (entry.decision && request && !closed(request)) await decide(["settle", entry.decision]);
        // Keep the pairing through the history window, including discarded drafts.
        put(ref, { ...entry, finished: true });
      });
    }

    let fetched = false;
    await attempt("inbox", async () => {
      await post(["list", "--json"]);
      fetched = true;
    });
    let opens = 0;
    const inbox = (await history()).filter(l => l.direction === "incoming" && (l.state === "new" || l.state === "read"));
    const pending = [...inbox.filter(l => l.state === "read"), ...inbox.filter(l => l.state === "new")];
    for (const letter of pending) {
      const ref = reference(letter);
      const checkpoint = "in/" + ref;
      if (get(checkpoint)) continue;
      if (letter.text === null && (!fetched || opens >= 32)) continue;
      await attempt(keyOf(ref), async () => {
        let mail = letter;
        if (mail.text === null) {
          opens++;
          mail = opened(await post(["read", ref, "--json"]), ref);
        }
        if (mail.text === null) throw new Failure("opened letter content missing");
        for (const [index, text] of parts(mail.text).entries()) {
          await tell(`letter:${keyOf(ref)}:${index + 1}`, sender(mail.from), text);
        }
        write.run(checkpoint, String(mail.time));
      });
    }
    state.prepare("DELETE FROM bridge WHERE id LIKE 'in/%' AND CAST(value AS INTEGER) <= ?")
      .run(Math.floor(Date.now() / 1000) - 30 * DAY / 1000);

    const latest = await history();
    if (latest.some(l => l.direction === "outgoing" && l.state === "held")) conditions.add("held");
    for (const condition of Object.keys(healthNotice) as Condition[]) {
      const id = "health/" + condition;
      const saved = get(id);
      if (!saved && !conditions.has(condition)) continue;
      const receipt = saved ? JSON.parse(saved) as { key: string; sent?: true } : { key: randomBytes(24).toString("hex") };
      await attempt("notice " + condition, async () => {
        if (!receipt.sent) {
          write.run(id, JSON.stringify(receipt));
          await tell(`letter:${receipt.key}:notice`, "Post bridge", healthNotice[condition]);
          write.run(id, JSON.stringify({ ...receipt, sent: true }));
        }
        if (!conditions.has(condition) && fetched && !incomplete) remove.run(id);
      });
    }
    const html = page(latest, filtering.visible);
    const digest = hash(html);
    if (get("page") !== digest) {
      await run("board", ["page", "put", "letters", "-", "--title", "Letters"], html, keys.manager);
      write.run("page", digest);
    }
    check();
    if (incomplete) throw new Failure("pass incomplete");
  } catch (error) {
    if (error instanceof HomeStopped) return;
    if (!(error instanceof Stop)) throw error;
    await post(["stop"]);
  }
}

async function main() {
  if (process.argv.length !== 3) throw new Failure("usage: morndo-post-bridge SETTINGS");
  process.umask(0o077);
  const config = settings(process.argv[2]!);
  // A separate SQLite connection holds a kernel-released write lock across child
  // processes. The state connection commits each checkpoint independently.
  const lockPath = join(config.dir, "bridge.lock");
  closeSync(openSync(lockPath, "a", 0o600));
  const lock = new DatabaseSync(lockPath);
  try {
    try { lock.exec("BEGIN IMMEDIATE"); }
    catch (error) {
      if ((error as { errcode?: number }).errcode !== 5) throw error;
      console.log("pass locked");
      return;
    }
    const { check, run } = commands(config);
    try { check(); }
    catch (error) {
      if (!(error instanceof Stop)) throw error;
      await run("post", ["stop"]);
      return;
    }
    const state = new DatabaseSync(join(config.dir, "bridge.sqlite"));
    try {
      state.exec("CREATE TABLE IF NOT EXISTS bridge (id TEXT PRIMARY KEY, value TEXT NOT NULL)");
      await pass(config, state);
    } finally { state.close(); }
  } finally { lock.close(); }
}

try { await main(); }
catch (error) {
  console.error(error instanceof Failure ? error.message : "bridge state or response invalid");
  process.exitCode = 1;
}
