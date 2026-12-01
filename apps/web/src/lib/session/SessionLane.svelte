<script lang="ts">
  import { tick } from "svelte";
  import ArrowLeft from "@lucide/svelte/icons/arrow-left";
  import type { LaneView } from "@morndo/cockpit-api";
  import type { EventEnvelope, PendingAction, ScreenSnapshot, SessionSnapshot, SessionState } from "@morndo/session-api";
  import { api, ApiError } from "../api.ts";
  import TerminalView from "../desktop/TerminalView.svelte";
  import { followKeyboard } from "../phone/chat/keyboard.ts";
  import { groupSessionRows, putSessionItem, reduceSessionItems, sessionRows, type SessionRow } from "./items.ts";
  import { resolutionNote } from "./plain.ts";
  import { SessionRelay, type RelayStatus } from "./relay.ts";
  import { record, sessionState } from "./relay-wire.ts";
  import SessionComposer from "./SessionComposer.svelte";
  import SessionRequest from "./SessionRequest.svelte";
  import SessionEntry from "./SessionEntry.svelte";
  import type { SessionTerminal, TerminalUpdate } from "./terminal.ts";

  let {
    laneId, actionId = null, onBack, onSignedOut, verifiedAt = null, onVerified = () => {},
  }: {
    laneId: string; actionId?: string | null; onBack?: () => void; onSignedOut?: () => void;
    verifiedAt?: number | null; onVerified?: (at: number) => void;
  } = $props();
  const WORDS: Record<SessionState, string> = {
    starting: "Starting", idle: "Ready", running: "Working", waiting: "Waiting for you", exited: "Stopped", failed: "Failed",
  };
  let view = $state.raw<LaneView | null>(null);
  const session = $derived(view?.session ?? null);
  let lifeState = $state<SessionState | null>(null);
  let relay = $state.raw<SessionRelay | null>(null);
  let status = $state<RelayStatus>("connecting");
  let attached = $state(false);
  let snapshots = 0;
  let rows = $state.raw<SessionRow[]>([]);
  const grouped = $derived(groupSessionRows(rows));
  type RequestRow = { id: string; after: string | null } & ({ action: PendingAction } | { words: string });
  let requests = $state.raw<RequestRow[]>([]);
  const requestsByItem = $derived.by(() => {
    const placed = new Map<string | null, RequestRow[]>();
    if (requests.length === 0) return placed;
    // Older pages can turn an orphaned item into a tool's child. Keep its request after the visible group.
    const roots = new Set(grouped.map(group => group.row.item.itemId));
    const anchor = new Map<string, string | null>();
    let root: string | null = null;
    for (const { item } of rows) {
      if (roots.has(item.itemId)) root = item.itemId;
      anchor.set(item.itemId, root);
    }
    for (const request of requests) {
      const after = request.after === null ? null : anchor.get(request.after);
      if (after === undefined) continue;
      const at = placed.get(after);
      if (at) at.push(request);
      else placed.set(after, [request]);
    }
    return placed;
  });
  let older = $state(false);
  let paging = $state(false);
  let expanding = $state.raw<ReadonlySet<string>>(new Set());
  let error = $state<string | null>(null);
  let cwd = $state<string | null>(null);
  let titleOpen = $state(false);
  const title = $derived(view?.title ?? "Session lane");
  let region = $state<HTMLElement | null>(null);
  let scroller = $state<HTMLDivElement | null>(null);
  let followEnd = true;
  let focusedAction: string | null = null;

  let screen: ScreenSnapshot | null = null;
  let terminalSink: ((update: TerminalUpdate) => void) | null = null;
  let waitingForTerminal: TerminalUpdate[] = [];
  const terminal: SessionTerminal = {
    get status() {
      if (status === "forbidden" || status === "signedOut" || lifeState === "failed" || lifeState === "exited") return "unavailable";
      return status;
    },
    watch(sink) {
      terminalSink = sink;
      sink({ kind: "snapshot", screen });
      for (const update of waitingForTerminal) sink(update);
      waitingForTerminal = [];
      return () => { if (terminalSink === sink) terminalSink = null; };
    },
    resize: (cols, rows) => relay && session
      ? relay.call("session.resize", { sessionId: session.sessionId, cols, rows }) : Promise.resolve(),
    input: data => relay && session
      ? relay.call("session.input", { sessionId: session.sessionId, data }) : Promise.resolve(),
  };

  function resetTerminal(next: ScreenSnapshot | null) {
    screen = next;
    waitingForTerminal = [];
    terminalSink?.({ kind: "snapshot", screen });
  }

  function updateTerminal(update: TerminalUpdate) {
    if (terminalSink) terminalSink(update);
    else waitingForTerminal.push(update);
  }

  function waitingOnNamed(): boolean {
    return !!actionId && hasRequest(actionId) && focusedAction !== actionId;
  }

  function hasRequest(id: string): boolean {
    return requests.some(request => request.id === id && "action" in request);
  }

  function pinEnd() {
    if (!followEnd || waitingOnNamed()) return;
    void tick().then(() => {
      if (followEnd && scroller && !waitingOnNamed()) scroller.scrollTop = scroller.scrollHeight;
    });
  }

  function onScroll() {
    if (scroller) followEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 64;
  }

  function acceptSnapshot(snapshot: SessionSnapshot) {
    snapshots++;
    attached = true;
    lifeState = snapshot.session.state;
    cwd = snapshot.session.cwd;
    rows = sessionRows(snapshot.items);
    const after = rows.at(-1)?.item.itemId ?? null;
    requests = snapshot.pendingActions.map(action => ({ id: action.actionId, after, action }));
    older = snapshot.olderItems ?? false;
    paging = false;
    expanding = new Set();
    resetTerminal(snapshot.screen ?? null);
    pinEnd();
  }

  function acceptEvent(frame: EventEnvelope) {
    const { event } = frame;
    const next = reduceSessionItems(rows, frame);
    const changed = next !== rows;
    rows = next;
    switch (event.type) {
      case "state": lifeState = event.state; break;
      case "exited": if (lifeState !== "failed") lifeState = "exited"; break;
      case "action.requested": {
        const action = event.action;
        const id = action.actionId;
        const index = requests.findIndex(request => request.id === id);
        requests = index === -1
          ? [...requests, { id, after: rows.at(-1)?.item.itemId ?? null, action }]
          : requests.map(request => request.id === id ? { id, after: request.after, action } : request);
        pinEnd();
        break;
      }
      case "action.resolved":
        requests = requests.map(request => request.id === event.actionId && "action" in request
          ? { id: request.id, after: request.after, words: resolutionNote(event.by, event.resolution) }
          : request);
        break;
      case "output":
        if (session?.engine === "pty") updateTerminal({ kind: "output", data: event.data });
        break;
      case "resized":
        if (session?.engine === "pty") updateTerminal({ kind: "resized", cols: event.cols, rows: event.rows });
        break;
    }
    if (changed) pinEnd();
  }

  $effect(() => { if (onBack && region) return followKeyboard(region); });

  $effect(() => {
    const id = laneId;
    let active = true;
    let client: SessionRelay | null = null;
    view = null;
    lifeState = null;
    relay = null;
    attached = false;
    rows = [];
    requests = [];
    cwd = null;
    titleOpen = false;
    older = false;
    error = null;
    status = "connecting";
    followEnd = true;
    focusedAction = null;
    resetTerminal(null);

    void api.get<LaneView>(`/api/cockpit/lanes/${encodeURIComponent(id)}`).then(lane => {
      if (!active) return;
      if (!record(lane) || lane.id !== id || typeof lane.title !== "string" || !record(lane.session)
        || typeof lane.session.sessionId !== "string" || (lane.session.engine !== "claude" && lane.session.engine !== "pty")
        || !sessionState(lane.session.state)) {
        status = "unavailable";
        error = "This lane has no session.";
        return;
      }
      view = lane;
      lifeState = lane.session.state;
      client = new SessionRelay({
        sessionId: lane.session.sessionId,
        onSnapshot: snapshot => { if (active) acceptSnapshot(snapshot); },
        onEvent: event => { if (active) acceptEvent(event); },
        onStatus: next => {
          if (!active) return;
          status = next;
          if (next === "signedOut" || next === "forbidden") {
            view = null;
            lifeState = null;
            attached = false;
            rows = [];
            requests = [];
            resetTerminal(null);
          }
          if (next === "signedOut") onSignedOut?.();
        },
      });
      relay = client;
      client.start();
    }).catch((reason: unknown) => {
      if (!active) return;
      if (reason instanceof ApiError && reason.status === 401) {
        status = "signedOut";
        onSignedOut?.();
      } else {
        status = "unavailable";
        error = "The session lane could not be opened.";
      }
    });

    return () => { active = false; client?.close(); };
  });

  $effect(() => {
    const target = actionId;
    const available = target && hasRequest(target);
    if (!target) { focusedAction = null; return; }
    if (!available || focusedAction === target || !scroller) return;
    void tick().then(() => {
      if (actionId !== target) return;
      const card = scroller?.querySelector<HTMLElement>(`[data-action-id="${CSS.escape(target)}"]`);
      if (!card) return;
      focusedAction = target;
      card.focus({ preventScroll: true });
      card.scrollIntoView({ block: "nearest" });
    });
  });

  async function loadEarlier() {
    const client = relay;
    const sessionId = session?.sessionId;
    const before = rows[0]?.item.itemId;
    const generation = snapshots;
    if (!client || !sessionId || !before || !older || paging) return;
    error = null;
    paging = true;
    try {
      const page = await client.call("session.history", { sessionId, before, limit: 100 });
      if (client !== relay || generation !== snapshots) return;
      const here = new Set(rows.map(row => row.item.itemId));
      const top = scroller?.scrollTop ?? 0;
      const height = scroller?.scrollHeight ?? 0;
      rows = [...sessionRows(page.items.filter(item => !here.has(item.itemId))), ...rows];
      older = page.more;
      followEnd = false;
      await tick();
      if (client === relay && generation === snapshots && scroller) scroller.scrollTop = top + scroller.scrollHeight - height;
    } catch {
      if (client === relay && generation === snapshots) error = "Earlier messages could not be loaded.";
    } finally { if (client === relay && generation === snapshots) paging = false; }
  }

  async function loadFull(itemId: string) {
    const client = relay;
    const sessionId = session?.sessionId;
    const generation = snapshots;
    if (!client || !sessionId || expanding.has(itemId)) return;
    error = null;
    expanding = new Set([...expanding, itemId]);
    try {
      const { item } = await client.call("session.item", { sessionId, itemId });
      if (client === relay && generation === snapshots && item.itemId === itemId) rows = putSessionItem(rows, item, null);
    } catch {
      if (client === relay && generation === snapshots) error = "The full entry could not be loaded.";
    } finally {
      if (client === relay && generation === snapshots) expanding = new Set([...expanding].filter(id => id !== itemId));
    }
  }
