<script lang="ts">
  // One open request in the lane. Several questions are one form and one session.answer. A permission or a plan
  // whose input was cut is read whole (session.action) before Allow or Approve is offered, and that answer carries
  // the input's fingerprint. A refusal leaves the choices in place.
  import { onDestroy, untrack } from "svelte";
  import type { PendingAction, Question } from "@morndo/session-api";
  import { shownInput, writeUnseen } from "@morndo/protocol";
  import { explain } from "../api.ts";
  import { withSessionStepUp } from "./session-commands.ts";
  import { plain } from "./plain.ts";
  import type { SessionRelay } from "./relay.ts";

  let { action, relay, sessionId, connected }: {
    action: PendingAction; relay: SessionRelay; sessionId: string; connected: boolean;
  } = $props();

  type Choice = { single: string | null; many: string[]; text: string };
  const empty = (): Choice => ({ single: null, many: [], text: "" });

  let choices = $state<Choice[]>([]);
  let whole = $state.raw<{ preview: PendingAction; full: PendingAction } | null>(null);
  let readError = $state<string | null>(null);
  let readAttempt = $state(0);
  let answerError = $state<string | null>(null);
  let sending = $state(false);
  let live = true;
  onDestroy(() => { live = false; });

  const questions = $derived(action.questions ?? []);
  const cut = $derived(action.truncated === true && action.kind !== "question");
  const shown = $derived(cut ? (whole?.preview === action ? whole.full : null) : action);

  function choice(index: number): Choice {
    return choices[index] ?? empty();
  }

  function update(index: number, next: Choice) {
    const copy = questions.map((_, i) => choice(i));
    copy[index] = next;
    choices = copy;
  }

  function filled(question: Question, index: number): boolean {
    const now = choice(index);
    if (now.text.trim().length > 0) return true;
    const options = question.options ?? [];
    if (options.length === 0) return false;
    if (question.multiSelect) return now.many.length > 0;
    return now.single !== null;
  }

  const complete = $derived(questions.length > 0 && questions.every(filled));
  const emptyPlan = $derived(shown?.kind === "plan" && !shown.plan);

  function toggle(index: number, label: string) {
    const now = choice(index);
    const many = now.many.includes(label) ? now.many.filter(item => item !== label) : [...now.many, label];
    update(index, { ...now, many });
  }

  // One choice and typed words are one answer: typing is choosing Other, so the ticked option clears. Several
  // choices keep their ticks, and the typed words go with them.
  function typeOther(index: number, text: string, multi: boolean) {
    const now = choice(index);
    update(index, multi || text.trim().length === 0 ? { ...now, text } : { ...now, text, single: null });
  }

  function pickOne(index: number, label: string) {
    update(index, { ...choice(index), single: label, text: "" });
  }

  function bodyOf(source: PendingAction): string {
    if (source.kind === "plan") return typeof source.plan === "string" ? writeUnseen(source.plan) : "";
    return writeUnseen(shownInput(source.toolName, source.input, source.description ?? null).lines);
  }

  $effect(() => {
    const preview = action;
    void readAttempt;
    if (!connected || !cut || untrack(() => shown)) return;
    readError = null;
    let current = true;
    void relay.call("session.action", { sessionId, actionId: preview.actionId }).then(({ action: full }) => {
      if (!current || action !== preview) return;
      if (full.actionId !== preview.actionId || full.kind !== preview.kind || full.truncated === true) {
        readError = "The session did not return the whole request.";
        return;
      }
      whole = { preview, full };
    }).catch((error: unknown) => {
      if (current && action === preview) readError = explain(error);
    });
    return () => { current = false; };
  });

  async function send(answer: { kind: "answers"; answers: Record<string, string | string[]> } | { kind: "allow"; inputSha256?: string } | { kind: "deny"; message: string } | { kind: "approvePlan"; inputSha256?: string } | { kind: "rejectPlan"; feedback: string }) {
    if (sending) return;
    sending = true;
    answerError = null;
    try {
      await withSessionStepUp(() => relay.call("session.answer", { sessionId, actionId: action.actionId, answer }));
    } catch (error) {
      if (live) answerError = explain(error);
    } finally {
      if (live) sending = false;
    }
  }

  function submit() {
    if (!complete || sending) return;
    const answers: Record<string, string | string[]> = {};
    questions.forEach((question, index) => {
      const now = choice(index);
      const options = question.options ?? [];
      const own = now.text.trim();
      if (options.length === 0) answers[question.question] = now.text;
      else if (question.multiSelect) {
        const picked = options.map(option => option.label).filter(label => now.many.includes(label));
        answers[question.question] = own.length > 0 ? [...picked, own] : picked;
      } else if (own.length > 0) answers[question.question] = own;
      else if (now.single !== null) answers[question.question] = now.single;
    });
    void send({ kind: "answers", answers });
  }

  function fingerprint(): string | undefined {
    const fromShown = typeof shown?.inputSha256 === "string" && shown.inputSha256.length > 0 ? shown.inputSha256 : undefined;
    if (fromShown) return fromShown;
    return typeof action.inputSha256 === "string" && action.inputSha256.length > 0 ? action.inputSha256 : undefined;
  }

  function allow() {
    if (!shown || emptyPlan) return;
    const sha = fingerprint();
    const carry = sha ? { inputSha256: sha } : {};
    void send(action.kind === "plan" ? { kind: "approvePlan", ...carry } : { kind: "allow", ...carry });
  }
