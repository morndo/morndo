<script lang="ts">
  import { onMount } from "svelte";
  import ChevronLeft from "@lucide/svelte/icons/chevron-left";
  import { api, ApiError } from "#lib/api.ts";
  import { stepUp, withStepUp } from "#lib/stepup.ts";

  type Entry<T> = { time: number; body?: T; fetched?: number; unreadable?: boolean };
  type Pending = {
    text: string; hash: string; post: number; stop: number; until: number; recall: number; review: number;
    state: "waiting" | "approved" | "dropped"; reason?: string; checking?: boolean;
    sent?: boolean; checkingReceipt?: boolean; recallReason?: "gap" | "restart" | "drop";
  };
  const omittedMessage = "One question was left out: it seemed to ask Grok to buy, book, order or pay.";
  type Talk = {
    omitted?: {time:number; reason:string};
    talk: string; closed?: boolean; useful?: boolean; fetchedAfterDrop?: boolean;
    report?: Entry<{ summary: string; posts: {url: string; words: string}[] }>;
    pending?: Pending; question?: Entry<{post: number; text: string}>; answer?: Entry<{text: string}>;
  };
  type View = {
    stop: number; gap?: boolean; ready: boolean; old: boolean; recover: boolean; reachable: boolean;
    running: boolean; confirmed: boolean; pendingStop: boolean; since: number; by: string; lease: number;
    today: string; current: string | null; talks: Talk[];
  };

  let data = $state.raw<View | null>(null);
  let failed = $state(false);
  let setupError = $state(false);
  let busy = $state(false);
  let stopping = $state(false);
  let notice = $state("");
  let file = $state("");
  // A refresh started before a tap must never replace its result.
  let generation = 0;
  let reading = false;
  const today = $derived(data?.talks.filter(t => t.talk.startsWith(data!.today)) ?? []);
  const earlier = $derived(data?.talks.filter(t => !t.talk.startsWith(data!.today)) ?? []);
  const time = (value: number) => new Date(value * 1000).toLocaleString("en-GB", {
    timeZone: "Europe/Berlin", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit"
  });
  const clean = (s: string) => s.replace(/[\p{Cf}\p{Cc}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu,
    c => c === "\n" ? "⏎\n" : c === "\t" ? "⇥ " : "⟦U+" + c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0") + "⟧");
  const result = (t: Talk) => {
    if (t.answer?.unreadable || t.report?.unreadable || t.question?.unreadable) return "Unreadable";
    if (t.answer) return t.useful === undefined ? "Answered" : t.useful ? "Useful" : "Not useful";
    if (t.omitted || t.pending?.state === "dropped") return "Dropped";
    if (t.pending && !t.pending.sent) return "Waiting";
    if (t.question) return t.question.fetched ? "Fetched" : "Sent";
    return t.closed ? "Closed" : "Report only";
  };
  function sentence(v: View) {
    if (v.old || v.recover) return "Old state. Relay is locked for recovery.";
    if (!v.ready && !v.since) return "Nothing set up yet. Waiting for the first read.";
    if (!v.running) return "Relay is stopped.";
    if (failed || !v.reachable) return "Relay is not reachable. Work is paused.";
    return "Relay is running.";
  }
  async function refresh() {
    const id = ++generation;
    reading = true;
    try {
      const next = await api.get<View>("/api/relay", { "x-morndo-background": "1" });
      if (id !== generation) return;
      if (next.running || next.stop !== data?.stop || !next.confirmed) clearFile();
      data = next;
      failed = false;
      setupError = false;
    } catch (e) {
      if (id !== generation) return;
      failed = true;
      setupError = e instanceof ApiError && e.code === "relay_setup";
      if (setupError || (e instanceof ApiError && [401,403,404].includes(e.status))) {
        data = null;
        clearFile();
      }
    } finally { if (id === generation) reading = false; }
  }
  onMount(() => {
    void refresh();
    const timer = setInterval(() => { if (!reading && !busy && !stopping) void refresh(); }, 10000);
    return () => { ++generation; clearInterval(timer); clearFile(); };
  });
  function clearFile() {
    if (file) URL.revokeObjectURL(file);
    file = "";
  }
  async function stop() {
    if (stopping) return;
    stopping = true;
    ++generation;
    clearFile();
    try {
      await api.post("/api/relay/stop");
      notice = "Stopped at the hub.";
    } catch { notice = "Stop could not be verified. Press Stop everything again."; }
    finally { await refresh(); stopping = false; }
  }
  async function command(op: string, body: object, message: string) {
    if (busy || stopping) return;
    const id = ++generation;
    busy = true;
    notice = "";
    try {
      if (op === "start") {
        await stepUp();
        if (id !== generation) return;
        const envelope = await api.post<{document:string;signature:string}>("/api/relay/start",body);
        if (id !== generation) return;
        clearFile();
        file = URL.createObjectURL(new Blob([JSON.stringify(envelope)], {type:"application/json"}));
      } else {
        const post = () => {
          if (id !== generation) throw new Error("Page changed");
          return api.post("/api/relay/"+op,body);
        };
        if (op === "tap" && "action" in body && body.action === "send") {
          await withStepUp(post, () => {});
        } else await post();
      }
      if (id === generation) notice = message;
    } catch (e) {
      if (id !== generation) return;
      if (e instanceof ApiError && e.code === "asks_for_money") {
        // Remove the old preview even if the following refresh loses its connection.
        if (data && "talk" in body) {
          const talks = data.talks.map(t => t.talk === body.talk && t.pending
            ? {...t, pending: {...t.pending, state: "dropped" as const, reason: e.code, text: ""}}
            : t);
          data = {...data, talks};
        }
        return;
      }
      if (e instanceof ApiError && e.code === "relay_unreachable")
        notice = "Relay is not reachable. Work is paused.";
      else if (e instanceof ApiError && e.code === "question_expired")
        notice = "The time to tap has passed.";
      else
        notice = e instanceof ApiError && e.status === 409
          ? "Already answered or the page changed. Check the latest state."
          : "Could not confirm. Check the connection and try again.";
    } finally { await refresh(); busy = false; }
  }
  function decide(talk: string, p: Pending, action: "send"|"drop") {
    const { hash, stop, recall, review } = p;
    void command("tap", { talk, hash, stop, recall, review, action }, action === "send" ? "Question approved." : "Question dropped.");
  }
</script>

<svelte:head><title>Relay · Morndo</title></svelte:head>

{#snippet stamp(entry: {time: number; fetched?: number})}
  <p class="muted stamp">{time(entry.time)}{#if entry.fetched}{" · Fetched " + time(entry.fetched)}{/if}</p>
{/snippet}

{#snippet conversation(t: Talk, v: View)}
  {@const q = t.pending?.reason === "asks_for_money" ? undefined : t.pending}
  {@const post = q?.post ?? t.question?.body?.post ?? 0}
  {@const selected = t.report?.body?.posts[post-1]}
  <article aria-label={t.talk}>
    {#if t.report}
      <section aria-label="Report from Grok">
        <h3>Report from Grok</h3>
        {@render stamp(t.report)}
        {#if t.report.body}
          <bdi>{clean(t.report.body.summary)}</bdi>
          {#each t.report.body.posts as item, index}
            <div class="post">
              <strong>Post {index+1}</strong>
              <bdi>{clean(item.words)}</bdi>
              <a href={item.url} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" dir="ltr">{clean(item.url)}</a>
            </div>
          {/each}
        {:else}<p>Unreadable report</p>{/if}
      </section>
    {/if}
    {#if t.omitted || t.pending?.reason === "asks_for_money"}
      <p>{omittedMessage}</p>
    {/if}
    {#if t.question || q}
      <section aria-label="Question from Asker">
        <h3>Question from Asker</h3>
        {#if t.question && q?.sent}
          <p class="muted stamp">Sent {time(t.question.time)}</p>
        {:else if t.question}
          {@render stamp(t.question)}
        {/if}
        {#if t.question?.unreadable}
          <p>Unreadable question</p>
        {:else}
          <p class="muted">{post ? "Post " + post : "Whole report"}</p>
          {#if selected && !t.question}
            <bdi>{clean(selected.words)}</bdi>
            <a href={selected.url} target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" dir="ltr">{clean(selected.url)}</a>
          {/if}
          <bdi class="exact">{clean(t.question?.body?.text ?? q?.text ?? "")}</bdi>
        {/if}
      </section>
      {#if t.fetchedAfterDrop}<p>Grok had already fetched this question.</p>{/if}
      {#if q}
        {#if q.checking}
          <p>The line to Relay was down. Checking whether Grok already has this question.</p>
        {:else if q.state === "waiting" && q.reason === "gap"}
          <p>The line to Relay was down. Please tap again.</p>
        {:else if q.state === "waiting" && q.reason === "restart"}
          <p>Relay restarted. Please tap again.</p>
        {:else if q.state === "waiting" && q.reason === "drop"}
          <p>Another question was dropped. Please tap again.</p>
        {/if}
        {#if q.state !== "dropped" && v.running && !v.old && !v.recover && q.stop === v.stop && v.current === t.talk}
          {#if q.state === "waiting" && !q.checking}<p>Send by {time(q.until)} Berlin time</p>{/if}
          {#if q.checkingReceipt}
            <p>Checking whether Relay accepted this question.</p>
          {:else if q.state === "approved" && !q.sent && !q.checking}
            <p>Approved until {time(q.until)}.</p>
          {/if}
          <div class="actions">
            {#if q.state === "waiting" && !q.checking}
              <button type="button" class="btn" disabled={busy || stopping || failed || !v.reachable || v.gap} onclick={()=>decide(t.talk,q,"send")}>Send</button>
            {/if}
            <button type="button" class="btn quiet" disabled={busy || stopping} onclick={()=>decide(t.talk,q,"drop")}>Drop</button>
          </div>
        {:else if q.state === "dropped"}
          {#if q.reason === "owner"}
            <p>You dropped this question.</p>
          {:else if q.reason === "expired" && q.recallReason}
            <p>{q.recallReason === "restart" ? "Relay restarted." : q.recallReason === "drop" ? "Another question was dropped." : "The line to Relay was down."} The time to tap has passed.</p>
          {:else}
            <p>Question dropped · {q.reason ?? "expired"}</p>
          {/if}
        {/if}
      {/if}
    {/if}
    {#if t.answer}
      <section aria-label="Answer from Grok">
        <h3>Answer from Grok</h3>
        {@render stamp(t.answer)}
        {#if t.answer.body}<bdi>{clean(t.answer.body.text)}</bdi>{:else}<p>Unreadable answer</p>{/if}
      </section>
      {#if t.answer.body}
        <div class="actions">
          {#each [true,false] as useful}
            <button class="btn" class:quiet={t.useful!==useful} aria-pressed={t.useful===useful} disabled={busy} onclick={()=>command("rate",{talk:t.talk,useful},"Rating saved.")}>{useful?"Useful":"Not useful"}</button>
          {/each}
        </div>
      {/if}
    {:else if t.closed}<p class="muted">Talk closed</p>
    {:else if t.question && (!q || q.sent) && t.talk===v.current && v.running}<p class="muted">Waiting for the answer</p>{/if}
  </article>
{/snippet}

<main class="page">
  <header>
    <a href="/settings" aria-label="Back to Settings"><ChevronLeft size={24}/></a>
    <h1>Relay</h1>
  </header>
  {#if data}
    {@const v = data}
    <div class="control">
      <p role="status">{sentence(v)}</p>
      <button class="btn danger" disabled={stopping} onclick={stop}>Stop everything</button>
    </div>
    {#if notice}<p role="status">{notice}</p>{/if}
    {#if !v.running && (v.ready || v.since)}
      <div class="instructions">
        {#if v.since}<p>Stopped {time(v.since)} by {v.by === "owner" ? "the owner" : v.by === "manager" ? "the manager" : v.by === "Morndo" ? "Morndo" : "Relay"}.</p>{/if}
        {#if v.confirmed}<p>Confirmed by Relay · stop {v.stop}</p>
        {:else}
          <p>Waiting for Relay to confirm stop {v.stop}.</p>
          {#if v.lease}<p>Closes by itself by {time(v.lease)} Berlin time.</p>
          {:else}<p>The hub has not issued a lease yet.</p>{/if}
        {/if}
        {#if v.old}<p>Stop everything to secure the restored copy. Replace both agent keys before resuming the schedules.</p>{/if}
        <p>Pause both schedules in Grok, for the report and the answer. In Grok settings, open Connectors and remove Relay.</p>
        <p>Grok can keep any question it already fetched.</p>
        {#each v.talks.filter(t => t.question?.fetched && !t.answer) as seen}
          <p>{seen.talk} · Fetched {time(seen.question!.fetched!)}</p>
          <section aria-label="Question fetched by Grok">
            <h3>From Asker</h3>
            <bdi>{clean(seen.question?.body?.text ?? "Unreadable question")}</bdi>
          </section>
        {/each}
        {#if v.confirmed && !v.pendingStop}
          <button type="button" class="btn quiet" disabled={busy || failed || !v.reachable} onclick={()=>command("start",{stop:v.stop},"Start document ready.")}>Start again</button>
          {#if file}
            <a download="relay-start.json" href={file}>Download relay-start.json</a>
            <p>On the Relay machine, run this within ten minutes and type <code>START</code>.</p>
            <code>morndo-relay start-again --document relay-start.json</code>
          {/if}
        {/if}
      </div>
    {/if}
    {#if (failed || (v.ready && !v.reachable)) && !v.running}
      <p class="error">Relay is not reachable.</p>
    {/if}
    <div class="today">
      <h2>Today</h2>
      <small class="muted">{v.today} · Europe/Berlin</small>
      {#if v.current && !today.some(t=>t.talk===v.current) && v.running && v.reachable && !failed}
        <p>Waiting for the report</p>
      {:else if !today.length}<p>No talk today</p>{/if}
      {#each today as t (t.talk)}
        <h3>{t.talk.endsWith("am") ? "Morning" : "Afternoon"}</h3>
        {@render conversation(t,v)}
      {/each}
    </div>
    {#if earlier.length}
      <div>
        <h2>Earlier talks</h2>
        {#each earlier as t (t.talk)}
          <details>
            <summary>{t.talk} · {result(t)}</summary>
            {@render conversation(t,v)}
          </details>
        {/each}
      </div>
    {/if}
  {:else if setupError}
    <p role="alert">Relay is not set up.</p>
  {:else if failed}
    <p role="alert">Relay is unavailable. Sign in as the owner and check the connection.</p>
    <button class="btn quiet" onclick={refresh}>Try again</button>
  {:else}<p role="status">Reading Relay…</p>{/if}
</main>

<style>
  main, main :global(*) { min-width: 0; overflow-wrap: anywhere; }
  header,.control,.actions {display:flex;align-items:center;gap:12px;flex-wrap:wrap}
  header a {color:var(--fg);display:grid;place-items:center;width:44px;height:44px;margin-left:-12px}
  .control {justify-content:space-between;border-block:1px solid var(--line);padding-block:16px}
  .control p {flex:1 1 11rem;font-weight:600}
  h2,h3 {margin:0;line-height:1.35}
  h2 {font-size:1.25rem}
  h3 {font-size:1rem}
  section,article,.today,.instructions,.post {display:grid;gap:10px}
  section {border:1px solid var(--edge);background:var(--surface);border-radius:12px;padding:16px}
  section h3 {color:var(--muted)}
  .post {border-top:1px solid var(--line);padding-top:12px}
  .stamp,small {font-size:0.875rem}
  bdi {unicode-bidi:isolate;white-space:pre-wrap;overflow-wrap:anywhere;direction:ltr}
  .exact {font-weight:600;padding-block:6px}
  .actions {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));margin-bottom:6px}
  a {color:var(--fg);text-underline-offset:3px}
  section a {font-family:var(--mono);font-size:0.875rem;unicode-bidi:isolate}
  details {border-bottom:1px solid var(--line)}
  summary {cursor:pointer;padding:14px 0}
  details article {padding-bottom:18px}
</style>