</script>

{#snippet requestRows(after: string | null)}
  {#each requestsByItem.get(after) ?? [] as request (request.id)}
    {#if "words" in request}
      <p class="resolution" role="status">{request.words}</p>
    {:else if relay && session}
      <article class="request" tabindex="-1" data-action-id={request.id} aria-label="Pending request">
        <SessionRequest action={request.action} {relay} sessionId={session.sessionId} connected={status === "live"} />
      </article>
    {/if}
  {/each}
{/snippet}

<section class="session-lane" class:mobile={!!onBack} bind:this={region} aria-label="Session lane">
  <header class="lane-heading">
    {#if onBack}<button type="button" class="back" aria-label="Back to chats" onclick={onBack}><ArrowLeft size={20} /></button>{/if}
    <div class="heading-words">
      {#if onBack}
        <h1><button type="button" class="title" class:open={titleOpen} aria-label={title} onclick={() => (titleOpen = !titleOpen)}>{title}</button></h1>
      {:else}
        <h1>{title}</h1>
      {/if}
      {#if view?.leadName}<p class="lead">{view.leadName}</p>{/if}
      {#if lifeState}<span class="state">{WORDS[lifeState]}</span>{/if}
    </div>
  </header>
  {#if status === "signedOut"}
    <p class="status" role="status">You’re signed out.</p>
  {:else if status === "forbidden"}
    <p class="status" role="status">You no longer have access to this lane.</p>
  {:else}
    {#if status === "reconnecting"}<p class="status" role="status">Reconnecting to the session…</p>{/if}
    {#if status === "unavailable" && !error}<p class="status" role="status">The session is unavailable.</p>{/if}
    {#if error}<p class="status error" role="alert">{error}</p>{/if}
    {#if session?.engine === "pty"}
      <div class="terminal">
        <TerminalView name={view?.title ?? "Session"} sessionTerminal={terminal} {verifiedAt} {onVerified} />
      </div>
    {:else}
      <div class="thread" bind:this={scroller} onscroll={onScroll} aria-label="Conversation">
        {#if !attached && status === "connecting"}<p class="waiting" role="status">Opening the session…</p>{/if}
        {#if older}
          <button type="button" class="earlier" disabled={paging || status !== "live"} onclick={loadEarlier}>
            {paging ? "Loading earlier messages…" : "Load earlier messages"}
          </button>
        {/if}
        {@render requestRows(null)}
        {#each grouped as group (group.row.item.itemId)}
          <SessionEntry {group} {cwd} crew={view?.crew} loading={expanding} {loadFull} />
          {@render requestRows(group.row.item.itemId)}
        {/each}
      </div>
    {/if}
    {#if relay && session && lifeState}
      <SessionComposer {relay} {laneId} sessionId={session.sessionId} state={lifeState} live={status === "live" && attached} terminal={session.engine === "pty"} {onVerified} />
    {/if}
  {/if}
</section>

<style>
  .session-lane {
    display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0; overflow: hidden;
    background: var(--morndo-surface); color: var(--morndo-text);
  }
  .session-lane.mobile {
    position: fixed; z-index: 20; inset: var(--vv-top, 0px) 0 var(--kb, 0px); overflow: hidden;
    padding: var(--safe-top, 0px) var(--safe-right, 0px) var(--safe-bottom, 0px) var(--safe-left, 0px);
  }
  .session-lane.mobile:global(.kb-open) { padding-block: 0; }
  .lane-heading {
    display: flex; align-items: center; gap: 8px; flex: none; min-width: 0; min-height: 55px;
    padding: 6px clamp(12px, 3vw, 28px); border-bottom: 1px solid var(--morndo-divider);
  }
  .heading-words { min-width: 0; flex: 1; }
  .lane-heading h1, .lead { margin: 0; }
  .lane-heading h1 { min-width: 0; font: 900 18px/1.25 var(--font, var(--body, sans-serif)); overflow-wrap: anywhere; }
  .mobile .title {
    display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden;
    width: 100%; margin: 0; padding: 0; border: 0; background: none; color: inherit; font: inherit; text-align: start; cursor: pointer;
  }
  .mobile .title.open { display: block; -webkit-line-clamp: unset; line-clamp: unset; overflow: visible; }
  .lead, .state { font-size: 12px; color: var(--morndo-text-muted); }
  .resolution { margin: 0; }
  .back, .earlier { color: inherit; background: var(--morndo-surface); border: 1px solid var(--morndo-border); border-radius: 7px; cursor: pointer; }
  .back { display: grid; place-items: center; width: 44px; min-height: 44px; flex: none; }
  .earlier { justify-self: center; padding: 5px 12px; min-height: 36px; font: inherit; }
  .back:hover, .earlier:hover:not(:disabled) { background: var(--morndo-hover); }
  .earlier:disabled { cursor: default; }
  .thread {
    align-content: start; display: grid; gap: 16px; flex: 1; min-height: 0; min-width: 0; overflow: auto;
    overscroll-behavior: contain; padding: 16px clamp(12px, 3vw, 28px) 22px;
  }
  .thread > * { min-width: 0; }
  .status, .waiting { margin: 0; color: var(--morndo-text-muted); }
  .status { border-bottom: 1px solid var(--morndo-divider); padding: 8px 14px; }
  .status.error { color: var(--morndo-danger-text); }
  .terminal { display: flex; flex: 1; min-width: 0; min-height: 0; }
  .mobile .terminal {
    --main-bg: var(--morndo-surface); --term-bg: var(--morndo-neutral-950);
    --text: var(--morndo-text); --border: var(--morndo-divider); --outline: var(--morndo-border);
    --send: var(--morndo-ink); --send-fg: var(--morndo-ink-fg); --send-hover: var(--morndo-ink-hover);
    --row-hover: var(--morndo-hover); --control-bg: var(--morndo-success-subtle); --ok-fg: var(--morndo-success-text);
    --idle-dot: var(--morndo-border); --working: var(--morndo-success); --bad-fg: var(--morndo-danger-text);
  }
  .request {
    display: grid; gap: 6px; padding: 12px; border: 1px solid var(--morndo-border);
    border-radius: 10px; background: var(--morndo-surface); overflow-wrap: anywhere; scroll-margin-block: 16px;
  }
  .request:focus { outline: var(--morndo-focus-ring); outline-offset: var(--morndo-focus-offset); }
  @media (pointer: coarse) { .earlier { min-height: 44px; } }
</style>
