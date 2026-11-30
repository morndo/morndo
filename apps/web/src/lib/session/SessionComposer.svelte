<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import { LIMITS } from "@morndo/protocol";
  import ArrowUp from "@lucide/svelte/icons/arrow-up";
  import type { SessionState } from "@morndo/session-api";
  import { deviceDrafts, leftAfterSend } from "../drafts.ts";
  import { explain } from "../api.ts";
  import { stepUp } from "../stepup.ts";
  import type { SessionRelay } from "./relay.ts";
  import { changeSessionLife, interruptSession, sendToSession, withSessionStepUp } from "./session-commands.ts";

  let { relay, laneId, sessionId, state: lifeState, live, terminal = false, onVerified }: {
    relay: SessionRelay;
    laneId: string;
    sessionId: string;
    state: SessionState;
    live: boolean;
    terminal?: boolean;
    onVerified?: (at: number) => void;
  } = $props();

  const drafts = deviceDrafts();
  let text = $state(untrack(() => drafts.get(sessionId, laneId)?.text ?? ""));
  let sending = $state(false);
  let changingLife = $state(false);
  let interrupting = $state(false);
  let note = $state("");
  let mounted = true;
  const ended = $derived(lifeState === "exited" || lifeState === "failed");
  const working = $derived(lifeState === "running" || lifeState === "waiting");
  const over = $derived(text.length > LIMITS.maxMessageText);
  const canSend = $derived(live && !ended && !sending && !over && text.trim().length > 0);

  onDestroy(() => { mounted = false; });
  $effect(() => { if (!terminal) drafts.typed(sessionId, laneId, text, null); });

  async function verify() {
    const at = await stepUp();
    if (mounted) onVerified?.(at);
    return at;
  }

  async function send() {
    if (!canSend) return;
    sending = true;
    note = "";
    const draft = text;
    try {
      await withSessionStepUp(() => sendToSession(relay, sessionId, draft), verify);
      drafts.sent(sessionId);
      text = leftAfterSend(text, draft);
      if (text.trim()) drafts.typed(sessionId, laneId, text, null);
    } catch (error) {
      note = explain(error);
    } finally {
      sending = false;
    }
  }

  async function interrupt() {
    if (!working || !live || interrupting) return;
    interrupting = true;
    note = "";
    try {
      await withSessionStepUp(() => interruptSession(relay, sessionId), verify);
    } catch (error) {
      note = explain(error);
    } finally {
      interrupting = false;
    }
  }

  async function life(act: "stop" | "restart") {
    if (changingLife) return;
    changingLife = true;
    note = "";
    const key = crypto.randomUUID();
    try {
      await withSessionStepUp(async () => {
        if (mounted) await changeSessionLife(laneId, act, key);
      }, verify);
    } catch (error) {
      note = explain(error);
    } finally {
      changingLife = false;
    }
  }
</script>

<div class="session-controls">
  {#if note}<p class="notice" role="status">{note}</p>{/if}
  {#if !terminal}
    <form class="composer" onsubmit={event => { event.preventDefault(); void send(); }}>
      <textarea bind:value={text} rows="2" aria-label="Message this lane" placeholder="Message this lane" enterkeyhint="send"
        onkeydown={event => {
          if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !matchMedia("(pointer: coarse)").matches) {
            event.preventDefault();
            void send();
          }
        }}></textarea>
      <div class="buttons">
        {#if over}<span class="limit" role="status">Use {LIMITS.maxMessageText.toLocaleString()} characters or fewer.</span>{/if}
        {#if working}
          <button type="button" class="interrupt" disabled={!live || interrupting} onclick={interrupt}>
            <span class="stop" aria-hidden="true"></span>Stop turn
          </button>
        {/if}
        <button class="send" type="submit" aria-label="Send" title="Send" disabled={!canSend}><ArrowUp size={18} /></button>
      </div>
    </form>
  {/if}
  <div class="lifecycle">
    {#if ended}
      <button type="button" disabled={changingLife || !live} onclick={() => life("restart")}>Restart session</button>
    {:else}
      <button type="button" disabled={changingLife || !live} onclick={() => life("stop")}>Stop session</button>
    {/if}
  </div>
</div>

<style>
  .session-controls { display: grid; gap: 5px; flex: none; padding: 8px 14px 10px; }
  .composer { display: grid; gap: 4px; border: 1px solid var(--line, var(--morndo-border)); border-radius: 12px; background: var(--morndo-surface); }
  .composer:focus-within { border-color: var(--morndo-ink); }
  textarea { resize: vertical; min-height: 42px; max-height: 35dvh; width: 100%; box-sizing: border-box; padding: 8px 10px 0; border: 0; outline: 0; background: transparent; color: inherit; font: inherit; }
  @media (max-width: 899px) { textarea { font-size: 16px; } }
  .buttons, .lifecycle { display: flex; align-items: center; justify-content: flex-end; gap: 6px; }
  .buttons { padding: 0 6px 6px; }
  button { display: inline-flex; align-items: center; gap: 5px; min-height: 28px; padding: 0 8px; border: 0; border-radius: 7px; background: transparent; color: inherit; font: inherit; font-size: 12px; cursor: pointer; }
  .interrupt { border: 1px solid var(--morndo-border); background: var(--morndo-fill); }
  .stop { width: 12px; height: 12px; border-radius: 2px; background: currentColor; flex: none; }
  button:disabled { opacity: .45; cursor: default; }
  button:hover:not(:disabled) { background: var(--morndo-fill); }
  .send, .send:hover:not(:disabled) { min-width: 32px; min-height: 30px; padding: 0; justify-content: center; background: var(--morndo-ink); color: var(--morndo-ink-fg); }
  .limit { margin-right: auto; font-size: 12px; }
  .notice { margin: 0; color: var(--morndo-warning-text); font-size: 13px; overflow-wrap: anywhere; }
  @media (max-width: 899px) { button { min-height: 44px; } .send { min-width: 44px; } }
</style>
