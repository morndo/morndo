<script lang="ts">
  import type { Component, Snippet } from "svelte";
  let { Layout, Page }: { Layout: Component<{children: Snippet}>; Page: Component } = $props();
</script>

<Layout><Page /></Layout>
