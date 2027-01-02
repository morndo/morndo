#!/usr/bin/env node
import { LETTER_APPROVAL_SECONDS, isLetter, isLetterApproval, sameLetter, type Letter as Snapshot, type LetterApproval, type LetterDelivery } from "@morndo/domain";
import { randomBytes } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { lintForFiling } from "@morndo/protocol";
import { CommandFailure, commands, credentials, Failure, privateWords, settings, Stop } from "./commands.ts";
import {
  brief, DAY, digestOf, guard, hash, historyPage, keyOf, lettersPage, opened, parts,
  reference, SEND_LABEL, sender, topicOf, validDecision, validDigest, type Letter, type OpenLetter, type PinStatus,
} from "./letters.ts";

type Entry = {
  digest: string;
  due?: number;
  decision?: string;
  finished?: boolean;
  releaseStarted?: boolean;
  filingNotified?: boolean;
  reject?: "redaction" | "private" | "display" | "decision" | "filing" | undefined;
};
type Decision = {
  id: string; version: number; status: string; topic: string;
  answer: null | { byOwner: boolean; version: number | null; kind: string; key?: string; label?: string; letterApproval?: LetterApproval };
  brief: unknown;
  letter?: Snapshot;
  letterDelivery?: LetterDelivery;
};
type Filing = { id: string; due: number };
const closed = (request: Decision) => ["withdrawn", "expired", "settled", "declined"].includes(request.status);
const notice = {
  private: "An outgoing letter was discarded by the private word rule.",
  redaction: "An outgoing letter was discarded by the redaction rule.",
  display: "An outgoing letter was discarded by the literal display rule.",
  decision: "An outgoing letter was discarded.",
  filing: "An outgoing letter was discarded because it could not be filed for review.",
};

const healthNotice = {
  full: "The letter home or mailbox reached a limit.",
  refused: "The letter home or mailbox refused an operation.",
  held: "Outgoing letters are waiting for mailbox acceptance.",
};
type Condition = keyof typeof healthNotice;

