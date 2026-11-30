// One command each way between the manager's tmux window and its session (M7 rehearsed, not performed).
// The person closes the window. This never kills a process it did not start, and it never deletes a folder,
// a session file, or a delivery row. Each step checks its precondition and can run again: a note kept on this
// machine is how a second run continues after the window is already gone. A trip id is new for each fresh note
// and reused when that note is continued, so the next trip acts and a repeat within one trip answers once.

import { randomUUID } from "node:crypto";

export type Claimant =
  | { kind: "window"; workerId: string; cwd: string; sessionId: string | null; account?: string; permissionMode?: string }
  | { kind: "session"; workerId: string; sessionId: string; cwd: string; account?: string; permissionMode?: string };

export type SwitchNote = { name: string; cwd: string; sessionId: string; next: "create" | "start"; trip?: string; account?: string; permissionMode?: string };

// How long the way back waits for a running turn, then how long it waits after interrupting it, before the release.
export const TURN_WAIT_MS = 60_000;
export const TURN_SETTLE_MS = 15_000;

export function managerStepKey(step: "session" | "release" | "window", sessionId: string, trip: string): string {
  return trip === "" ? `node:manager-${step}-${sessionId}` : `node:manager-${step}-${sessionId}-${trip}`;
}

export type SwitchWorld = {
  claimants(name: string): Promise<Claimant[] | "conflict">;
  windowListed(name: string): Promise<boolean>;
  folderExists(path: string): Promise<boolean>;
  hold(name: string): Promise<void | { ok: false; message: string }>;
  releaseQueue(name: string): Promise<void | { ok: false; message: string }>;
  createSession(a: { title: string; cwd: string; resume: string; trip?: string; account?: string; permissionMode?: string }): Promise<{ ok: true; sessionId: string } | { ok: false; message: string }>;
  releaseSession(a: { sessionId: string; trip?: string }): Promise<{ ok: true } | { ok: false; message: string }>;
  startWindow(a: { name: string; cwd: string; resume: string; trip?: string; account?: string; permissionMode?: string }): Promise<{ ok: true } | { ok: false; message: string; code?: string }>;
  // The session's state, and an interrupt, so the way back can wait out a turn before it releases. Absent in a
  // test that does not model a turn.
  sessionState?(sessionId: string): Promise<string>;
  interrupt?(sessionId: string): Promise<void>;
  // Whether the session daemon can take a create, asked before the window is closed.
  canCreate?(): Promise<{ ok: true } | { ok: false; message: string }>;
  note(next: SwitchNote | null): Promise<void>;
  noted(name: string): Promise<SwitchNote | null>;
  sleep(ms: number): Promise<void>;
  now(): number;
  say(line: string): void;
};

export type SwitchRequest = { direction: "session" | "window"; name: string; dryRun: boolean; waitMs: number };
export type SwitchResult = { ok: true; lines: string[] } | { ok: false; reason: string };

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const knownId = (id: string | null | undefined): id is string => typeof id === "string" && SESSION_ID.test(id);

type Place = { cwd: string; sessionId: string };
type Step = { trip: string; account?: string; permissionMode?: string };

