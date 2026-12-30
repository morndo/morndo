<script lang="ts">
  import { briefNumbersTable, type BriefNumber } from "@morndo/domain";
  import { renderBriefMarkdown } from "./markdown.ts";

  let { numbers }: { numbers: BriefNumber[] } = $props();
</script>

<div class="numbers-table">{@html renderBriefMarkdown(briefNumbersTable(numbers))}</div>

<style>
  .numbers-table { overflow-x: auto; }
  .numbers-table :global(table) {
    width: 100%;
    border-collapse: collapse;
    font: 400 13px/18px var(--body, var(--font, sans-serif));
  }
  .numbers-table :global(th), .numbers-table :global(td) {
    padding: 6px 8px;
    border-bottom: 1px solid var(--border, var(--line, var(--edge)));
    text-align: left;
    vertical-align: top;
    overflow-wrap: anywhere;
  }
</style>
