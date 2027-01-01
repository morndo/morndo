#!/usr/bin/env node
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { commands, credentials, Failure, settings, Stop } from "./commands.ts";
import { brief, DAY, digestOf, guard, hash, letters, page, parts, sender, topicOf, validDecision, validDigest, validId } from "./letters.ts";

type Entry = { digest: string; due: number; decision?: string; finished?: boolean; reject?: "redaction" | "private" | "display" | "decision" };
type Decision = { id: string; version: number; status: string; topic: string; answer: null | { byOwner: boolean; kind: string; key?: string }; brief: ReturnType<typeof brief> };
const closed = (request: Decision) => ["withdrawn", "expired", "settled", "declined"].includes(request.status);
const notice = {
  private: "An outgoing letter was discarded by the private word rule.",
  redaction: "An outgoing letter was discarded by the redaction rule.",
  display: "An outgoing letter was discarded by the literal display rule.",
  decision: "An outgoing letter was discarded.",
};

async function pass(config: ReturnType<typeof settings>, state: DatabaseSync) {
  const { run, check } = commands(config);
  const post = (args: string[]) => run("post", args);
  try {
    const status = JSON.parse(await post(["status", "--json"])) as { stopped?: boolean; drafts?: boolean; joined?: boolean };
    if (status.stopped === true) return;
    if (status.drafts !== true || status.joined !== true || status.stopped !== false) throw new Failure("post home must be joined in draft mode");
    const keys = credentials(config);
    const filtering = guard(config.home, keys);
    const decide = (args: string[], input?: string) => run("decide", args, input, keys.manager);
    const tell = (key: string, from: string, input: string) => run("board", ["tell", "--from", from, "--key", key, "-"], input, keys.outside);
    const history = async () => letters(await post(["history", "--json"]));
    const show = async (id: string): Promise<Decision> => {
      const value = JSON.parse(await decide(["show", id, "--json"])) as Decision;
      if (value?.id !== id || !value.brief || typeof value.version !== "number" || typeof value.status !== "string") {
        throw new Failure("decision JSON invalid");
      }
      return value;
    };

    const read = state.prepare("SELECT value FROM bridge WHERE id = ?");
    const write = state.prepare("INSERT INTO bridge (id,value) VALUES (?,?) ON CONFLICT (id) DO UPDATE SET value=excluded.value");
    const remove = state.prepare("DELETE FROM bridge WHERE id = ?");
    const get = (id: string) => read.get(id)?.value as string | undefined;
    const put = (id: string, entry: Entry) => write.run(id, JSON.stringify(entry));
    const recover = async (id: string) => {
      const values = JSON.parse(await decide(["list", "--json"])) as { id: string; topic: string }[];
      const matches = values.filter(item => item.topic === topicOf(id));
      if (matches.length > 1 || (matches[0] && !validDecision(matches[0].id))) throw new Failure("decision recovery ambiguous");
      return matches[0]?.id;
    };

    const drafts = letters(await post(["drafts", "--json"]));
    const before = await history();
    const byId = new Map(before.filter(l => l.direction === "outgoing").map(l => [l.id, l]));
    for (const draft of drafts) byId.set(draft.id, draft);
    let error: Failure | undefined;
    const attempt = async (id: string, work: () => Promise<void>) => {
      try { await work(); }
      catch (err) {
        if (err instanceof Stop) throw err;
        error = new Failure(id + " " + (err instanceof Failure ? err.message : "invalid response or state"));
        console.error(error.message);
      }
    };
    const tracked = state.prepare("SELECT id FROM bridge WHERE id != 'page'").all();
    const draftIds = new Set([...tracked.map(row => row.id), ...drafts.map(l => l.id)]);
    for (const id of draftIds) {
      if (!validId(id)) throw new Failure("bridge state invalid");
      await attempt(id, async () => {
        const letter = byId.get(id);
        const saved = get(id);
        let entry = saved ? JSON.parse(saved) as Entry : undefined;
        if (!letter) {
          if (entry?.decision && !entry.finished && !closed(await show(entry.decision))) await decide(["settle", entry.decision]);
          remove.run(id);
          return;
        }
        if (entry?.finished) return;
        if (!entry) {
          if (!validDigest(letter.digest)) throw new Failure("draft digest invalid");
          entry = { digest: letter.digest, due: Date.now() + DAY };
          const rule = filtering.rule(letter);
          if (rule) entry.reject = rule;
          else if (digestOf(letter) !== entry.digest) entry.reject = "decision";
          put(id, entry);
        }
        if (!validDigest(entry.digest) || (entry.decision !== undefined && !validDecision(entry.decision))) throw new Failure("bridge state invalid");
        const matching = letter.digest === entry.digest && digestOf(letter) === entry.digest;
        if (!entry.decision && !entry.reject) {
          // A lost response from new can leave an already-filed decision under this draft's unique topic.
          const recovered = await recover(id);
          if (recovered) entry.decision = recovered;
          if (!entry.decision && (!matching || letter.state !== "draft" || Date.now() >= entry.due)) entry.reject = "decision";
          if (!entry.decision && !entry.reject) {
            const rule = filtering.rule(letter);
            if (rule) entry.reject = rule;
            else {
              const result = (await decide(["new", "-", "--json"], JSON.stringify(brief(letter, entry.due)))).trim();
              if (!validDecision(result)) throw new Failure("decision id invalid");
              entry.decision = result;
              put(id, entry);
              return;
            }
          }
          put(id, entry);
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
                if (!(err instanceof Failure) || err.message !== "post release exit 68") throw err;
                entry.reject = "decision";
              }
            } else entry.reject = "decision";
          } else entry.reject = "decision";
          if (entry.reject) put(id, entry);
        }
        if (entry.reject && letter.state !== "sent") {
          await post(["discard", id]);
          await tell("letter:" + id + ":discard", "Post bridge", notice[entry.reject]);
        }
        if (entry.decision && request && !closed(request)) await decide(["settle", entry.decision]);
        // Keep the pairing through the history window, including discarded drafts.
        put(id, { ...entry, finished: true });
      });
    }

    try { await post(["list", "--json"]); }
    catch (err) {
      if (err instanceof Stop) throw err;
      error = err instanceof Failure ? err : new Failure("post list failed");
      console.error(error.message);
    }
    const fetched = await history();
    for (const letter of fetched.filter(l => l.direction === "incoming" && l.state === "new")) {
      await attempt(letter.id, async () => {
        for (const [index, text] of parts(letter.text).entries()) {
          await tell(`letter:${letter.id}:${index + 1}`, sender(letter.from), text);
        }
        await post(["read", letter.id, "--json"]);
      });
    }

    const html = page(await history(), filtering.visible);
    const digest = hash(html);
    if (get("page") !== digest) {
      await run("board", ["page", "put", "letters", "-", "--title", "Letters"], html, keys.manager);
      write.run("page", digest);
    }
    check();
    if (error) throw new Failure("pass incomplete");
  } catch (error) {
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
