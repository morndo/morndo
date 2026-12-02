// Application service for the Access context: orchestrates the domain, the store and the passkey adapter.
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import {
  DEFAULT_POLICY, MAX_ACTIVE_ENDPOINTS, OWNER_ID, POLICY_CHANGE_FRESHNESS_MS, personMaySignIn, cancelLink, changePolicy, collectLink, counterRegressed, decideLink, endExpiredSessions, endSession, expireLink, isPolicy, endpointId, isActive,
  issueFromEndpoint, issuePairingToken, matchTokenCode, mayCommand, openLinkRequest, pairEndpoint, pairingTokenId, reverifySession, revokeEndpoint, sessionId, sessionState, startSession,
  tokenProblem, touchSession, withdrawToken, type Issuer,
  type AccessPolicy, type Endpoint, type LinkRequest, type PairingRefusal, type Person, type Session, type SessionRefusal, type TokenProblem,
} from "@morndo/domain";
import { GrantTables } from "../adapters/grant-tables.ts";
import type { LinkApp, Store } from "../adapters/store.ts";
import type { Passkeys } from "../adapters/passkeys.ts";
import type { RemovalJournal } from "../adapters/removal-journal.ts";
import type { RevocationJournal } from "@morndo/service-kit";
import { log } from "../adapters/log.ts";
import { APP_CODE_TTL_MS, APP_SHEET_TTL_MS, appCallback, appStepUpCallback, type AppSheetRegistration } from "./app-signin.ts";

const FLOW_TTL_MS = 5 * 60_000;
const TOUCH_WRITE_EVERY_MS = 60_000;                   // persist lastSeenAt at most once a minute per session

export const hashSecret = (secret: string) => createHash("sha256").update(secret).digest("hex");
const newSecret = () => randomBytes(32).toString("base64url");
const invitationCodeHash = (secret: string, code: string) => createHmac("sha256", secret).update(code).digest("hex");
const newCode = () => String(randomInt(0, 1_000_000)).padStart(6, "0");       // AC10, AC11: six digits on both screens
// The pairing secret a Link request's requester gets once an Endpoint approved it, derived from the requester's own
// secret: the hub keeps only hashes of both, so nothing it stores redeems the token (ADR-0008 phase E).
export const linkTokenSecret = (secret: string) => createHmac("sha256", secret).update("morndo-link-token").digest("base64url");

// What the approving screen sees of a request: not its code, which it must type (amendment 11).
export type LinkView = { createdAt: number; expiresAt: number; requester: { login: string | null }; state: LinkRequest["state"]; app?: { deviceName: string } };
/** What the Mac's collect answers (S8b): the state, and with `approved` the token once and the identity the approver vouched for. */
export type AppCollected =
  | { state: "waiting" | "denied" | "expired" | "cancelled" | "collected" }
  | { state: "approved"; token: { token: string; endpointId: string; policy: AccessPolicy }; identity: { fingerprint: string; proof: string } | null };
/** An approved link stays collectable this long past its own life, so an approval in its last seconds is not lost (as AC11's token's). */
const LINK_COLLECT_GRACE_MS = 60_000;
const APP_LINK_ACTIVATION_MS = 60_000;
export type Collected = { state: "waiting" | "denied" | "expired" | "cancelled" | "mistyped" } | { state: "approved"; token: string; fingerprint: string | null; proof: string | null };
// AC13: a device added from another (`by`, that one's name), told to every device until each has seen it.
export type Linked = { name: string; at: number; by: string | null };
const LINKED_SHOWN_MS = 7 * 24 * 3_600_000;           // a device that stays away longer hears of it on the Devices page

type CeremonyOptions = Awaited<ReturnType<Passkeys["authenticationOptions"]>>;
type Flow =
  | { kind: "pair"; challenge: string; secretHash: string; deviceName: string; typedCode: string | null; presentedCodeHash?: string; expires: number }
  | { kind: "login"; challenge: string; expires: number }
  | { kind: "stepup"; challenge: string; sessionId: string; expires: number }
  | { kind: "apppair"; challenge: string; sheet: string; expires: number }
  | { kind: "appstepup"; challenge: string; sessionId: string; state: string; options: CeremonyOptions; expires: number };

// What the Mac registered for its sheet (H53): kept in memory beside the flows, for five minutes. The page's looks at it
// each get their own WebAuthn challenge; the first code its passkey approves spends it.
type SheetRegistration = { challenge: string; state: string; deviceName: string; installId: string; expires: number };

// The one-time code for the Mac sheet. Only its hash is kept. It is spent on any exchange, matching or not.
// counterBefore is the phone's counter before this assertion, so the app session can record the new one.
type AppGrant = {
  challenge: string;
  credentialId: string;
  newCounter: number;
  counterBefore: number;
  expires: number;
  spent: boolean;
  deviceName: string;
  installId: string;
};

const sameText = (left: string, right: string) => {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};

// Services that only operate on a device can also consume session and endpoint facts.
export type Authenticated = { session: Session; endpoint: Endpoint; person?: string };
export type PersonSession = Authenticated & { person: string };

export type InvitationRequest = { name: string; email: string | null; role: string | null; topicId: string | null };

export class AccessService {
  #store: Store;
  #passkeys: Passkeys;
  #now: () => number;
  #journal: RevocationJournal | null;
  #removals: RemovalJournal | null;
  #flows = new Map<string, Flow>();
  #appSheets = new Map<string, SheetRegistration>();
  #appGrants = new Map<string, AppGrant>();
  #onRevoked: (endpointId: string) => void = () => {};
  #onLinked = new Set<(e: Linked) => void>();

  constructor(store: Store, pk: Passkeys, now: () => number = Date.now, journal?: RevocationJournal, removals?: RemovalJournal) {
    this.#store = store;
    this.#passkeys = pk;
    this.#now = now;
    this.#journal = journal ?? null;
    this.#removals = removals ?? null;
  }