</script>

<div class="ask">
  <p class="state">Waiting for a decision</p>
  {#if action.kind === "question" && questions.length > 0}
    {#each questions as question, index (index)}
      {@const options = question.options ?? []}
      <fieldset>
        {#if options.length === 0}
          <label>
            <span>{plain(question.question)}</span>
            <textarea rows="3" value={choice(index).text} oninput={event => {
              const target = event.currentTarget;
              if (target instanceof HTMLTextAreaElement) update(index, { ...choice(index), text: target.value });
            }}></textarea>
          </label>
        {:else}
          <legend>{plain(question.question)}</legend>
          {#each options as option, optionIndex (`${index}:${optionIndex}`)}
            <label>
              {#if question.multiSelect}
                <input type="checkbox" checked={choice(index).many.includes(option.label)} onchange={() => toggle(index, option.label)} />
              {:else}
                <input type="radio" name={`ask-${action.actionId}-${index}`} checked={choice(index).single === option.label} onchange={() => pickOne(index, option.label)} />
              {/if}
              <span>{plain(option.label)}{#if option.description}<small>{plain(option.description)}</small>{/if}</span>
            </label>
          {/each}
          <label>
            <span>Other</span>
            <textarea rows="2" aria-label="Other" value={choice(index).text} oninput={event => {
              const target = event.currentTarget;
              if (target instanceof HTMLTextAreaElement) typeOther(index, target.value, question.multiSelect === true);
            }}></textarea>
          </label>
        {/if}
      </fieldset>
    {/each}
    {#if answerError}<p class="problem" role="alert">{answerError}</p>{/if}
    <div class="actions">
      <button type="button" disabled={!complete || sending} onclick={submit}>Submit</button>
      <button type="button" disabled={sending} onclick={() => void send({ kind: "deny", message: "Declined from the lane." })}>Decline</button>
    </div>
  {:else}
    <h2>{plain(action.title)}</h2>
    {#if action.description}<p>{plain(action.description)}</p>{/if}
    {#if action.reason}<p>{plain(action.reason)}</p>{/if}
    {#if emptyPlan}
      <p>The plan is empty.</p>
    {:else if shown}
      <div class="body" aria-label="Request input">{bodyOf(shown)}</div>
    {:else}
      <p role="status">{readError ?? "Reading the whole request…"}</p>
    {/if}
    {#if answerError}<p class="problem" role="alert">{answerError}</p>{/if}
    <div class="actions">
      {#if !shown && readError}
        <button type="button" disabled={!connected} onclick={() => readAttempt++}>Retry reading the request</button>
      {/if}
      {#if shown && !emptyPlan}
        <button type="button" disabled={sending} onclick={allow}>{action.kind === "plan" ? "Approve" : "Allow"}</button>
      {/if}
      {#if action.kind === "plan"}
        <button type="button" disabled={sending} onclick={() => void send({ kind: "rejectPlan", feedback: "Rejected from the lane." })}>Reject</button>
      {:else if action.kind === "permission"}
        <button type="button" disabled={sending} onclick={() => void send({ kind: "deny", message: "Declined from the lane." })}>Deny</button>
      {/if}
    </div>
  {/if}
</div>

<style>
  .ask { display: grid; gap: 10px; }
  .state { margin: 0; color: var(--morndo-warning-text); font-size: 12px; font-weight: 700; }
  h2, p, legend { margin: 0; }
  h2 { font-size: 16px; line-height: 1.3; }
  fieldset { margin: 0; padding: 0; border: 0; display: grid; gap: 8px; min-width: 0; }
  legend, label span { overflow-wrap: anywhere; }
  label { display: grid; gap: 6px; }
  label:has(input) { grid-template-columns: auto 1fr; align-items: start; }
  small { display: block; color: var(--morndo-text-muted); }
  textarea, button {
    font: inherit; color: inherit; background: var(--morndo-surface); border: 1px solid var(--morndo-border); border-radius: 7px;
  }
  textarea { width: 100%; min-height: 72px; padding: 8px 10px; resize: vertical; }
  button { justify-self: start; min-height: 36px; padding: 6px 14px; cursor: pointer; }
  button:disabled { cursor: default; opacity: 0.55; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; }
  .problem { color: var(--morndo-danger-text); }
  .body {
    margin: 0; min-width: 0; max-width: 100%; padding: 8px 10px; border-radius: 6px; background: var(--morndo-fill);
    font: 12px/1.5 var(--mono, ui-monospace, monospace); white-space: pre-wrap; overflow-wrap: anywhere;
  }
  @media (pointer: coarse) { button { min-height: 44px; } }
</style>