async function pass(config: ReturnType<typeof settings>, state: DatabaseSync) {
  const { run, check } = commands(config);
  const post = async (args: string[], input?: string) => {
    const fetching = args[0] === "list" || args[0] === "read";
    return run("post", args, input, undefined, fetching ? 50_000 : 8_000);
  };
  async function* history() {
    let after: string | null = null;
    do {
      const cursor: string[] = after === null ? [] : ["--after", after];
      const page = historyPage(await post(["history", "--json", "--verified-only", "--limit", "128", ...cursor]));
      if (page.next !== null && (page.next === after || page.letters.length === 0)) throw new Failure("post history cursor invalid");
      after = page.next;
      yield page;
    } while (after !== null);
  }

  try {
    const status = JSON.parse(await post(["status", "--json"])) as PinStatus & { stopped?: boolean; drafts?: boolean; joined?: boolean };
    if (status.drafts !== true || status.joined !== true || typeof status.stopped !== "boolean") throw new Failure("post home must be joined in draft mode");
    const keys = credentials(config);
    const filtering = guard(config.home, keys);
    const decide = (args: string[], input?: string) => run("decide", args, input, keys.manager);
    const capabilities = JSON.parse(await decide(["list", "--capabilities", "--json"]).catch(error => {
      if (error instanceof Stop) throw error;
      throw new Failure("The hub needs post bridge decision support and a dedicated post-bridge credential.");
    })) as { postBridgeDecisionVersion?: number };
    if (capabilities?.postBridgeDecisionVersion !== 5) throw new Failure("The hub needs post bridge decision support.");
    const tell = (key: string, from: string, input: string) => run(
      "board", ["tell", "--from=" + from, "--key=" + key, "--", "-"], input, keys.outside,
    );

    const show = async (id: string): Promise<Decision> => {
      const value = JSON.parse(await decide(["show", id, "--json"])) as Decision;
      if (value?.id !== id || !value.brief || typeof value.version !== "number" || typeof value.status !== "string") {
        throw new Failure("decision JSON invalid");
      }
      if (value.answer !== null && (typeof value.answer?.byOwner !== "boolean" ||
          (value.answer.byOwner && !Number.isSafeInteger(value.answer.version)))) {
        throw new Failure("The hub needs post bridge decision support.");
      }
      return value;
    };
    const recover = async (ref: string): Promise<Filing | null> => {
      const { filing } = JSON.parse(await decide(["list", "--letter-topic=" + topicOf(ref), "--json"])) as { filing: Filing | null };
      if (filing !== null && (!validDecision(filing?.id) || !Number.isSafeInteger(filing.due))) {
        throw new Failure("first decision filing invalid");
      }
      return filing;
    };
    const settle = async (request: Decision | undefined) => {
      if (request?.letterDelivery?.state === "open" || request?.letterDelivery?.state === "on_its_way") {
        await decide(["letter-delivery", request.id, "-"], JSON.stringify({
          version: request.version, state: "not_sent", reason: "draft_changed", accepted_at: null,
        }));
      } else if (request && !request.letterDelivery && !closed(request)) await decide(["settle", request.id]);
    };

    const read = state.prepare("SELECT value FROM bridge WHERE id = ?");
    const write = state.prepare("INSERT INTO bridge (id,value) VALUES (?,?) ON CONFLICT (id) DO UPDATE SET value=excluded.value");
    const remove = state.prepare("DELETE FROM bridge WHERE id = ?");
    const get = (id: string) => read.get(id)?.value as string | undefined;
    const entryFor = (ref: string): Entry | undefined => {
      const raw = get("out/" + ref);
      return raw ? JSON.parse(raw) as Entry : undefined;
    };
    const put = (ref: string, entry: Entry) => write.run("out/" + ref, JSON.stringify(entry));

    const conditions = new Set<Condition>();
    let incomplete = false;
    const attempt = async (label: string, work: () => Promise<void>): Promise<boolean> => {
      try { await work(); return true; }
      catch (err) {
        if (err instanceof Stop) throw err;
        if (err instanceof CommandFailure && err.message.startsWith("post ")) {
          if (err.code === 70) return false;
          if (err.code === 67) { conditions.add("refused"); return false; }
          if (err.code === 75 || err.code === 77) { conditions.add("full"); return false; }
          if (err.code === 78 || (err.code === 66 && /^post (read|release|discard) /.test(err.message))) return false;
        }
        incomplete = true;
        console.error(label + " " + (err instanceof Failure ? err.message : "invalid response or state"));
        return false;
      }
    };

    const external = (letter: Letter) => letter.direction === "outgoing" &&
      (letter.state === "sent" || letter.state === "held") && !entryFor(reference(letter))?.releaseStarted;

    const delivery = new Map<string, LetterDelivery>();
    const report = async (request: Decision, ref: string, outcome: LetterDelivery) => {
      const previous = request.letterDelivery;
      if (previous?.state !== outcome.state || previous.reason !== outcome.reason || previous.accepted_at !== outcome.accepted_at) {
        await decide(["letter-delivery", request.id, "-"], JSON.stringify({ version: request.version, ...outcome }));
      }
      delivery.set(ref, { ...outcome, deliverable_until: outcome.state === "on_its_way" ? previous?.deliverable_until ?? null : null });
    };
    const exportLetter = async (id: string): Promise<Snapshot> => {
      const snapshot: unknown = JSON.parse(await post(["approval", id, "--json"]));
      if (!isLetter(snapshot)) throw new Failure("post letter approval snapshot invalid");
      return snapshot;
    };
    const release = async (id: string, approval: LetterApproval): Promise<number> => {
      const receipt = JSON.parse(await post(["release", "--json", "--", id], JSON.stringify(approval)));
      if (receipt.id !== id || receipt.state !== "sent" || !Number.isSafeInteger(receipt.accepted_at) || receipt.accepted_at <= 0) {
        throw new Failure("post did not give a timed mailbox receipt");
      }
      return receipt.accepted_at;
    };
    const answersFor = async (snapshot: Snapshot) => {
      if (!snapshot.reply) return null;
      let found: OpenLetter | null = null;
      for await (const batch of history()) {
        for (const candidate of batch.letters) {
          if (candidate.text === null || candidate.line !== snapshot.receiver_line ||
              (snapshot.reply !== candidate.id && snapshot.reply !== reference(candidate))) continue;
          if (found) return null;
          found = candidate;
        }
      }
      if (!found) return null;
      const clean = guard(config.home, { ...keys, words: privateWords(config) }).visible;
      return {
        subject: Array.from(clean(found.about)).slice(0, 200).join(""),
        opening: Array.from(clean(found.text)).slice(0, 200).join(""),
      };
    };
    const outgoing = async (letter: OpenLetter) => {
      const ref = reference(letter);
      const key = "letter:" + keyOf(ref);
      let entry = entryFor(ref);
      // A receipt written by post survives a bridge crash before reporting it.
      if (letter.state === "sent" && external(letter) && !get("external/" + ref)) {
        await tell(key + ":external", "Post bridge", "An outgoing letter was sent without a bridge release.");
        write.run("external/" + ref, String(letter.time));
      }
      if (!entry && letter.state !== "draft") return;
      if (!entry) {
        if (!validDigest(letter.digest)) throw new Failure("draft digest invalid");
        entry = { digest: letter.digest };
        put(ref, entry);
      }
      if (!validDigest(entry.digest) || (entry.decision !== undefined && !validDecision(entry.decision))) {
        throw new Failure("bridge state invalid");
      }
      if (letter.state === "draft" && entry.releaseStarted) {
        delete entry.releaseStarted;
        put(ref, entry);
      }
      if (!entry.decision) {
        const found = await recover(ref);
        if (found) {
          entry.decision = found.id;
          entry.due = found.due;
          put(ref, entry);
        }
      }
      if (letter.state === "draft" && !entry.decision && !entry.reject) {
        if (status.stopped) return;
        const now = Date.now();
        entry.reject = filtering.rule(letter) ?? (letter.line === null ? "decision" : undefined);
        if (!entry.reject) {
          const snapshot = await exportLetter(letter.id);
          const draft = { ...brief(letter, now + DAY), letter: snapshot, answers: await answersFor(snapshot) };
          // The structured snapshot replaces duplicate examples if the prose lint runs out of room.
          const { blocks: _blocks, ...structured } = draft;
          const filed = lintForFiling(draft, now).brief ? draft : structured;
          const lint = lintForFiling(filed, now);
          if (!lint.brief) {
            entry.reject = lint.problems.some(problem => problem.code === "letter_redacted") ? "redaction" : "filing";
          } else {
            try {
              const id = (await decide(["new", "-", "--json"], JSON.stringify(filed))).trim();
              const found = await recover(ref);
              if (!validDecision(id) || found?.id !== id) throw new Failure("decision filing invalid");
              put(ref, { ...entry, decision: id, due: found.due });
            } catch (error) {
              if (error instanceof Stop) throw error;
              if (!entry.filingNotified) {
                await tell(key + ":filing", "Post bridge", "An outgoing letter is waiting for its owner decision to be filed.");
                put(ref, { ...entry, filingNotified: true });
              }
              throw error;
            }
            return;
          }
        }
      }
      const discard = async () => {
        if (letter.state === "draft" || letter.state === "held") await post(["discard", "--", letter.id]);
        if (entry.reject) await tell(key + ":discard", "Post bridge", notice[entry.reject]);
      };
      if (!entry.decision) {
        if (entry.reject) { put(ref, entry); await discard(); }
        return;
      }
      const request = await show(entry.decision);
      if (!request.letterDelivery) {
        // A filing left by an older bridge carries no structured authorization.
        if (letter.state === "draft") {
          delete entry.decision;
          delete entry.due;
          put(ref, entry);
        }
        return;
      }
      delivery.set(ref, request.letterDelivery);
      if (request.letterDelivery.state === "sent") return;
      if (letter.state === "sent" && Number.isSafeInteger(letter.accepted_at) && entry.releaseStarted) {
        await report(request, ref, { state: "sent", reason: null, accepted_at: letter.accepted_at! });
        return;
      }
      const approval = request.answer?.letterApproval;
      // Only a receipt can change the outcome after the ciphertext has been retired.
      if (entry.releaseStarted && !status.stopped &&
          (letter.state === "discarded" && letter.receipt_pending || letter.state === "sent" && letter.accepted_at === undefined)) {
        try {
          const receipt = JSON.parse(await post(["receipt", "--json", "--", letter.id]));
          if (receipt.id !== letter.id || receipt.state !== "sent" || !Number.isSafeInteger(receipt.accepted_at) || receipt.accepted_at <= 0) {
            throw new Failure("post did not give a timed mailbox receipt");
          }
          await report(request, ref, { state: "sent", reason: null, accepted_at: receipt.accepted_at });
          return;
        } catch (error) {
          if (!(error instanceof CommandFailure) || ![66, 70, 75, 76, 77].includes(error.code ?? 0)) throw error;
        }
      }
      if (request.letterDelivery.state === "not_sent") {
        entry.reject ??= "decision";
        await discard();
        return;
      }
      if (letter.state === "discarded") {
        const reason = request.letterDelivery.state === "open" ? "draft_changed" : letter.send_failure ?? "draft_changed";
        await report(request, ref, { state: "not_sent", reason, accepted_at: null });
        return;
      }
      if (letter.state !== "draft" && letter.state !== "held") return;
      const fail = async (reason: NonNullable<LetterDelivery["reason"]>) => {
        await discard();
        await report(request, ref, { state: "not_sent", reason, accepted_at: null });
      };
      if (!isLetter(request.letter)) return;
      const currentRule = guard(config.home, { ...keys, words: privateWords(config) }).rule(letter);
      if (letter.digest !== entry.digest || digestOf(letter) !== entry.digest ||
          currentRule || (!status.stopped && !sameLetter(request.letter, await exportLetter(letter.id)))) {
        entry.reject = currentRule ?? "decision";
        put(ref, entry);
        await fail("draft_changed");
        return;
      }
      const answer = request.answer;
      if (request.letterDelivery.state !== "on_its_way") return;
      if (!approval) return;
      if (answer?.byOwner !== true ||
          answer.version !== request.version || answer.kind !== "option" || answer.key !== "A" || answer.label !== SEND_LABEL ||
          !isLetterApproval(approval) || !sameLetter(request.letter, approval.letter)) {
        await fail("approval_refused");
        return;
      }
      if (approval.expires_at > Math.floor(Date.now() / 1000) + LETTER_APPROVAL_SECONDS) {
        await fail("approval_refused");
        return;
      }
      if (status.stopped) {
        await report(request, ref, { state: "on_its_way", reason: "stopped", accepted_at: null });
        return;
      }
      entry.releaseStarted = true;
      put(ref, entry);
      try {
        const accepted_at = await release(letter.id, approval);
        await report(request, ref, { state: "sent", reason: null, accepted_at });
      } catch (error) {
        if (!(error instanceof CommandFailure) || !error.message.startsWith("post release")) throw error;
        if (error.code === 70 || error.code === 76 || error.code === 75 || error.code === 77) {
          await report(request, ref, { state: "on_its_way",
            reason: error.code === 70 ? "stopped" : error.code === 76 ? error.letterReason ?? "mailbox_unreachable" : "mailbox_busy", accepted_at: null });
          return;
        }
        if (error.code === 68 || error.code === 66) { await fail("draft_changed"); return; }
        if (error.code === 67 || error.code === 65) { await fail(error.letterReason ?? "approval_refused"); return; }
        throw error;
      }
    };

    let fetched = false;
    if (!status.stopped) await attempt("inbox", async () => {
      await post(["list", "--json", "--no-retry"]);
      fetched = true;
    });

    state.exec("CREATE TEMP TABLE live (id TEXT PRIMARY KEY); CREATE TEMP TABLE waiting (id TEXT PRIMARY KEY)");
    const seen = state.prepare("INSERT OR IGNORE INTO live VALUES (?)");
    const wait = state.prepare("INSERT OR IGNORE INTO waiting VALUES (?)");
    let opens = 0;
    let tries = 0;
    const open = async (ref: string) => {
      tries++;
      const deferred = "deferred/" + ref;
      let mail: OpenLetter | undefined;
      if (await attempt(keyOf(ref), async () => { mail = opened(await post(["read", "--json", "--no-retry", "--", ref]), ref); })) {
        remove.run(deferred);
        opens++;
      } else write.run(deferred, String(Date.now()));
      return mail;
    };
    const deliver = async (mail: OpenLetter) => {
      const ref = reference(mail);
      await attempt(keyOf(ref), async () => {
        for (const [index, text] of parts(mail.text).entries()) {
          await tell(`letter:${keyOf(ref)}:${index + 1}`, sender(mail.from), text);
        }
        write.run("in/" + ref, String(mail.time));
      });
    };
    const cutoff = Math.floor(Date.now() / 1000) - 30 * DAY / 1000;
    for await (const batch of history()) {
      let noticeAttempts = 0;
      for (const item of batch.notices) {
        if (get("notice/" + item.id)) continue;
        if (noticeAttempts++ >= 16) break;
        await attempt("post notice", async () => {
          const text = item.message === "REFUSED a letter: the held quota is full" ? healthNotice.full
            : item.message.startsWith("REFUSED a letter:") ? healthNotice.refused
              : "The letter home reported a delivery notice.";
          await tell(`letter:${keyOf(item.id)}:notice`, "Post bridge", text);
          write.run("notice/" + item.id, String(item.time));
        });
      }
      for (const letter of batch.letters) {
        if (letter.time <= cutoff) continue;
        const ref = reference(letter);
        if (letter.direction === "outgoing" && letter.text !== null) {
          seen.run("out/" + ref);
          const outgoingLetter: OpenLetter = letter;
          await attempt(keyOf(ref), () => outgoing(outgoingLetter));
        } else if (letter.direction === "incoming" && !get("in/" + ref)) {
          if (letter.text !== null && letter.state === "read") await deliver(letter);
          else if (letter.state === "new" && get("deferred/" + ref)) wait.run("deferred/" + ref);
          else if (letter.state === "new" && fetched && opens < 32 && tries < 64) {
            const mail = await open(ref);
            if (mail) await deliver(mail);
          }
        }
      }
    }
    if (fetched && opens < 32 && tries < 64) {
      const deferred = state.prepare("SELECT waiting.id FROM waiting JOIN bridge USING(id) ORDER BY CAST(value AS INTEGER), id LIMIT 64").all();
      for (const row of deferred) {
        if (opens >= 32 || tries >= 64) break;
        const mail = await open(String(row.id).slice("deferred/".length));
        if (mail) await deliver(mail);
      }
    }

    // Recover orphaned filings even if a restatement changed the public topic.
    const missing = state.prepare(`SELECT bridge.id FROM bridge LEFT JOIN live USING(id)
      WHERE bridge.id LIKE 'out/%' AND live.id IS NULL AND bridge.id > ? ORDER BY bridge.id LIMIT 128`);
    let after = "";
    for (;;) {
      const rows = missing.all(after);
      if (!rows.length) break;
      for (const row of rows) {
        after = String(row.id);
        const ref = after.slice("out/".length);
        await attempt(keyOf(ref), async () => {
          const entry = entryFor(ref)!;
          if (!entry.finished) {
            const id = entry.decision ?? (await recover(ref))?.id;
            if (id) await settle(await show(id));
          }
          remove.run("out/" + ref);
        });
      }
    }
    state.prepare(`DELETE FROM bridge WHERE (id LIKE 'in/%' OR id LIKE 'notice/%' OR id LIKE 'external/%')
      AND CAST(value AS INTEGER) <= ?`).run(cutoff);
    state.prepare("DELETE FROM bridge WHERE id LIKE 'deferred/%' AND CAST(value AS INTEGER) <= ?").run(cutoff * 1000);

    const renderWith = (words: string[]) => lettersPage(guard(config.home, { ...keys, words }), status);
    const pageWords = privateWords(config);
    let page = renderWith(pageWords);
    for await (const batch of history()) {
      for (const letter of batch.letters) {
        if (letter.direction === "outgoing" && letter.state === "held" && !external(letter)) conditions.add("held");
        const ref = reference(letter);
        page.add(letter, external(letter), delivery.get(ref), entryFor(ref)?.reject === "redaction");
      }
    }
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
    const latestWords = privateWords(config);
    if (!isDeepStrictEqual(pageWords, latestWords)) {
      // The list changed while reading history or telling the Manager. Rerender from history with the new list.
      page = renderWith(latestWords);
      for await (const batch of history()) {
        for (const letter of batch.letters) {
          const ref = reference(letter);
          page.add(letter, external(letter), delivery.get(ref), entryFor(ref)?.reject === "redaction");
        }
      }
      if (!isDeepStrictEqual(latestWords, privateWords(config))) throw new Failure("private word list changed during page rendering");
    }
    const html = page.html();
    const digest = hash(html);
    if (get("page") !== digest) {
      await run("board", ["page", "put", "letters", "-", "--title", "Letters"], html, keys.manager);
      write.run("page", digest);
    }
    check();
    if (incomplete) throw new Failure("pass incomplete");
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