export async function switchManager(req: SwitchRequest, world: SwitchWorld): Promise<SwitchResult> {
  const lines: string[] = [];
  const say = (line: string) => { lines.push(line); world.say(line); };
  const fail = (reason: string): SwitchResult => ({ ok: false, reason });
  const claims = await world.claimants(req.name);
  if (claims === "conflict" || (Array.isArray(claims) && claims.length > 1)) {
    return fail(`The name ${req.name} has more than one claimant.`);
  }
  const one = Array.isArray(claims) && claims.length === 1 ? claims[0] : null;
  if (req.direction === "session" && one?.kind === "session") return finish(req, world, say, lines, "The manager is already a session.");
  if (req.direction === "window" && one?.kind === "window") return finish(req, world, say, lines, "The manager is already a window.");

  const saved = one === null ? await world.noted(req.name) : null;
  let place: Place | null = null;
  if (req.direction === "session" && one?.kind === "window") place = { cwd: one.cwd, sessionId: one.sessionId ?? "" };
  else if (req.direction === "window" && one?.kind === "session") place = { cwd: one.cwd, sessionId: one.sessionId };
  else if (saved?.name === req.name && (req.direction === "window" || saved.next === "create")) place = { cwd: saved.cwd, sessionId: saved.sessionId };
  if (!place) return fail(`The name ${req.name} has no claimant.`);
  if (!knownId(place.sessionId)) return fail("The session id is unknown.");
  if (!await world.folderExists(place.cwd)) return fail("The folder does not exist.");
  if (req.dryRun) {
    plan(req, place, say);
    return { ok: true, lines };
  }

  const held = await world.hold(req.name);
  if (held && held.ok === false) return fail(held.message);
  say("Holding the manager queue.");
  const account = one?.account ?? saved?.account;
  const permissionMode = one?.permissionMode ?? saved?.permissionMode;
  const trip = saved?.trip ? saved.trip : randomUUID();
  const step: Step = { trip, ...(account ? { account } : {}), ...(permissionMode ? { permissionMode } : {}) };
  await world.note({
    name: req.name, cwd: place.cwd, sessionId: place.sessionId,
    next: req.direction === "session" ? "create" : "start", trip,
    ...(account ? { account } : {}), ...(permissionMode ? { permissionMode } : {}),
  });
  try {
    if (req.direction === "session") return await toSession(req, world, say, lines, fail, place, step);
    return await toWindow(req, world, say, lines, fail, place, step);
  } catch (error) {
    try { await world.releaseQueue(req.name); } catch { /* the error still stands */ }
    throw error;
  }
}

async function finish(req: SwitchRequest, world: SwitchWorld, say: (line: string) => void, lines: string[], line: string): Promise<SwitchResult> {
  if (!req.dryRun) {
    await world.releaseQueue(req.name);
    await world.note(null);
  }
  say(line);
  return { ok: true, lines };
}

function plan(req: SwitchRequest, place: Place, say: (line: string) => void): void {
  say("Dry run. Nothing changes.");
  say(`Folder: ${place.cwd}`);
  say(`Session: ${place.sessionId}`);
  if (req.direction === "session") {
    say("Hold the queue.");
    say("Wait until the window is no longer listed.");
    say("Create the session in that folder with resume.");
    say("Wait until the session is the one claimant.");
  } else {
    say("Hold the queue.");
    say("Release the session once.");
    say("Start the window in that folder with resume.");
    say("Wait until the window is the one claimant.");
  }
  say("Release the queue.");
}

// A running turn is waited out, then interrupted the way a person would, then waited on until it settles.
// Only then does the release stop the session.
async function waitForTurn(world: SwitchWorld, sessionId: string): Promise<void> {
  if (!world.sessionState) return;
  const end = world.now() + TURN_WAIT_MS;
  let state = await world.sessionState(sessionId);
  while (state === "running" && world.now() < end) {
    await world.sleep(Math.min(200, Math.max(1, end - world.now())));
    state = await world.sessionState(sessionId);
  }
  if (state !== "running" || !world.interrupt) return;
  await world.interrupt(sessionId);
  const settle = world.now() + TURN_SETTLE_MS;
  while ((await world.sessionState(sessionId)) === "running" && world.now() < settle) {
    await world.sleep(Math.min(200, Math.max(1, settle - world.now())));
  }
}

async function until(req: SwitchRequest, world: SwitchWorld, ready: () => Promise<boolean>): Promise<boolean> {
  const end = world.now() + req.waitMs;
  for (;;) {
    if (await ready()) return true;
    const left = end - world.now();
    if (left <= 0) return false;
    await world.sleep(Math.min(200, left));
  }
}

async function windowGone(name: string, world: SwitchWorld): Promise<boolean> {
  if (await world.windowListed(name)) return false;
  const claims = await world.claimants(name);
  if (claims === "conflict") return false;
  return !claims.some(c => c.kind === "window");
}

