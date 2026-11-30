// One command each way between the manager's tmux window and its session (M7 rehearsed, not performed).
// The person closes the window. This never kills a process it did not start, and it never deletes a folder,
// a session file, or a delivery row. Each step checks its precondition and can run again: a note kept on this
// machine is how a second run continues after the window is already gone.

export type Claimant =
  | { kind: "window"; workerId: string; cwd: string; sessionId: string | null }
  | { kind: "session"; workerId: string; sessionId: string; cwd: string };

export type SwitchNote = { name: string; cwd: string; sessionId: string; next: "create" | "start" };

export type SwitchWorld = {
  claimants(name: string): Promise<Claimant[] | "conflict">;
  windowListed(name: string): Promise<boolean>;
  folderExists(path: string): Promise<boolean>;
  hold(name: string): Promise<void>;
  releaseQueue(name: string): Promise<void>;
  createSession(a: { title: string; cwd: string; resume: string }): Promise<{ ok: true; sessionId: string } | { ok: false; message: string }>;
  releaseSession(a: { sessionId: string }): Promise<{ ok: true } | { ok: false; message: string }>;
  startWindow(a: { name: string; cwd: string; resume: string }): Promise<{ ok: true } | { ok: false; message: string; code?: string }>;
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
  else if (saved?.name === req.name && saved.next === (req.direction === "session" ? "create" : "start")) place = { cwd: saved.cwd, sessionId: saved.sessionId };
  if (!place) return fail(`The name ${req.name} has no claimant.`);
  if (!knownId(place.sessionId)) return fail("The session id is unknown.");
  if (!await world.folderExists(place.cwd)) return fail("The folder does not exist.");
  if (req.dryRun) {
    plan(req, place, say);
    return { ok: true, lines };
  }

  await world.hold(req.name);
  say("Holding the manager queue.");
  await world.note({ name: req.name, cwd: place.cwd, sessionId: place.sessionId, next: req.direction === "session" ? "create" : "start" });
  if (req.direction === "session") return toSession(req, world, say, lines, fail, place);
  return toWindow(req, world, say, lines, fail, place);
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

async function startWhenFree(req: SwitchRequest, world: SwitchWorld, place: Place): Promise<{ ok: true } | { ok: false; message: string }> {
  const end = world.now() + req.waitMs;
  for (;;) {
    const started = await world.startWindow({ name: req.name, cwd: place.cwd, resume: place.sessionId });
    if (started.ok) return { ok: true };
    if (started.code === "name_taken" && await world.windowListed(req.name)) return { ok: true };
    if (started.code !== "name_taken" || world.now() >= end) return { ok: false, message: started.message };
    await world.sleep(Math.min(200, Math.max(0, end - world.now())));
  }
}

async function toSession(
  req: SwitchRequest, world: SwitchWorld, say: (line: string) => void, lines: string[],
  fail: (reason: string) => SwitchResult, place: Place,
): Promise<SwitchResult> {
  say("Waiting for the manager window to close.");
  const closed = await until(req, world, () => windowGone(req.name, world));
  if (!closed) return fail("The manager window is still listed.");
  say("Creating the session.");
  const created = await world.createSession({ title: req.name, cwd: place.cwd, resume: place.sessionId });
  if (!created.ok) return fail(created.message);
  if (created.sessionId !== place.sessionId) return fail("The session did not resume that id.");
  const ready = await until(req, world, async () => {
    const claims = await world.claimants(req.name);
    return claims !== "conflict" && claims.length === 1 && claims[0]?.kind === "session" && claims[0].sessionId === place.sessionId;
  });
  if (!ready) return fail("The session is not the one claimant.");
  await world.releaseQueue(req.name);
  await world.note(null);
  say("The manager is a session.");
  say("Releasing the manager queue.");
  return { ok: true, lines };
}

async function toWindow(
  req: SwitchRequest, world: SwitchWorld, say: (line: string) => void, lines: string[],
  fail: (reason: string) => SwitchResult, place: Place,
): Promise<SwitchResult> {
  say("Releasing the session.");
  const released = await world.releaseSession({ sessionId: place.sessionId });
  if (!released.ok) return fail(released.message);
  // The fleet keeps the name until the session's inventory arrives. Starting before that is refused, and nothing was created.
  const clear = await until(req, world, async () => {
    const claims = await world.claimants(req.name);
    return claims !== "conflict" && !claims.some(c => c.kind === "session");
  });
  if (!clear) return fail("The session is still a claimant.");
  say("Starting the manager window.");
  const started = await startWhenFree(req, world, place);
  if (!started.ok) return fail(started.message);
  const ready = await until(req, world, async () => {
    const claims = await world.claimants(req.name);
    return claims !== "conflict" && claims.length === 1 && claims[0]?.kind === "window";
  });
  if (!ready) return fail("The window is not the one claimant.");
  await world.releaseQueue(req.name);
  await world.note(null);
  say("The manager is a window.");
  say("Releasing the manager queue.");
  return { ok: true, lines };
}
