<script lang="ts">
  import type { LaneView } from "@morndo/cockpit-api";
  import type { AuthorKind } from "@morndo/domain";
  import type { Item } from "@morndo/session-api";
  import Avatar from "../desktop/Avatar.svelte";
  import type { SessionGroup } from "./items.ts";
  import { plain } from "./plain.ts";
  import { record } from "./relay-wire.ts";
  import SessionMarkdown from "./SessionMarkdown.svelte";
  import { thoughtLine, toolLine } from "./tool-line.ts";

  let { group, loading, loadFull, cwd = null, crew = [] }: {
    group: SessionGroup;
    loading: ReadonlySet<string>;
    loadFull: (id: string) => void;
    cwd?: string | null;
    crew?: LaneView["crew"];
  } = $props();

  const timeOf = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

  function labelDiff(line: string, prefix: string): string {
    return line.split("\n").map(s => `${prefix} ${s}`).join("\n");
  }

  function authorOf(item: Item): { name: string; kind: AuthorKind } {
    if (item.kind !== "user") return { name: "Claude", kind: "agent" };
    if (item.parentToolUseId) return { name: "Prompt", kind: "agent" };
    if (!item.by || item.by.toLowerCase() === "owner") return { name: "You", kind: "principal" };
    if (item.by.toLowerCase() === "system") return { name: "System", kind: "system" };
    const actor = crew.find(member => member.id === item.by);
    return { name: plain(actor?.name ?? item.by) || "Sender", kind: actor?.kind === "agent" ? "agent" : "peer" };
  }
</script>

{#snippet full(id: string)}
  <button type="button" class="quiet" disabled={loading.has(id)} onclick={() => loadFull(id)}>
    {loading.has(id) ? "Loading full entry…" : "Load full entry"}
  </button>
{/snippet}

{#snippet entry(node: SessionGroup)}
  {@const { item, at } = node.row}
  {#if item.kind === "toolUse"}
    {@const input = record(item.input) ? item.input : null}
    {@const line = toolLine(item.toolName, item.input, cwd)}
    <details class="event" data-session-item={item.itemId}>
      <summary><span class="phrase">{line}</span>{#if node.results.some(row => row.item.kind === "toolResult" && row.item.isError)} <span class="error">Failed</span>{/if}</summary>
      <div class="detail">
        {#if input && typeof input.file_path === "string" && typeof input.old_string === "string" && typeof input.new_string === "string"}
          <span class="target">{input.file_path}</span>
          <pre aria-label="Diff"><code><span class="del">{labelDiff(input.old_string, "−")}</span>{"\n"}<span class="add">{labelDiff(input.new_string, "+")}</span></code></pre>
        {:else}
          <pre aria-label="Tool input">{typeof item.input === "string" ? item.input : JSON.stringify(item.input, null, 2)}</pre>
        {/if}
        {#if item.truncated}{@render full(item.itemId)}{/if}
        {#each node.results as result (result.item.itemId)}
          {#if result.item.kind === "toolResult"}
            <pre aria-label="Tool output">{result.item.text}</pre>
            {#if result.item.truncated}{@render full(result.item.itemId)}{/if}
          {/if}
        {/each}
        {#each node.children as child (child.row.item.itemId)}
          {@render entry(child)}
        {/each}
      </div>
    </details>
  {:else if item.kind === "thinking" || item.kind === "toolResult" || item.kind === "compaction"}
    {@const line = item.kind === "thinking" ? thoughtLine(at, node.row.until) : item.kind === "compaction" ? "Context compacted" : "Tool result"}
    <details class="event" data-session-item={item.itemId}>
      <summary><span class="phrase">{line}</span></summary>
      <div class="detail">
        <pre>{item.text}</pre>
        {#if item.truncated}{@render full(item.itemId)}{/if}
      </div>
    </details>
  {:else if item.kind === "notice"}
    <div class="event notice" data-session-item={item.itemId}>{item.text}{#if item.truncated}{@render full(item.itemId)}{/if}</div>
  {:else if item.kind === "user" || item.text}
    {@const author = authorOf(item)}
    <article class="message" data-session-item={item.itemId}>
      <Avatar name={author.name} kind={author.kind} size={24} />
      <header>
        <strong>{author.name}</strong>
        {#if at && Number.isFinite(Date.parse(at))}
          <time datetime={at}>{timeOf.format(new Date(at))}</time>
        {/if}
      </header>
      <div class="words">
        <SessionMarkdown text={item.text} />
        {#if item.truncated}{@render full(item.itemId)}{/if}
      </div>
    </article>
  {/if}
{/snippet}

{@render entry(group)}

<style>
  .message { display: grid; grid-template-columns: 24px minmax(0, 1fr); gap: 3px 10px; min-width: 0; overflow-wrap: anywhere; }
  .message header { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-width: 0; font-size: 13px; }
  time { display: inline-flex; align-items: center; gap: 4px; color: var(--morndo-text-muted); font-size: 11px; }
  .words { grid-column: 2; min-width: 0; }
  .event { position: relative; min-width: 0; overflow-wrap: anywhere; margin-left: 2px; color: var(--morndo-text-muted); font-size: 13px; }
  .event summary { position: relative; cursor: pointer; padding: 4px 0; }
  .event summary:hover { color: var(--morndo-text); }
  .detail { display: grid; gap: 8px; min-width: 0; margin: 4px 0 8px; padding: 3px 0 3px 12px; border-left: 1px solid var(--morndo-divider); color: var(--morndo-text); }
  .detail pre { margin: 0; padding: 8px 10px; min-width: 0; max-width: 100%; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--morndo-fill); font: 12px/1.5 var(--mono, ui-monospace, monospace); border-radius: 6px; }
  .detail code { color: inherit; background: none; padding: 0; font: inherit; }
  .notice { font-size: 12px; }
  .target { font-weight: 700; }
  .error { color: var(--morndo-danger-text); margin-inline-start: 5px; }
  .del { color: var(--morndo-danger-text); }
  .add { color: var(--morndo-success-text); }
  .quiet { justify-self: start; min-height: 36px; color: var(--morndo-text); background: var(--morndo-surface); border: 1px solid var(--morndo-border); border-radius: 6px; padding: 0 10px; margin-top: 5px; cursor: pointer; font: inherit; }
  .quiet:disabled { cursor: default; }
  @media (pointer: coarse) { .quiet { min-height: 44px; } }
</style>