  onRevoked(fn: (endpointId: string) => void) { this.#onRevoked = fn; }
  // AC13: a device was added from an Endpoint or a Link request; every active Endpoint is told.
  onLinked(fn: (e: Linked) => void) { this.#onLinked.add(fn); }
  #told(e: Linked) {
    for (const fn of this.#onLinked) {
      try { fn(e); } catch (err) { log.error("telling the devices a device was added failed", err); }   // the pairing stands
    }
  }
  #nameOf = (issuer: Issuer) => (issuer.kind === "endpoint" ? this.#store.endpoint(issuer.endpointId)?.name ?? null : null);

  // AC13 for a device that wasn't open then: the additions since its own pairing that it hasn't seen yet, oldest first.
  unseenLinks(endpointId: string): Linked[] {
    const self = this.#store.endpoint(endpointId);
    if (!self) return [];
    const seen = this.#store.setting<number>(`linked_seen:${endpointId}`) ?? 0;
    const since = Math.max(seen, self.pairedAt, this.#now() - LINKED_SHOWN_MS);
    return this.#store.auditOf("EndpointPaired", since).flatMap(e => {
      if (e.type !== "EndpointPaired" || e.issuedBy.kind !== "endpoint" || e.endpointId === endpointId || e.at <= since) return [];
      return [{ name: e.name, at: e.at, by: this.#nameOf(e.issuedBy) }];
    });
  }
  // Dismissed or reviewed on that device: up to `at`, it has seen them.
  seeLinks(endpointId: string, at: number) {
    const seen = this.#store.setting<number>(`linked_seen:${endpointId}`) ?? 0;
    if (at > seen) this.#store.saveSetting(`linked_seen:${endpointId}`, Math.min(at, this.#now()));
  }

  // The principal's access policy (AC5, AC7, AC8), kept in the hub so no browser can relax it on its own.
  policy(): AccessPolicy {
    const p = this.#store.setting<AccessPolicy>("access_policy");
    return isPolicy(p) ? p : DEFAULT_POLICY;
  }

  setPolicy(a: Authenticated, next: AccessPolicy): { policy: AccessPolicy } | { refused: "step_up" | "ended" | "invalid" } {
    if (!isPolicy(next)) return { refused: "invalid" };
    const session = this.#store.session(a.session.id);
    if (!session) return { refused: "ended" };
    const now = this.#now(), current = this.policy();
    const r = changePolicy({ current, next, session, now });
    if (!r.ok) return { refused: r.error };
    this.#store.transaction(() => {
      // AC5: sessions already past the current limits end first, so a looser policy can't revive them.
      const open = this.#store.endpoints().flatMap(e => this.#store.openSessionsOf(e.id));
      const expired = endExpiredSessions(open, now, current);
      for (const s of expired.sessions) this.#store.saveSession(s);
      this.#store.saveSetting("access_policy", r.value.policy);
      this.#store.record([...expired.events, ...r.value.events]);
    });
    return { policy: r.value.policy };
  }

  #putFlow(flow: Flow) {
    const now = this.#now();
    for (const [id, f] of this.#flows) if (f.expires <= now) this.#flows.delete(id);
    const id = randomUUID();
    this.#flows.set(id, flow);
    return id;
  }
  #takeFlow<K extends Flow["kind"]>(id: string, kind: K): Extract<Flow, { kind: K }> | null {
    const f = this.#flows.get(id);
    this.#flows.delete(id);                               // one attempt per challenge
    if (!f || f.kind !== kind || f.expires <= this.#now()) return null;
    return f as Extract<Flow, { kind: K }>;
  }