async function startWhenFree(req: SwitchRequest, world: SwitchWorld, place: Place, step: Step): Promise<{ ok: true } | { ok: false; message: string }> {
  const end = world.now() + req.waitMs;
  for (;;) {
    const started = await world.startWindow({
      name: req.name, cwd: place.cwd, resume: place.sessionId, trip: step.trip,
      ...(step.account ? { account: step.account } : {}),
      ...(step.permissionMode ? { permissionMode: step.permissionMode } : {}),
    });
    if (started.ok) return { ok: true };
    if (started.code === "name_taken" && await world.windowListed(req.name)) return { ok: true };
    if (started.code !== "name_taken" || world.now() >= end) return { ok: false, message: started.message };
    await world.sleep(Math.min(200, Math.max(0, end - world.now())));
  }
}

async function giveUp(req: SwitchRequest, world: SwitchWorld, fail: (reason: string) => SwitchResult, reason: string): Promise<SwitchResult> {
  try { await world.releaseQueue(req.name); } catch { /* the reason still stands */ }
  return fail(reason);
}

async function toSession(
  req: SwitchRequest, world: SwitchWorld, say: (line: string) => void, lines: string[],
  fail: (reason: string) => SwitchResult, place: Place, step: Step,
): Promise<SwitchResult> {
  if (world.canCreate) {
    const ready = await world.canCreate();
    if (!ready.ok) return giveUp(req, world, fail, ready.message);
  }
  say("Waiting for the manager window to close.");
  const closed = await until(req, world, () => windowGone(req.name, world));
  if (!closed) return giveUp(req, world, fail, "The manager window is still listed.");
  say("Creating the session.");
  const created = await world.createSession({
    title: req.name, cwd: place.cwd, resume: place.sessionId, trip: step.trip,
    ...(step.account ? { account: step.account } : {}),
    ...(step.permissionMode ? { permissionMode: step.permissionMode } : {}),
  });
  if (!created.ok) {
    say("Starting the manager window again.");
    const started = await startWhenFree(req, world, place, step);
    if (!started.ok) return giveUp(req, world, fail, created.message);
    try { await world.releaseQueue(req.name); } catch { /* the create's reason still stands */ }
    return fail(created.message);
  }
  if (created.sessionId !== place.sessionId) return giveUp(req, world, fail, "The session did not resume that id.");
  const ready = await until(req, world, async () => {
    const claims = await world.claimants(req.name);
    return claims !== "conflict" && claims.length === 1 && claims[0]?.kind === "session" && claims[0].sessionId === place.sessionId;
  });
  if (!ready) return giveUp(req, world, fail, "The session is not the one claimant.");
  await world.releaseQueue(req.name);
  await world.note(null);
  say("The manager is a session.");
  say("Releasing the manager queue.");
  return { ok: true, lines };
}

async function toWindow(
  req: SwitchRequest, world: SwitchWorld, say: (line: string) => void, lines: string[],
  fail: (reason: string) => SwitchResult, place: Place, step: Step,
): Promise<SwitchResult> {
  say("Waiting for the session's turn to end.");
  await waitForTurn(world, place.sessionId);
  say("Releasing the session.");
  const released = await world.releaseSession({ sessionId: place.sessionId, trip: step.trip });
  if (!released.ok) return giveUp(req, world, fail, released.message);
  // The fleet keeps the name until the session's inventory arrives. Starting before that is refused, and nothing was created.
  const clear = await until(req, world, async () => {
    const claims = await world.claimants(req.name);
    return claims !== "conflict" && !claims.some(c => c.kind === "session");
  });
  if (!clear) return giveUp(req, world, fail, "The session is still a claimant.");
  say("Starting the manager window.");
  const started = await startWhenFree(req, world, place, step);
  if (!started.ok) return giveUp(req, world, fail, started.message);
  const ready = await until(req, world, async () => {
    const claims = await world.claimants(req.name);
    return claims !== "conflict" && claims.length === 1 && claims[0]?.kind === "window";
  });
  if (!ready) return giveUp(req, world, fail, "The window is not the one claimant.");
  await world.releaseQueue(req.name);
  await world.note(null);
  say("The manager is a window.");
  say("Releasing the manager queue.");
  return { ok: true, lines };
}
