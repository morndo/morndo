<script lang="ts">
  import { renderMarkdown } from "../markdown.ts";

  let { text }: { text: string } = $props();
  const rendered = $derived(renderMarkdown(text, { literalHtml: true }));

  function copyButtons(node: HTMLElement, _html: string) {
    function install() {
      for (const block of node.querySelectorAll("pre")) {
        const code = block.querySelector("code");
        if (!code || block.querySelector("button")) continue;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "session-copy";
        button.textContent = "Copy code";
        button.onclick = async () => {
          try {
            await navigator.clipboard.writeText(code.textContent ?? "");
            button.textContent = "Copied";
          } catch { button.textContent = "Could not copy"; }
        };
        block.prepend(button);
      }
    }
    install();
    return { update: () => queueMicrotask(install) };
  }
</script>

<div class="prose" use:copyButtons={rendered}>{@html rendered}</div>

<style>
  .prose { min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
  .prose :global(p) { margin: 0 0 0.65em; }
  .prose :global(:last-child) { margin-bottom: 0; }
  .prose :global(pre) {
    margin: 8px 0 0; padding: 10px 12px; max-width: 100%; border: 1px solid var(--morndo-divider);
    border-radius: 8px; background: var(--morndo-fill); white-space: pre-wrap; overflow-wrap: anywhere;
    font: 12px/1.5 var(--mono, ui-monospace, monospace);
  }
  .prose :global(code) { font-family: var(--mono, ui-monospace, monospace); white-space: pre-wrap; overflow-wrap: anywhere; }
  .prose :global(pre code) { padding: 0; background: transparent; }
  .prose :global(table) { width: 100%; table-layout: fixed; border-collapse: collapse; }
  .prose :global(td), .prose :global(th) { border: 1px solid var(--morndo-divider); padding: 4px 8px; }
  .prose :global(a) { color: var(--morndo-link); }
  .prose :global(.session-copy) {
    display: block; margin: 0 0 8px auto; min-height: 32px; padding: 3px 8px; cursor: pointer;
    font: 700 11px/1.2 var(--font, sans-serif); border: 1px solid var(--morndo-border);
    border-radius: 6px; background: var(--morndo-surface); color: var(--morndo-text);
  }
  @media (pointer: coarse) { .prose :global(.session-copy) { min-height: 44px; } }
</style>
