// Sign-in from the app (ADR-0039): the hub relays start, code and status to one node, holds sign-in cards as Asks, and
// keeps no link, recipient, sealed value or token in what it records.
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  ACCOUNT_RUNTIMES, SIGNIN_FRESH_MS, SIGNIN_TTL_MS, acceptsCode, checkTarget, settle, targetKey, type AccountRuntime, type SignIn, type SignInPhase, type SignInTarget,
  LIVE_PHASES,
} from "@morndo/domain";
import type {
  AccountRow, AccountsView, OpArgs, OpError, OpResult, SignInView,
} from "@morndo/protocol";
import {
  RequestSignInBody as RequestSignInSchema, SignInCodeBody as SignInCodeSchema,
} from "@morndo/protocol";
import type * as z from "zod/mini";

type SignInCodeBody = z.output<typeof SignInCodeSchema>;
type RequestSignInBody = z.output<typeof RequestSignInSchema>;
import type { Authenticated } from "./access-service.ts";
import { signinAsk, signinCardId, type SignInCard } from "./signin-asks.ts";

export type SignInFleet = {
  nodes(): Promise<string[]>;
  op<O extends "signin.accounts" | "signin.start" | "signin.code" | "signin.status" | "signin.cancel">(
    node: string, op: O, args: OpArgs[O], opts?: { key?: string; timeoutMs?: number },
  ): Promise<{ ok: true; result: OpResult[O] } | { ok: false; error: OpError }>;
};

const FINAL = new Set<SignInPhase>(["done", "failed", "expired", "cancelled"]);

const SETTLED_SHOW_MS = 10 * 60_000;
const SIGNIN_HUB_GRACE_MS = 30_000;
const MAX_SIGNIN_CARDS = 32;

function fresh(who: Authenticated, now: number): boolean {
  return who.session.verifiedAt >= now - SIGNIN_FRESH_MS;
}

function opProblem(error: OpError): string {
  if (error.code === "not_allowed" || error.code === "busy" || error.code === "bad_args") return error.message;
  return error.code;
}

// A sentence the owner can read. A code stays a code so the cockpit can give it its sentence.
function spoken(node: string, runtime: string, error: OpError): string {
  if (error.message === "codex_missing") return `Codex is not installed on ${node}.`;
  if (runtime === "codex" && error.code === "bad_args" && error.message === "arguments that don't fit signin.start") return "codex_version";
  return opProblem(error);
}

function refusesCreateMain(body: { create: boolean; account: string }): boolean {
  return body.create && body.account === "main";
}

// Codex is a device login, not a sign-in card, so checkTarget still refuses it. The node and account use the same
// rules as a card runtime; the runtime on the way to the node is Codex.
function deviceLoginTarget(body: { node: string; account: string }):
  { ok: true; target: { node: string; runtime: "codex"; account: string } } | { ok: false; problem: string } {
  const named = checkTarget({ node: body.node, runtime: "claude", account: body.account });
  if (!named.ok) return named;
  return { ok: true, target: { node: named.target.node, runtime: "codex", account: named.target.account } };
}

function startMayHaveRun(error: OpError): boolean {
  if (error.executed === "maybe") return true;
  return error.code === "timeout" || error.code === "uncertain" || error.code === "node_offline";
}

function hubExpiresAt(startedAt: number): number {
  return startedAt + SIGNIN_TTL_MS + SIGNIN_HUB_GRACE_MS;
}

function sweepWants(runtime: SignInTarget["runtime"], row: AccountRow): boolean {
  if (row.signedIn !== "missing" || row.retired) return false;
  return runtime === "cursor" ? row.name === "main" : row.name !== "main";
}
const UNSUPPORTED_ACCOUNT_READ = new Set<OpError["code"]>(["bad_args", "unknown_op", "not_allowed", "unavailable", "rejected"]);

export class SignInService {
  #fleet: SignInFleet;
  #now: () => number;
  #audit: (entry: unknown) => void;
  #newId: () => string;
  #signins = new Map<string, SignIn>();
  #cards = new Map<string, SignInCard>();
  #accountPolls = new Map<string, AccountsView>();
  #accountListeners = new Set<() => void>();
  #sweeping: Promise<void> | null = null;
  // Cards whose account works again: offered as settled for SETTLED_SHOW_MS, so the Decisions board moves them to
  // Decided (a hub-held Ask that merely vanishes stays open until its TTL, domain E14).
  #settled = new Map<string, { card: SignInCard; at: number }>();

