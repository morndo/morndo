<script lang="ts">
  // A member's own devices (ADR-0049): the one list and the one Revoke a member has on the web. The hub answers a member
  // only their own, and the six-device refusal sends them here. Another device needs a fresh passkey check first.
  import { onMount } from "svelte";
  import { api, explain } from "$lib/api.ts";
  import { withStepUp } from "$lib/stepup.ts";

  type Device = { id: string; name: string; pairedAt: number; lastSeenAt: number | null; revokedAt: number | null; current: boolean };
  let { onSignedOut }: { onSignedOut: () => void } = $props();
  let devices = $state<Device[]>([]);
  let confirming = $state<string | null>(null);
  let problem = $state<string | null>(null);
  const when = (t: number | null) => (t ? new Date(t).toLocaleString() : "never");

  async function load() {
    try { devices = await api.get<Device[]>("/api/devices"); } catch (e) { problem = explain(e); }
  }
  async function revoke(d: Device) {
    try {
      await withStepUp(() => api.post(`/api/devices/${d.id}/revoke`), () => {});
      confirming = null;
      if (d.current) return onSignedOut();
      await load();
    } catch (e) { problem = explain(e); }
  }
  onMount(load);
</script>

<section class="devices">
  <h2>Devices</h2>
  <p class="muted">These devices are signed in as you. Up to six at once.</p>
  <ul>
    {#each devices as d (d.id)}
      <li class:revoked={d.revokedAt}>
        <div>
          <strong>{d.name}</strong>{#if d.current}<span class="tag">this device</span>{/if}
          <p class="muted">Paired {when(d.pairedAt)} · last seen {when(d.lastSeenAt)}</p>
          {#if d.revokedAt}<p class="muted">Revoked {when(d.revokedAt)}</p>{/if}
        </div>
        {#if !d.revokedAt}
          {#if confirming === d.id}
            <div class="confirm">
              <span>{d.current ? "Revoke and sign out here?" : `Revoke ${d.name}?`}</span>
              <button class="btn danger" onclick={() => revoke(d)}>Revoke</button>
              <button class="btn quiet" onclick={() => (confirming = null)}>Keep</button>
            </div>
          {:else}
            <button class="btn quiet" onclick={() => (confirming = d.id)}>Revoke…</button>
          {/if}
        {/if}
      </li>
    {/each}
  </ul>
  {#if problem}<p class="error" role="alert">{problem}</p>{/if}
</section>

<style>
  .devices { display: grid; gap: 12px; }
  h2 { margin: 0; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
  li { display: grid; gap: 10px; padding: 14px; border-radius: 14px; background: var(--surface); border: 1px solid var(--line); }
  li.revoked { opacity: 0.6; }
  li p { font-size: 0.85rem; margin: 0; }
  .tag { margin-left: 8px; font-size: 0.72rem; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: var(--fill); color: var(--fg); }
  .confirm { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
</style>