  // Every row that holds this passkey moves to the counter the authenticator just signed, or none of them do.
  #counterOk(credentialId: string, next: number): boolean {
    const holders = this.#store.endpointsHolding(credentialId);
    return holders.length > 0 && holders.every(holder => holder.credential.counter === next || !counterRegressed(holder.credential.counter, next));
  }
  #writeCounter(credentialId: string, next: number) {
    for (const holder of this.#store.endpointsHolding(credentialId)) {
      if (holder.credential.counter === next) continue;
      this.#store.saveEndpoint({ ...holder, credential: { ...holder.credential, counter: next } });
    }
  }

  #personState(personId: string | undefined) {
    return personId === undefined ? undefined : this.#store.person(personId)?.state;
  }

  /**
   * A person-bound invitation: a link and a six-digit code, once. It needs a fresh passkey of the owner: the caller's own session
   * when the cockpit asks (`by`), any owner device's when the console does. A person who is active is refused; one still invited
   * has their token renewed and the old one withdrawn. Naming a topic gives the person `view` of it, unless they hold a row of it.
   */
  invitePerson(input: InvitationRequest, by?: Session): { personId: string; secret: string; code: string; invitationId: string; expiresAt: number } | { refused: "passkey" | "active" } {
    return this.#store.transaction(() => {
      const now = this.#now();
      const policy = this.policy();
      const freshSince = Math.max(0, now - POLICY_CHANGE_FRESHNESS_MS);
      const fresh = by
        ? by.verifiedAt > freshSince && by.verifiedAt <= now && sessionState(by, now, policy) === "valid"
        : this.#store.recentOwnerSessions(freshSince, now).some(session => sessionState(session, now, policy) === "valid");
      if (!fresh) return { refused: "passkey" as const };
      const existing = this.#store.people().find(person => person.state !== "removed" && (input.email
        ? person.email === input.email
        : person.email === null && person.name.toLowerCase() === input.name.toLowerCase()));
      if (existing?.state === "active") return { refused: "active" as const };
      const person: Person = {
        id: existing?.id ?? `p-${randomBytes(6).toString("hex")}`, name: input.name,
        shortName: input.name.split(/\s+/, 1)[0] ?? input.name, email: input.email,
        role: input.role ?? existing?.role ?? null, state: "invited",
        invitedAt: existing?.invitedAt ?? now, joinedAt: null, removedAt: null, invitedBy: OWNER_ID,
      };
      const secret = newSecret();
      const code = newCode();
      const codeHash = invitationCodeHash(secret, code);
      const { token, events } = issuePairingToken({
        id: pairingTokenId(randomUUID()), secretHash: hashSecret(secret), issuedBy: { kind: "console" },
        now, invitation: { personId: person.id, codeHash },
      });
      this.#store.savePerson(person);
      this.#store.withdrawInvitations(person.id, now);
      this.#store.saveToken(token);
      const invitationId = randomUUID();
      this.#store.saveInvitation({ id: invitationId, personId: person.id, tokenId: token.id, codeHash, topicId: input.topicId, invitedAt: now });
      if (input.topicId !== null) new GrantTables(this.#store).viewIfNone(input.topicId, person.id, OWNER_ID, now);
      this.#store.record([...events, { type: "PersonInvited", personId: person.id, at: now }]);
      return { personId: person.id, secret, code, invitationId, expiresAt: token.expiresAt };
    }, "immediate");
  }

  removePerson(personId: string): boolean {
    const revoked: string[] = [];
    const done = this.#store.transaction(() => {
      const person = this.#store.person(personId);
      if (!person || person.state === "removed") return false;
      const now = this.#now();
      this.#removals?.append({ kind: "person", id: personId, at: now });   // journal first: a restored database forgets it
      const devices = this.#store.personEndpoints(personId).filter(isActive);
      for (const device of devices) this.#journal?.append({ kind: "endpoint", id: device.id, at: now });
      for (const device of devices) if (this.#revokeStored(device.id, now)) revoked.push(device.id);
      this.#store.withdrawInvitations(personId, now);
      this.#store.savePerson({ ...person, state: "removed", removedAt: now });
      this.#store.record([{ type: "PersonRemoved", personId, at: now }]);
      return true;
    }, "immediate");
    for (const id of revoked) this.#onRevoked(id);
    return done;
  }

  // The console is the trust root (ADR-0004): only the principal's own machine issues the first token.
  issueConsoleToken() {
    const secret = newSecret();
    const { token, events } = issuePairingToken({
      id: pairingTokenId(randomUUID()), secretHash: hashSecret(secret), issuedBy: { kind: "console" }, now: this.#now(),
    });
    this.#store.transaction(() => { this.#store.saveToken(token); this.#store.record(events); });
    return { secret, token };
  }

  // AC10: "Add a device" on this Endpoint: a pairing token it issues, with the code this screen shows and the new device
  // types (amendment 11). Only with a user verification from the last 5 minutes, and not while 6 devices are active.
  issueEndpointToken(a: Authenticated): { tokenId: string; secret: string; code: string; expiresAt: number } | { refused: "step_up" | "ended" | "too_many_endpoints" } {
    const session = this.#store.session(a.session.id);
    if (!session) return { refused: "ended" };
    const secret = newSecret();
    const r = issueFromEndpoint({
      id: pairingTokenId(randomUUID()), secretHash: hashSecret(secret), code: newCode(), issuer: session,
      activeEndpoints: this.#store.activeEndpointCount(), now: this.#now(), policy: this.policy(),
    });
    if (!r.ok) return { refused: r.error };
    this.#store.transaction(() => { this.#store.saveToken(r.value.token); this.#store.record(r.value.events); });
    return { tokenId: r.value.token.id, secret, code: r.value.token.code ?? "", expiresAt: r.value.token.expiresAt };
  }

  // "Add a device" asks whether its own token was used, and by which device (review M3: not any device paired since).
  addedWith(a: Authenticated, tokenId: string): { name: string | null } | null {
    const token = this.#store.token(tokenId);
    if (!token || token.issuedBy.kind !== "endpoint" || token.issuedBy.endpointId !== a.endpoint.id) return null;
    const redeemedBy = token.redeemedBy;
    return { name: redeemedBy ? this.#store.endpoint(redeemedBy)?.name ?? null : null };
  }

  // "Cancel" on the device that issued the token: it can't be redeemed any more (review L6).
  // Already ended (used, expired, or a wrong code typed): nothing to withdraw, and that is fine.
  withdrawEndpointToken(a: Authenticated, tokenId: string): "withdrawn" | "ended" | "not_yours" {
    return this.#store.transaction(() => {
      const token = this.#store.token(tokenId);
      if (!token) return "not_yours";
      const r = withdrawToken(token, endpointId(a.endpoint.id), this.#now());
      if (!r.ok) return r.error;
      this.#store.saveToken(r.value.token);
      this.#store.record(r.value.events);
      return "withdrawn";
    });
  }

  // The pairing screen's look at its token before the passkey: whether it is still good, and whether the device must
  // type the code the issuing device shows (amendment 11). Never the code itself.
  tokenInfo(secret: string): { needsCode: boolean; expiresAt: number; personName?: string } | { refused: TokenProblem | "unknown_token" } {
    const token = this.#store.tokenBySecretHash(hashSecret(secret));
    if (!token) return { refused: "unknown_token" };
    const problem = tokenProblem(token, this.#now());
    if (problem) return { refused: problem };
    if (token.personId === undefined) return { needsCode: token.code !== null, expiresAt: token.expiresAt };
    const person = this.#store.person(token.personId);
    if (!person || person.state !== "invited" || !token.codeHash) return { refused: "unknown_token" };
    return { needsCode: true, expiresAt: token.expiresAt, personName: person.name };
  }

  // AC11: a device asks to be added. Its secret goes back to it once and the hub keeps hashes.
  requestLink(login: string | null, app: LinkApp | null = null): { requestId: string; secret: string; code: string; expiresAt: number } | { refused: "too_many" } {
    const secret = newSecret(), now = this.#now();
    return this.#store.transaction(() => {
      this.#expireLinks(now);
      const r = openLinkRequest({
        id: randomUUID(), secretHash: hashSecret(secret), tokenSecretHash: hashSecret(linkTokenSecret(secret)), code: newCode(),
        open: this.#store.openLinks(), requester: { login }, now,
      });
      if (!r.ok) return { refused: r.error };
      this.#store.saveLink(r.value.request, null, app);
      this.#store.record(r.value.events);
      return { requestId: r.value.request.id, secret, code: r.value.request.code, expiresAt: r.value.request.expiresAt };
    });
  }

  // An open request past its life ends as expired, with its audit row (AC11).
  #expireLinks(now: number) {
    for (const r of this.#store.openLinks()) {
      const x = expireLink(r, now);
      if (x) { this.#store.saveLink(x.request); this.#store.record(x.events); }
    }
  }

  // What the approving screen shows (AC11): when it asked, and the network's identity header if present; never the code,
  // which it must type (amendment 11).
  linkDetails(id: string): LinkView | null {
    const now = this.#now();
    const found = this.#store.transaction(() => { this.#expireLinks(now); return this.#store.link(id); });
    if (!found) return null;
    const r = found.request;
    return { createdAt: r.createdAt, expiresAt: r.expiresAt, requester: r.requester, state: r.state, ...(found.app ? { app: { deviceName: found.app.device } } : {}) };
  }

  // Whether this request is a Mac's (S8b): a member may answer only those, since a web device's approval pairs as the owner.
  isAppLink(id: string): boolean {
    return this.#store.link(id)?.app != null;
  }

  // AC11: approve (with a fresh user verification) or deny, once. Approval issues the requester's pairing token, with
  // this Endpoint as the issuer and the request's code. `identity`: the hub identity this device pinned at its own
  // pairing, and an HMAC of it under a key from the new device's QR code that the hub never saw: the new device checks
  // the HMAC, then the hub against that identity (review M1). An approval without it is refused.
  // `typedCode`: what the approver typed of the new device's code; a wrong one ends the request (amendment 11).
  decideLink(a: Authenticated, id: string, approve: boolean, identity: { pinned: string; proof: string } | null, typedCode: string | null = null): { ok: true } | { refused: "unknown" | "expired" | "decided" | "step_up" | "ended" | "too_many_endpoints" | "no_identity" | "wrong_code" | "code_needed" } {
    const now = this.#now();
    if (approve && !identity) return { refused: "no_identity" };
    return this.#store.transaction(() => {
      this.#expireLinks(now);
      const found = this.#store.link(id);
      const session = this.#store.session(a.session.id);
      if (!found) return { refused: "unknown" as const };
      if (!session) return { refused: "ended" as const };
      // Check whether the person's devices have room for this Mac, allowing it to replace its own install.
      // A Mac link issues no pairing token a web device could redeem.
      const approverPerson = this.#store.endpoint(session.endpointId)?.personId ?? null;
      const replacing = found.app?.installId ? this.#store.appsByInstall(found.app.installId).filter(app => (app.personId ?? null) === approverPerson).length : 0;
      const r = decideLink({
        request: found.request, approver: session, approve, typedCode, tokenId: pairingTokenId(randomUUID()),
        activeEndpoints: found.app ? this.#store.activeEndpointCount(approverPerson) - replacing : this.#store.activeEndpointCount(),
        now, policy: this.policy(),
      });
      if (!r.ok) return { refused: r.error };
      this.#store.saveLink(r.value.request, r.value.outcome === "approved" ? identity : null);
      if (r.value.token && !found.app) this.#store.saveToken(r.value.token);
      this.#store.record(found.app ? r.value.events.filter(event => event.type !== "PairingTokenIssued") : r.value.events);
      return r.value.outcome === "mistyped" ? { refused: "wrong_code" as const } : { ok: true as const };
    });
  }

  // AC11: the requester asks with its own secret. Unknown, or the wrong secret: null, the same answer for both. Once
  // approved, its token's own life counts (review L1): used or expired, the request is over.
  collectLink(id: string, secret: string): Collected | null {
    const now = this.#now();
    const found = this.#store.transaction(() => { this.#expireLinks(now); return this.#store.link(id); });
    if (!found) return null;
    const r = collectLink({ request: found.request, secretHash: hashSecret(secret), now });
    if (!r.ok) return r.error === "wrong_secret" ? null : { state: r.error };
    const token = this.#store.tokenBySecretHash(found.request.tokenSecretHash);
    if (!token || tokenProblem(token, now)) return { state: "expired" };
    return { state: "approved", token: linkTokenSecret(secret), fingerprint: found.identity?.pinned ?? null, proof: found.identity?.proof ?? null };
  }

  // The Mac asks with its secret (S8b). Unknown, a web device's request, or the wrong secret: null, the same answer for all.
  // Collect issues a token once. Its hashed record reserves an endpoint id until the Mac accepts the identity
  // and first presents the bearer. Neither the device list nor the previous install changes here.
  collectAppLink(id: string, secret: string): AppCollected | null {
    const now = this.#now();
    return this.#store.transaction((): AppCollected | null => {
      this.#expireLinks(now);
      const found = this.#store.link(id);
      if (!found?.app) return null;
      const { request } = found;
      const r = collectLink({ request, secretHash: hashSecret(secret), now });
      if (!r.ok) {
        if (r.error === "wrong_secret") return null;
        return { state: r.error === "mistyped" ? "denied" : r.error };
      }
      // A pre-upgrade collection already made a session with this hash.
      if (this.#store.hasAppLinkCollection(id) || this.#store.session(request.tokenSecretHash)) return { state: "collected" };
      if (now > request.expiresAt + LINK_COLLECT_GRACE_MS || !this.#appLinkSource(request)) return { state: "expired" };
      const endpoint = endpointId(randomUUID());
      this.#store.saveAppLinkCollection(id, request.tokenSecretHash, endpoint, now + APP_LINK_ACTIVATION_MS);
      return {
        state: "approved", token: { token: linkTokenSecret(secret), endpointId: endpoint, policy: this.policy() },
        identity: found.identity ? { fingerprint: found.identity.pinned, proof: found.identity.proof } : null,
      };
    }, "immediate");
  }

  #appLinkSource(request: LinkRequest): Endpoint | null {
    const source = request.decidedBy ? this.#store.endpoint(request.decidedBy) : null;
    return source && isActive(source) && source.kind !== "app"
      && personMaySignIn(source.personId, this.#personState(source.personId)) ? source : null;
  }

  // Only bearer authentication can activate a Mac link. Recheck the approver and cap inside the same transaction
  // that installs the session and replaces any earlier endpoint, so two requests cannot claim the last seat.
  #activateAppLink(hash: string, now: number): PersonSession | null {
    if (!this.#store.pendingAppLink(hash, now)) return null;
    const revoked: string[] = [];
    const done = this.#store.transaction(() => {
      const pending = this.#store.pendingAppLink(hash, now);
      if (!pending) return null;
      this.#store.clearPendingAppLink(pending.id);
      const found = this.#store.link(pending.id);
      if (!found?.app || found.request.state !== "approved" || !found.request.tokenId) return null;
      const { app, request } = found;
      const source = this.#appLinkSource(request);
      const tokenId = found.request.tokenId;
      if (!source) return null;
      const previous = app.installId ? this.#store.appsByInstall(app.installId).filter(old => old.personId === source.personId) : [];
      if (this.#store.activeEndpointCount(source.personId) - previous.length >= MAX_ACTIVE_ENDPOINTS) return null;
      const endpoint = endpointId(pending.endpointId);
      const name = app.device;
      const drafted: Endpoint = {
        id: endpoint, name, kind: "app",
        ...(source.personId === undefined ? {} : { personId: source.personId }),
        credential: { ...source.credential },
        pairedAt: now, pairedWith: tokenId, lastSeenAt: now, revokedAt: null,
      };
      const started = startSession({
        endpoint: drafted, id: sessionId(hash),
        proof: { kind: "pairing", tokenId, issuedBy: { kind: "endpoint", endpointId: source.id } }, now,
        personState: this.#personState(source.personId),
      });
      if (!started.ok) return null;
      for (const old of previous) this.#journal?.append({ kind: "endpoint", id: old.id, at: now });
      for (const old of previous) if (this.#revokeStored(old.id, now)) revoked.push(old.id);
      this.#store.saveEndpoint(started.value.endpoint);
      if (app.installId) this.#store.setInstallId(endpoint, app.installId);
      this.#store.saveSession(started.value.session);
      this.#store.record(started.value.events);
      if (source.personId === undefined) {
        this.#store.record([{ type: "EndpointPaired", endpointId: endpoint, name, tokenId, issuedBy: { kind: "endpoint", endpointId: source.id }, at: now }]);
      } else {
        this.#store.record([{ type: "PersonPaired", personId: source.personId, endpointId: endpoint, name, tokenId, at: now }]);
      }
      return {
        linked: source.personId === undefined ? { name, at: now, by: source.name } : null,
        caller: { endpoint: started.value.endpoint, session: started.value.session, person: source.personId ?? OWNER_ID },
      };
    }, "immediate");
    if (!done) return null;
    for (const target of revoked) this.#onRevoked(target);
    if (done.linked) this.#told(done.linked);
    return done.caller;
  }

  // "Cancel" on the device that asked: its own secret ends the request and frees its place (review L6). Unknown, or
  // the wrong secret: null.
  cancelLink(id: string, secret: string, appOnly = false): { ok: true } | { refused: "ended" } | null {
    const now = this.#now();
    return this.#store.transaction(() => {
      const found = this.#store.link(id);
      if (!found || (appOnly && !found.app)) return null;
      const r = cancelLink({ request: found.request, secretHash: hashSecret(secret), now });
      if (!r.ok) {
        if (r.error === "wrong_secret") return null;
        if (appOnly && found.request.state === "cancelled") return { ok: true as const };
        if (!appOnly || found.request.state !== "approved" || this.#store.session(found.request.tokenSecretHash)) return { refused: r.error };
        this.#store.clearPendingAppLink(id);
        this.#store.saveLink({ ...found.request, state: "cancelled" });
        this.#store.record([{ type: "LinkCancelled", linkId: id, at: now }]);
        return { ok: true as const };
      }
      this.#store.saveLink(r.value.request);
      this.#store.record(r.value.events);
      return { ok: true as const };
    });
  }

  // `typedCode`: the code from the issuing device, for a token that has one (amendment 11). Missing: asked for. Wrong:
  // the token ends at once, with no second try.
  async pairOptions(secret: string, deviceName: string, typedCode: string | null = null): Promise<{ flowId: string; options: unknown } | { refused: PairingRefusal | "unknown_token" | "code_needed" }> {
    const secretHash = hashSecret(secret);
    const checked = this.#store.transaction(() => {
      const token = this.#store.tokenBySecretHash(secretHash);
      if (!token) return { refused: "unknown_token" as const };
      const now = this.#now();
      const problem = tokenProblem(token, now);
      if (problem) return { refused: problem };
      let presentedCodeHash: string | undefined;
      if (token.personId !== undefined) {
        if (this.#personState(token.personId) !== "invited" || !token.codeHash) return { refused: "unknown_token" as const };
        if (!typedCode) return { refused: "code_needed" as const };
        presentedCodeHash = invitationCodeHash(secret, typedCode);
        if (!sameText(token.codeHash, presentedCodeHash)) {
          this.#store.saveToken({ ...token, expiresAt: token.issuedAt });
          this.#store.record([{ type: "PairingTokenCodeMismatched", tokenId: token.id, at: now }]);
          return { refused: "wrong_code" as const };
        }
      } else {
        const check = matchTokenCode(token, typedCode, now);
        if (!check.matched) {
          if (check.reason === "wrong_code") {
            this.#store.saveToken(check.token);
            this.#store.record(check.events);
          }
          return { refused: check.reason };
        }
      }
      if (this.#store.activeEndpointCount(token.personId) >= MAX_ACTIVE_ENDPOINTS) return { refused: "too_many_endpoints" as const };
      return { token, presentedCodeHash };
    }, "immediate");
    if ("refused" in checked) return { refused: checked.refused };
    const { token, presentedCodeHash } = checked;
    const exclude = this.#store.personEndpoints(token.personId ?? null).filter(isActive).map(e => e.credential);
    const options = await this.#passkeys.registrationOptions({
      deviceName, exclude, ...(token.personId === undefined ? {} : { personId: token.personId }),
    });
    const flowId = this.#putFlow({
      kind: "pair", challenge: options.challenge, secretHash, deviceName, typedCode: token.personId === undefined ? typedCode : null,
      ...(presentedCodeHash === undefined ? {} : { presentedCodeHash }), expires: this.#now() + FLOW_TTL_MS,
    });
    return { flowId, options };
  }

  async pairVerify(flowId: string, response: RegistrationResponseJSON): Promise<{ cookieSecret: string; endpoint: Endpoint } | { refused: PairingRefusal | SessionRefusal | "bad_flow" | "not_verified" }> {
    const flow = this.#takeFlow(flowId, "pair");
    if (!flow) return { refused: "bad_flow" };
    let verified;
    try { verified = await this.#passkeys.verifyRegistration(response, flow.challenge); }
    catch (e) { log.warn(`passkey registration refused: ${(e as Error).message}`); verified = null; }
    if (!verified) return { refused: "not_verified" };
    const done = this.#store.transaction(() => {
      const now = this.#now();
      const token = this.#store.tokenBySecretHash(flow.secretHash);   // re-read inside the transaction: AC1 races
      if (!token) return { refused: "bad_flow" as const };
      const personState = this.#personState(token.personId);
      if (token.personId !== undefined && personState !== "invited") return { refused: "bad_flow" as const };
      const paired = pairEndpoint({
        token, activeEndpoints: this.#store.activeEndpointCount(token.personId), id: endpointId(randomUUID()), name: flow.deviceName,
        credential: verified.credential, userVerified: verified.userVerified, typedCode: flow.typedCode, now,
        ...(flow.presentedCodeHash === undefined ? {} : { presentedCodeHash: flow.presentedCodeHash }),
      });
      if (!paired.ok) return { refused: paired.error };
      const cookieSecret = newSecret();
      const started = startSession({
        endpoint: paired.value.endpoint, id: sessionId(hashSecret(cookieSecret)),
        proof: { kind: "pairing", tokenId: token.id, issuedBy: token.issuedBy }, now, personState,
      });
      if (!started.ok) return { refused: started.error };
      this.#store.saveToken(paired.value.token);
      this.#store.saveEndpoint(started.value.endpoint);
      this.#store.saveSession(started.value.session);
      if (token.personId === undefined) this.#store.record(paired.value.events);
      else {
        this.#store.record([{ type: "PersonPaired", personId: token.personId, endpointId: started.value.endpoint.id, name: started.value.endpoint.name, tokenId: token.id, at: now }]);
      }
      this.#store.record(started.value.events);
      return { cookieSecret, endpoint: started.value.endpoint, linked: token.issuedBy.kind === "endpoint", by: this.#nameOf(token.issuedBy), at: now };
    }, "immediate");
    if ("linked" in done && done.linked) this.#told({ name: done.endpoint.name, at: done.at, by: done.by });   // AC13
    return "refused" in done ? done : { cookieSecret: done.cookieSecret, endpoint: done.endpoint };
  }

  async loginOptions() {
    const options = await this.#passkeys.authenticationOptions();
    return { flowId: this.#putFlow({ kind: "login", challenge: options.challenge, expires: this.#now() + FLOW_TTL_MS }), options };
  }

  async loginVerify(flowId: string, response: AuthenticationResponseJSON): Promise<{ cookieSecret: string; endpoint: Endpoint } | { refused: SessionRefusal | "bad_flow" | "unknown_device" | "not_verified" }> {
    const flow = this.#takeFlow(flowId, "login");
    if (!flow) return { refused: "bad_flow" };
    const endpoint = this.#store.endpointByCredential(response.id);
    if (!endpoint || !personMaySignIn(endpoint.personId, this.#personState(endpoint.personId))) return { refused: "unknown_device" };
    let verified;
    try { verified = await this.#passkeys.verifyAuthentication(response, flow.challenge, endpoint.credential); }
    catch (e) { log.warn(`passkey sign-in refused: ${(e as Error).message}`); verified = null; }
    if (!verified) return { refused: "not_verified" };
    const cookieSecret = newSecret();
    return this.#store.transaction(() => {
      const current = this.#store.endpoint(endpoint.id) ?? endpoint;      // it may have been revoked meanwhile
      const started = startSession({ endpoint: current, id: sessionId(hashSecret(cookieSecret)), proof: { kind: "assertion", userVerified: verified.userVerified, newCounter: verified.newCounter },
        personState: this.#personState(current.personId), now: this.#now(),
      });
      if (!started.ok) return { refused: started.error };
      this.#store.saveEndpoint(started.value.endpoint);
      this.#store.saveSession(started.value.session);
      this.#store.record(started.value.events);
      return { cookieSecret, endpoint: started.value.endpoint };
    }, "immediate");
  }

  // AC7 step-up: the signed-in device proves presence again (Face ID / Touch ID) before it may send commands.
  async stepUpOptions(a: Authenticated) {
    const options = await this.#passkeys.authenticationOptions([a.endpoint.credential]);
    return { flowId: this.#putFlow({ kind: "stepup", challenge: options.challenge, sessionId: a.session.id, expires: this.#now() + FLOW_TTL_MS }), options };
  }

  async stepUpVerify(a: Authenticated, flowId: string, response: AuthenticationResponseJSON): Promise<{ ok: true } | { refused: string }> {
    const flow = this.#takeFlow(flowId, "stepup");
    if (!flow || flow.sessionId !== a.session.id) return { refused: "bad_flow" };
    if (response.id !== a.endpoint.credential.id) return { refused: "wrong_device" };
    let verified;
    try { verified = await this.#passkeys.verifyAuthentication(response, flow.challenge, a.endpoint.credential); }
    catch (e) { log.warn(`passkey step-up refused: ${(e as Error).message}`); verified = null; }
    if (!verified) return { refused: "not_verified" };
    return this.#store.transaction(() => {
      const session = this.#store.session(a.session.id);
      const endpoint = this.#store.endpoint(a.endpoint.id);
      if (!session || !endpoint) return { refused: "ended" };
      const r = reverifySession({ session, endpoint, userVerified: verified.userVerified, newCounter: verified.newCounter, now: this.#now(), policy: this.policy() });
      if (!r.ok) return { refused: r.error };
      this.#store.saveSession(r.value.session);
      this.#store.saveEndpoint(r.value.endpoint);
      this.#store.record(r.value.events);
      return { ok: true as const };
    });
  }

  // Every request: the cookie's secret → a valid Session of an active Endpoint, or nothing. Only use by the principal
  // counts toward the idle limit (AC5); the hub's own periodic checks pass `use = false` and never touch the Session.
  authenticate(secret: string | undefined, use = true, activateAppLink = false): PersonSession | null {
    if (!secret) return null;
    const hash = hashSecret(secret);
    const session = this.#store.session(hash);
    const now = this.#now();
    if (!session) return activateAppLink ? this.#activateAppLink(hash, now) : null;
    const policy = this.policy();
    if (sessionState(session, now, policy) !== "valid") return null;
    const endpoint = this.#store.endpoint(session.endpointId);
    if (!endpoint || !isActive(endpoint) || !personMaySignIn(endpoint.personId, this.#personState(endpoint.personId))) return null;
    const person = endpoint.personId ?? OWNER_ID;
    if (use && now - session.lastSeenAt >= TOUCH_WRITE_EVERY_MS) {
      const touched = touchSession(session, now, policy);
      if (!this.#store.touchDevice(touched, now)) return null;
      return { session: touched, endpoint, person };
    }
    return { session, endpoint, person };
  }

  // Signing out also ends this device's push subscription: a signed-out browser shows no counts any more (review L3).
  signOut(session: Session) {
    const r = endSession(session, "signed_out", this.#now());
    this.#store.transaction(() => {
      this.#store.saveSession(r.session);
      this.#store.record(r.events);
      if (this.#store.deletePushSubscription(session.endpointId)) this.#store.record([{ type: "PushUnsubscribed", endpointId: session.endpointId, reason: "signed_out", at: this.#now() }]);
    });
  }

  // The Mac signs itself out with its own token: its app endpoint is revoked as the devices list revokes it (the journal
  // first, its sockets closed 4401), so it leaves the active devices at once. A session that ended already (signed out,
  // revoked, expired, or replaced by a later sign-in) answers the same, so the app can always forget its token. Only an
  // app's own session: a phone's secret offered as a bearer never revokes the phone and the Macs its passkey approved.
  signOutApp(secret: string): "ok" | "unknown" | "not_app" {
    const session = secret ? this.#store.session(sessionId(hashSecret(secret))) : null;
    const endpoint = session ? this.#store.endpoint(session.endpointId) : null;
    if (!session || !endpoint) return "unknown";
    if (endpoint.kind !== "app") return "not_app";
    if (isActive(endpoint)) this.revoke(endpoint.id);
    return "ok";
  }

  // The owner's own devices first, then every member's: the owner sees the whole list and each member's device names its
  // person (the views add it). A member sees only their own.
  devices(person: string = OWNER_ID) {
    if (person !== OWNER_ID) return this.#store.personEndpoints(person);
    const all = this.#store.endpoints();
    return [...all.filter(e => e.personId === undefined), ...all.filter(e => e.personId !== undefined)];
  }

  // From a device: another one only with a passkey check as fresh as a command needs (whole-branch review L8). Any
  // device can add one now, and a phished one, which has had no check of its own (AC12), mustn't cut the owner's devices
  // off. Its own, always: that is signing this device out for good. The console's `revoke` stays the recovery.
  revokeFrom(a: Authenticated, id: string): boolean | { refused: "step_up" | "forbidden" } {
    const personId = a.endpoint.personId;
    if (personId !== undefined && this.#store.endpoint(id)?.personId !== personId) return { refused: "forbidden" };
    if (id !== a.endpoint.id && !mayCommand(a.session, this.#now(), this.policy())) return { refused: "step_up" };
    return this.revoke(id);
  }

  revoke(id: string): boolean {
    // RL10 (updates design §11.5): the journal line goes down, fsynced, before the transaction. A crash between the
    // two leaves a revocation the next start applies; the other order could leave one only morndo.db knows, which a
    // database restored from an older copy would forget.
    // A phone's passkey approved every Mac signed in with it. Those Macs end in the same journaled step.
    const revoked: string[] = [];
    const done = this.#store.transaction(() => {
      const root = this.#store.endpoint(id);
      if (!root || !isActive(root)) return false;
      const apps = root.kind === "app" ? [] : this.#store.appsApprovedBy(root.credential.id)
        .filter(app => app.id !== id && app.personId === root.personId);
      const devices = [root, ...apps];
      const now = this.#now();
      for (const device of devices) this.#journal?.append({ kind: "endpoint", id: device.id, at: now });
      for (const device of devices) if (this.#revokeStored(device.id, now)) revoked.push(device.id);
      return revoked.includes(id);
    }, "immediate");
    if (done) for (const target of revoked) this.#onRevoked(target);   // AC4: live connections of each device close at once
    return done;
  }

  #revokeStored(id: string, now: number): boolean {
    const endpoint = this.#store.endpoint(id);
    if (!endpoint) return false;
    const r = revokeEndpoint(endpoint, this.#store.openSessionsOf(id), now, this.#store.openTokensIssuedBy(id, now));
    this.#store.saveEndpoint(r.endpoint);
    for (const s of r.sessions) this.#store.saveSession(s);
    for (const t of r.tokens) this.#store.saveToken(t);
    this.#store.record(r.events);
    // N4: its push subscription goes with it, so a revoked device hears nothing more.
    if (this.#store.deletePushSubscription(id)) this.#store.record([{ type: "PushUnsubscribed", endpointId: id, reason: "revoked", at: now }]);
    return r.events.length > 0;
  }

  // A seat for the Mac a sheet signs in: the same refusal phone pairing gives, before any passkey prompt. A Mac that
  // already has this install id is replaced by the exchange, so it does not take another seat. The discoverable passkey
  // identifies its person only at verify: refuse when nobody who could approve the sign-in has a seat, then check the
  // approver at exchange.
  #appSeat(installId: string): boolean {
    const replacing = installId.length > 0 ? this.#store.appsByInstall(installId) : [];
    const hasSeat = (personId?: string) =>
      replacing.some(app => app.personId === personId) || this.#store.activeEndpointCount(personId) < MAX_ACTIVE_ENDPOINTS;
    return hasSeat() || this.#store.people().some(person =>
      person.state !== "removed" && this.#store.personEndpoints(person.id).some(device => device.kind !== "app" && isActive(device)) && hasSeat(person.id));
  }

  #liveSheet(id: string): SheetRegistration | null {
    const sheet = this.#appSheets.get(id);
    if (!sheet || sheet.expires <= this.#now()) return null;
    return sheet;
  }

  // The Mac registers its sheet (H53), without a token, on its own connection: the challenge, the state, its name and its
  // install id stay here, and the page's address carries only the flow. The device cap answers before any sheet opens.
  registerAppSheet(registration: AppSheetRegistration): { flow: string; expiresAt: number } | { refused: "too_many_endpoints" } {
    const installId = registration.installId ?? "";
    if (!this.#appSeat(installId)) return { refused: "too_many_endpoints" };
    const now = this.#now();
    for (const [id, sheet] of this.#appSheets) if (sheet.expires <= now) this.#appSheets.delete(id);
    const flow = randomUUID();
    const expires = now + APP_SHEET_TTL_MS;
    this.#appSheets.set(flow, {
      challenge: registration.challenge, state: registration.state, deviceName: registration.device, installId, expires,
    });
    return { flow, expiresAt: expires };
  }

  // The sheet's ceremony. One fresh challenge for each look at the page (a reloaded page may prompt again), bound to the
  // registration the flow names, and spent by the verify that follows. The answer names the Mac and the state, for the
  // page's heading and its Cancel: the page reads neither from its own address.
  async appPairOptions(flow: string): Promise<{ flowId: string; options: CeremonyOptions & { userVerification: "required" }; deviceName: string; state: string } | { refused: "bad_flow" | "too_many_endpoints" }> {
    const sheet = this.#liveSheet(flow);
    if (!sheet) return { refused: "bad_flow" };
    if (!this.#appSeat(sheet.installId)) return { refused: "too_many_endpoints" };
    const options = await this.#passkeys.authenticationOptions();
    const flowId = this.#putFlow({ kind: "apppair", challenge: options.challenge, sheet: flow, expires: this.#now() + FLOW_TTL_MS });
    return { flowId, options: { ...options, userVerification: "required" }, deviceName: sheet.deviceName, state: sheet.state };
  }

  // A user-verified assertion over that challenge approves one code, bound to the registration's PKCE challenge, name
  // and install id, and to that passkey. The ceremony's flow is spent either way; the registration only by the code.
  // The raw code is returned once, inside the callback the page opens.
  async issueAppCode(p: { flowId: string; response: AuthenticationResponseJSON }): Promise<{ callback: string } | { refused: string }> {
    const flow = this.#takeFlow(p.flowId, "apppair");
    if (!flow || !this.#liveSheet(flow.sheet)) return { refused: "bad_flow" };
    const id = p.response?.id;
    if (typeof id !== "string" || id.length === 0) return { refused: "unknown_device" };
    const endpoint = this.#store.endpointByCredential(id);
    if (!endpoint || !isActive(endpoint) || endpoint.kind === "app"
      || !personMaySignIn(endpoint.personId, this.#personState(endpoint.personId))) return { refused: "unknown_device" };
    let checked: { userVerified: boolean; newCounter: number } | null = null;
    try {
      checked = await this.#passkeys.verifyAuthentication(p.response, flow.challenge, endpoint.credential);
    } catch {
      return { refused: "not_verified" };
    }
    if (!checked) return { refused: "not_verified" };
    if (!checked.userVerified) return { refused: "no_user_verification" };
    const next = checked.newCounter;
    const refused = this.#store.transaction(() => {
      const current = this.#store.endpoint(endpoint.id);
      if (!current || !isActive(current) || !personMaySignIn(current.personId, this.#personState(current.personId))) return "unknown_device";
      if (!this.#counterOk(endpoint.credential.id, next)) return "counter_regressed";
      this.#writeCounter(endpoint.credential.id, next);
      return null;
    }, "immediate");
    if (refused) return { refused };
    // Another look at the same page may have had its code approved during the passkey check: the first one spends it.
    const sheet = this.#liveSheet(flow.sheet);
    if (!sheet) return { refused: "bad_flow" };
    this.#appSheets.delete(flow.sheet);
    const code = newSecret();
    const now = this.#now();
    for (const [key, grant] of this.#appGrants) {
      if (grant.spent || grant.expires < now) this.#appGrants.delete(key);
    }
    this.#appGrants.set(hashSecret(code), {
      challenge: sheet.challenge, credentialId: endpoint.credential.id, newCounter: next,
      counterBefore: endpoint.credential.counter, expires: now + APP_CODE_TTL_MS, spent: false,
      deviceName: sheet.deviceName, installId: sheet.installId,
    });
    return { callback: appCallback(code, sheet.state) };
  }

  // The code becomes a device token. A miss, a reuse, an expiry, or a verifier that does not match spends it.
  // The cap is checked again: a device added after the prompt still stops the exchange. The name and the install id
  // are the ones the person approved on the sheet. deviceName on the exchange is accepted and does not override that
  // name. A non-empty install id that differs from the sheet spends the code and signs nothing in. The same install
  // id replaces that Mac in this step: the journal is written while its session is still open, then the revoke and
  // the new device commit together.
  exchangeAppCode(p: { code: string; codeVerifier: string; deviceName: string; installId?: string }):
    | { ok: true; token: string; endpointId: string; policy: AccessPolicy }
    | { ok: false; reason?: "too_many_endpoints"; member?: boolean } {
    const grant = this.#appGrants.get(hashSecret(p.code));
    if (!grant || grant.spent) return { ok: false };
    const now = this.#now();
    const verifier = createHash("sha256").update(p.codeVerifier).digest("base64url");
    const matches = now <= grant.expires && sameText(verifier, grant.challenge);
    grant.spent = true;
    if (!matches) return { ok: false };
    const offered = (p.installId ?? "").trim();
    if (offered.length > 0 && offered !== grant.installId) return { ok: false };
    const revoked: string[] = [];
    const done = this.#store.transaction(() => {
      const source = this.#store.endpointByCredential(grant.credentialId);
      if (!source || !isActive(source) || source.kind === "app") return { ok: false as const };
      const installId = grant.installId;
      const previous = installId.length > 0 ? this.#store.appsByInstall(installId).filter(app => app.personId === source.personId) : [];
      if (this.#store.activeEndpointCount(source.personId) - previous.length >= MAX_ACTIVE_ENDPOINTS) {
        return { ok: false as const, reason: "too_many_endpoints" as const, member: source.personId !== undefined };
      }
      const token = newSecret();
      const id = endpointId(randomUUID());
      const name = grant.deviceName.trim().slice(0, 40) || "Device";
      const drafted: Endpoint = {
        id, name, kind: "app",
        ...(source.personId === undefined ? {} : { personId: source.personId }),
        credential: { ...source.credential, counter: grant.counterBefore },
        pairedAt: now, pairedWith: pairingTokenId(randomUUID()), lastSeenAt: now, revokedAt: null,
      };
      const started = startSession({
        endpoint: drafted, id: sessionId(hashSecret(token)),
        proof: { kind: "assertion", userVerified: true, newCounter: grant.newCounter }, now,
        personState: this.#personState(source.personId),
      });
      if (!started.ok) return { ok: false as const };
      for (const old of previous) this.#journal?.append({ kind: "endpoint", id: old.id, at: now });
      for (const old of previous) if (this.#revokeStored(old.id, now)) revoked.push(old.id);
      // A later assertion may already have advanced the counter on the phone.
      this.#store.saveEndpoint({
        ...started.value.endpoint,
        credential: { ...drafted.credential, counter: Math.max(source.credential.counter, grant.newCounter) },
      });
      if (installId.length > 0) this.#store.setInstallId(id, installId);
      this.#store.saveSession(started.value.session);
      this.#store.record(started.value.events);
      if (source.personId === undefined) {
        this.#store.record([{ type: "EndpointPaired", endpointId: id, name, tokenId: drafted.pairedWith, issuedBy: { kind: "endpoint", endpointId: source.id }, at: now }]);
      } else {
        this.#store.record([{ type: "PersonPaired", personId: source.personId, endpointId: id, name, tokenId: drafted.pairedWith, at: now }]);
      }
      return { ok: true as const, token, endpointId: id, linked: source.personId === undefined ? { name, at: now, by: source.name } : null };
    }, "immediate");
    if (!done.ok) return done;
    for (const target of revoked) this.#onRevoked(target);
    if (done.linked) this.#told(done.linked);
    return { ok: true, token: done.token, endpointId: done.endpointId, policy: this.policy() };
  }

  // The signed-in app asks for a step-up. The challenge belongs to that session, and only its verify spends it.
  async startAppStepUp(a: Authenticated, state: string): Promise<{ flowId: string } | { refused: "bad_request" }> {
    if (state.length === 0 || state.length > 200) return { refused: "bad_request" };
    const options = await this.#passkeys.authenticationOptions([a.endpoint.credential]);
    const flowId = this.#putFlow({
      kind: "appstepup", challenge: options.challenge, sessionId: a.session.id, state, options,
      expires: this.#now() + FLOW_TTL_MS,
    });
    return { flowId };
  }

  appStepUpOptions(flowId: string): { flowId: string; options: CeremonyOptions & { userVerification: "required" } } | { refused: "bad_flow" } {
    const flow = this.#flows.get(flowId);
    if (!flow || flow.kind !== "appstepup" || flow.expires <= this.#now()) return { refused: "bad_flow" };
    return { flowId, options: { ...flow.options, userVerification: "required" } };
  }

  // Spends the flow either way. A user-verified assertion over its challenge steps up exactly that session.
  // The passkey check waits outside the transaction. The session and the endpoint are read again inside it, as the
  // web's step-up does, so a revoke that landed during the check is not written back.
  async verifyAppStepUp(flowId: string, response: AuthenticationResponseJSON): Promise<{ callback: string } | { refused: string }> {
    const flow = this.#takeFlow(flowId, "appstepup");
    if (!flow) return { refused: "bad_flow" };
    const earlier = this.#store.session(flow.sessionId);
    const earlierEndpoint = earlier ? this.#store.endpoint(earlier.endpointId) : null;
    if (!earlier || !earlierEndpoint || earlier.endedAt !== null || !isActive(earlierEndpoint)) return { refused: "ended" };
    if (!response || response.id !== earlierEndpoint.credential.id) return { refused: "wrong_device" };
    let checked: { userVerified: boolean; newCounter: number } | null = null;
    try {
      checked = await this.#passkeys.verifyAuthentication(response, flow.challenge, earlierEndpoint.credential);
    } catch {
      return { refused: "not_verified" };
    }
    if (!checked) return { refused: "not_verified" };
    if (!checked.userVerified) return { refused: "no_user_verification" };
    const userVerified = checked.userVerified;
    const next = checked.newCounter;
    let refusal: string | null = null;
    this.#store.transaction(() => {
      const session = this.#store.session(flow.sessionId);
      const endpoint = session ? this.#store.endpoint(session.endpointId) : null;
      if (!session || !endpoint) { refusal = "ended"; return; }
      const reverified = reverifySession({
        session, endpoint, userVerified, newCounter: next, now: this.#now(), policy: this.policy(),
      });
      if (!reverified.ok) { refusal = reverified.error; return; }
      this.#writeCounter(endpoint.credential.id, next);
      this.#store.saveSession(reverified.value.session);
      this.#store.saveEndpoint(reverified.value.endpoint);
      this.#store.record(reverified.value.events);
    });
    if (refusal !== null) return { refused: refusal };
    return { callback: appStepUpCallback(flow.state) };
  }
}