  constructor(o: { fleet: SignInFleet; now: () => number; audit: (entry: unknown) => void; newId?: () => string }) {
    this.#fleet = o.fleet;
    this.#now = o.now;
    this.#audit = o.audit;
    this.#newId = o.newId ?? (() => `si-${randomBytes(9).toString("base64url")}`);
  }

  nodes(): Promise<string[]> {
    return this.#fleet.nodes();
  }

  latestAccounts(): readonly AccountsView[] {
    return [...this.#accountPolls.values()];
  }

  // An accepted API key is on the Accounts page when the sheet closes. The ten-minute sweep is what would notice it otherwise.
  readApiKeyAccounts(node: string): Promise<void> {
    return this.#readAccounts(node, "apiKey");
  }

  subscribeAccounts(listener: () => void): () => void {
    this.#accountListeners.add(listener);
    return () => { this.#accountListeners.delete(listener); };
  }

  cards(): { id: string; node: string; runtime: SignInTarget["runtime"]; account: string; create: boolean }[] {
    return [...this.#cards.values()]
      .map(c => ({ id: c.id, node: c.target.node, runtime: c.target.runtime, account: c.target.account, create: c.create }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  settled(): { ask: ReturnType<typeof signinAsk>; at: number }[] {
    const now = this.#now();
    for (const [id, s] of this.#settled) if (now - s.at > SETTLED_SHOW_MS) this.#settled.delete(id);
    return [...this.#settled.values()].sort((a, b) => a.card.id.localeCompare(b.card.id)).map(s => ({ ask: signinAsk(s.card), at: s.at }));
  }

  #settleCard(id: string): void {
    const card = this.#cards.get(id);
    if (!card) return;
    this.#cards.delete(id);
    this.#settled.set(id, { card, at: this.#now() });
  }

  asks() {
    return [...this.#cards.values()].sort((a, b) => a.id.localeCompare(b.id)).map(signinAsk);
  }

  request(body: RequestSignInBody, by: string): { ok: true; card: string } | { ok: false; problem: string } {
    if (refusesCreateMain(body)) return { ok: false, problem: "bad_account" };
    const checked = checkTarget(body);
    if (!checked.ok) return { ok: false, problem: checked.problem };
    const id = signinCardId(checked.target);
    if (!this.#cards.has(id)) {
      if (this.#cards.size >= MAX_SIGNIN_CARDS) return { ok: false, problem: "too_many_cards" };
      this.#cards.set(id, { id, target: checked.target, create: body.create, why: body.why, askedAt: this.#now() });
    }
    this.#auditSignIn("signin.request", {
      node: checked.target.node, runtime: checked.target.runtime, account: checked.target.account, id, phase: "card", by,
    });
    return { ok: true, card: id };
  }

  async accounts(node: string, runtime: SignInTarget["runtime"]): Promise<{ ok: true; view: AccountsView } | { ok: false; problem: string }> {
    const checked = checkTarget({ node, runtime, account: "main" });
    if (!checked.ok) return { ok: false, problem: checked.problem };
    const r = await this.#fleet.op(node, "signin.accounts", { runtime });
    if (!r.ok) return { ok: false, problem: opProblem(r.error) };
    return { ok: true, view: { node, runtime, accounts: r.result.accounts } };
  }

  async start(who: Authenticated, body: { node: string; runtime: string; account: string; create: boolean | "unreported" }): Promise<{ ok: true; view: SignInView } | { ok: false; problem: string }> {
    if (!fresh(who, this.#now())) return { ok: false, problem: "step_up" };
    if (body.create === true && body.account === "main") return { ok: false, problem: "bad_account" };
    const checked = body.runtime === "codex" ? deviceLoginTarget(body) : checkTarget(body);
    if (!checked.ok) return { ok: false, problem: checked.problem };
    const key = targetKey(checked.target);
    const live = this.#liveFor(key);
    if (live) return { ok: true, view: this.#viewOf(live) };
    const creating = await this.#createFlag(checked.target, body.create);
    if (!creating.ok) return creating;
    const id = this.#newId();
    const r = await this.#fleet.op(checked.target.node, "signin.start", { id, runtime: checked.target.runtime, account: checked.target.account, create: creating.create }, { key: id });
    if (!r.ok) {
      if (startMayHaveRun(r.error)) void this.#fleet.op(checked.target.node, "signin.cancel", { id });
      return { ok: false, problem: spoken(checked.target.node, checked.target.runtime, r.error) };
    }
    const now = this.#now();
    const signin: SignIn = {
      id,
      target: { node: checked.target.node, runtime: checked.target.runtime as SignInTarget["runtime"], account: checked.target.account },
      create: creating.create, phase: "waiting",
      link: r.result.link, userCode: r.result.userCode, needsCode: r.result.needsCode, recipient: r.result.recipient,
      startedAt: now, expiresAt: hubExpiresAt(now), identity: null, problem: null,
    };
    this.#signins.set(id, signin);
    this.#auditSignIn("signin.start", {
      node: signin.target.node, runtime: signin.target.runtime, account: signin.target.account, id: signin.id, phase: signin.phase,
      by: who.endpoint.id,
    });
    return { ok: true, view: this.#viewOf(signin) };
  }

  async code(who: Authenticated, id: string, body: SignInCodeBody): Promise<{ ok: true; view: SignInView } | { ok: false; problem: string }> {
    const s0 = this.#signins.get(id);
    if (!s0) return { ok: false, problem: "not_found" };
    if (!fresh(who, this.#now())) return { ok: false, problem: "step_up" };
    const s = settle(s0, this.#now());
    if (s !== s0) this.#signins.set(id, s);
    if (!acceptsCode(s, this.#now())) return { ok: false, problem: "not_waiting" };
    const r = await this.#fleet.op(s.target.node, "signin.code", { id, sealed: body.sealed });
    if (!r.ok) {
      if (r.error.code === "no_session") this.#failNodeLost(s, who.endpoint.id);
      return { ok: false, problem: r.error.code === "no_session" ? "node_lost" : opProblem(r.error) };
    }
    if (!r.result.accepted) return { ok: false, problem: "code_refused" };
    const next = { ...s, phase: "checking" as const };
    this.#signins.set(id, next);
    this.#auditSignIn("signin.code", {
      node: next.target.node, runtime: next.target.runtime, account: next.target.account, id: next.id, phase: next.phase,
      by: who.endpoint.id,
    });
    return { ok: true, view: this.#viewOf(next) };
  }

  async view(id: string): Promise<{ ok: true; view: SignInView } | { ok: false; problem: "not_found" }> {
    const s0 = this.#signins.get(id);
    if (!s0) return { ok: false, problem: "not_found" };
    const s = await this.#refresh(s0);
    return { ok: true, view: this.#viewOf(s) };
  }

  async cancel(who: Authenticated, id: string): Promise<{ ok: true; view: SignInView } | { ok: false; problem: string }> {
    const s0 = this.#signins.get(id);
    if (!s0) return { ok: false, problem: "not_found" };
    let s = settle(s0, this.#now());
    if (FINAL.has(s.phase)) return { ok: true, view: this.#viewOf(s) };
    const r = await this.#fleet.op(s.target.node, "signin.cancel", { id });
    if (!r.ok) {
      if (r.error.code === "no_session") {
        s = this.#failNodeLost(s, who.endpoint.id);
        return { ok: true, view: this.#viewOf(s) };
      }
      return { ok: false, problem: opProblem(r.error) };
    }
    s = { ...s, phase: "cancelled" };
    this.#signins.set(id, s);
    this.#auditSignIn("signin.cancel", {
      node: s.target.node, runtime: s.target.runtime, account: s.target.account, id: s.id, phase: s.phase, by: who.endpoint.id,
    });
    return { ok: true, view: this.#viewOf(s) };
  }

  sweep(): Promise<void> {
    this.#sweeping ??= this.#pollAccounts().finally(() => { this.#sweeping = null; });
    return this.#sweeping;
  }

  async #pollAccounts(): Promise<void> {
    const polls = new Map(this.#accountPolls);
    try {
      const nodes = new Set(await this.#fleet.nodes());
      for (const [key, view] of polls) if (!nodes.has(view.node)) polls.delete(key);
      for (const node of nodes) {
        for (const runtime of ACCOUNT_RUNTIMES) {
          const interactive = runtime === "claude" || runtime === "cursor";
          const key = `${node}/${runtime}`;
          const r = await this.#fleet.op(node, "signin.accounts", { runtime });
          if (!r.ok) {
            if (r.error.code === "node_offline") {
              for (const kind of ACCOUNT_RUNTIMES) polls.delete(`${node}/${kind}`);
              break;
            }
            if (!interactive && UNSUPPORTED_ACCOUNT_READ.has(r.error.code)) polls.delete(key);
            continue;
          }
          if (r.result.accounts.length > 0) polls.set(key, { node, runtime, accounts: r.result.accounts });
          else polls.delete(key);
          if (!interactive) continue;
          for (const row of r.result.accounts) {
            const target: SignInTarget = { node, runtime, account: row.name };
            const id = signinCardId(target);
            if (row.signedIn === "ok") {
              this.#settleCard(id);
              continue;
            }
            if (sweepWants(runtime, row) && !this.#cards.has(id)) {
              this.#settled.delete(id);
              this.#cards.set(id, { id, target, create: false, why: null, askedAt: this.#now() });
            }
          }
        }
      }
    } catch { /* fleet adapter turns throws into answers; nothing here should reject */ }
    if (!isDeepStrictEqual(this.#accountPolls, polls)) {
      this.#accountPolls = polls;
      for (const listener of this.#accountListeners) listener();
    }
  }

  #liveFor(key: string): SignIn | null {
    const now = this.#now();
    for (const s of this.#signins.values()) {
      if (targetKey(s.target) !== key) continue;
      const settled = settle(s, now);
      if (settled !== s) this.#signins.set(s.id, settled);
      if (LIVE_PHASES.has(settled.phase)) return settled;
    }
    return null;
  }

  async #refresh(s0: SignIn): Promise<SignIn> {
    let s = settle(s0, this.#now());
    if (s !== s0) this.#signins.set(s.id, s);
    if (!LIVE_PHASES.has(s.phase)) return s;
    const r = await this.#fleet.op(s.target.node, "signin.status", { id: s.id });
    if (!r.ok) return r.error.code === "no_session" ? this.#failNodeLost(s) : s;
    const prev = s.phase;
    s = { ...s, phase: r.result.phase, identity: r.result.identity, problem: r.result.problem };
    this.#signins.set(s.id, s);
    if (FINAL.has(s.phase) && !FINAL.has(prev)) {
      this.#auditSignIn("signin.end", {
        node: s.target.node, runtime: s.target.runtime, account: s.target.account, id: s.id, phase: s.phase, by: "hub",
      });
    }
    if (s.phase === "done") {
      await this.#readAccounts(s.target.node, s.target.runtime);
      this.#settleCard(signinCardId(s.target));
    }
    return s;
  }

  // A finished sign-in is on the accounts list at once. The ten-minute sweep is what would notice it otherwise.
  async #readAccounts(node: string, runtime: string): Promise<void> {
    if (!(ACCOUNT_RUNTIMES as readonly string[]).includes(runtime)) return;
    const kind = runtime as AccountRuntime;
    const r = await this.#fleet.op(node, "signin.accounts", { runtime: kind });
    if (!r.ok) return;
    const polls = new Map(this.#accountPolls);
    const key = `${node}/${kind}`;
    if (r.result.accounts.length > 0) polls.set(key, { node, runtime: kind, accounts: r.result.accounts });
    else polls.delete(key);
    if (isDeepStrictEqual(this.#accountPolls, polls)) return;
    this.#accountPolls = polls;
    for (const listener of this.#accountListeners) listener();
  }

  // "unreported" creates a home only when the node does not already list the name. Main is never created.
  async #createFlag(
    target: { node: string; runtime: string; account: string }, create: boolean | "unreported",
  ): Promise<{ ok: true; create: boolean } | { ok: false; problem: string }> {
    if (create !== "unreported") return { ok: true, create };
    if (target.account === "main") return { ok: true, create: false };
    if (!(ACCOUNT_RUNTIMES as readonly string[]).includes(target.runtime)) return { ok: false, problem: "bad_runtime" };
    const r = await this.#fleet.op(target.node, "signin.accounts", { runtime: target.runtime as AccountRuntime });
    if (!r.ok) return { ok: false, problem: opProblem(r.error) };
    return { ok: true, create: !r.result.accounts.some(row => row.name === target.account) };
  }

  #viewOf(s: SignIn): SignInView {
    return {
      id: s.id, node: s.target.node, runtime: s.target.runtime, account: s.target.account, create: s.create,
      phase: s.phase, link: s.link, userCode: s.userCode, needsCode: s.needsCode, recipient: s.recipient,
      startedAt: s.startedAt, expiresAt: s.expiresAt, identity: s.identity, problem: s.problem,
    };
  }

  #failNodeLost(s: SignIn, by = "hub"): SignIn {
    const next: SignIn = { ...s, phase: "failed", problem: "node_lost" };
    this.#signins.set(s.id, next);
    this.#auditSignIn("signin.end", {
      node: next.target.node, runtime: next.target.runtime, account: next.target.account, id: next.id, phase: next.phase, by,
    });
    return next;
  }

  #auditSignIn(kind: string, o: { node: string; runtime: string; account: string; id: string; phase: string; by: string }): void {
    this.#audit({ type: "SignIn", kind, ...o, at: this.#now() });
  }
}
