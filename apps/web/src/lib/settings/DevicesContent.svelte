<script lang="ts">
  import { onMount } from "svelte";
  import { goto } from "$app/navigation";
  import { api, explain } from "$lib/api.ts";
  import { withStepUp } from "$lib/stepup.ts";
  import { forgetWritten, signOutHere } from "$lib/signout.ts";
  import SecurityChoices, { type Policy } from "$lib/SecurityChoices.svelte";
  import AddDevice from "$lib/AddDevice.svelte";
  import PushToggle from "$lib/PushToggle.svelte";

  type Device = { id: string; name: string; pairedAt: number; lastSeenAt: number | null; revokedAt: number | null; current: boolean; approvedBy?: string | null; person?: { id: string; name: string } };
  let { embedded = false }: { embedded?: boolean } = $props();
  let devices = $state<Device[]>([]);
  let engines = $state(false);
  let confirming = $state<string | null>(null);
  let problem = $state<string | null>(null);
  let policy = $state<Policy | null>(null);
  const when = (t: number | null) => (t ? new Date(t).toLocaleString() : "never");

  async function load() {
    // A member has one web page, and it lists their own devices (ADR-0049): the owner's policy is refused to a member, so
    // a member goes to theirs. The three are asked together (the owner's page appears at once); only a `me` that names a
    // person other than the owner sends the member away, whatever else came back. A `me` with no person is the owner's
    // (H10: an older hub names none), and a failed /api/me only hides Engines.
    const [me, list, chosen] = await Promise.allSettled([
      api.get<{ engines?: boolean; person?: { id: string } }>("/api/me"),
      api.get<Device[]>("/api/devices"),
      api.get<{ policy: Policy }>("/api/policy"),
    ]);
    if (me.status === "fulfilled" && me.value.person && me.value.person.id !== "owner") { await goto("/"); return; }
    engines = me.status === "fulfilled" && me.value.engines === true;
    if (list.status === "fulfilled" && chosen.status === "fulfilled") { devices = list.value; policy = chosen.value.policy; return; }
    const e = list.status === "rejected" ? list.reason : (chosen as PromiseRejectedResult).reason;
    problem = explain(e);
    if (/signed out/i.test(problem)) await goto("/");
  }
  async function revoke(d: Device) {
    try {
      await withStepUp(() => api.post(`/api/devices/${d.id}/revoke`), () => {});   // another device: a fresh passkey check
      confirming = null;
      if (d.current) { await forgetWritten(); return goto("/"); }
      await load();
    } catch (e) { problem = explain(e); }
  }
  async function signOut() {
    try { await signOutHere(); } finally { await goto("/"); }
  }
  onMount(load);
</script>

{#snippet body()}
  {#if !embedded}
    <a class="back" href="/">‹ Agents</a>
    {#if engines}<a class="btn quiet" href="/engines">Engines: which AI does what</a>{/if}
  {/if}
  {#if policy}
    {#if embedded}<h2>Security</h2>{:else}<h1>Security</h1>{/if}
    <section class="sec"><SecurityChoices {policy} onChanged={p => (policy = p)} /></section>
  {/if}
  {#if embedded}<h2>Devices</h2>{:else}<h1>Devices</h1>{/if}
  <p class="muted">These devices can see your agents. Up to six at once for each person.</p>
  <section class="sec"><PushToggle /></section>
  <section class="sec"><AddDevice onAdded={load} /></section>
  <ul>
    {#each devices as d (d.id)}
      <li class:revoked={d.revokedAt}>
        <div>
          <strong>{d.name}</strong>{#if d.current}<span class="tag">this device</span>{/if}
          {#if d.person}<p class="muted whose">{d.person.name}'s device</p>{/if}
          <p class="muted">Paired {when(d.pairedAt)} · last seen {when(d.lastSeenAt)}{#if d.approvedBy} · approved by {d.approvedBy}{/if}</p>
          {#if d.revokedAt}<p class="muted">Revoked {when(d.revokedAt)}</p>{/if}
        </div>
        {#if !d.revokedAt}
          {#if confirming === d.id}
            <div class="confirm">
              <span>{d.current ? "Revoke and sign out here?" : d.person ? `Revoke ${d.name} (${d.person.name})?` : `Revoke ${d.name}?`}</span>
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
  {#if problem}<p class="error">{problem}</p>{/if}
  <button class="btn quiet" onclick={signOut}>Sign out</button>
{/snippet}

{#if embedded}
  <div class="devices">{@render body()}</div>
{:else}
  <main class="page">{@render body()}</main>
{/if}

<style>
  .devices { display: grid; gap: 20px; }
  .back { color: var(--accent); text-decoration: underline; font-weight: 600; }
  a.btn { justify-self: start; text-decoration: none; }
  .sec { display: grid; gap: 16px; padding: 14px; border-radius: 14px; background: var(--surface); border: 1px solid var(--line); }
  .sec :global(.field) { display: grid; gap: 4px; }
  .sec :global(.note) { margin: 0; font-size: 0.85rem; color: var(--muted); }
  .sec :global(.opt) { display: flex; gap: 10px; align-items: flex-start; padding: 4px 0; font-size: 0.95rem; }
  .sec :global(.opt input) { margin-top: 5px; accent-color: var(--accent); }
  .sec :global(.err) { color: var(--danger-text); margin: 4px 0 0; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
  li { display: grid; gap: 10px; padding: 14px; border-radius: 14px; background: var(--surface); border: 1px solid var(--line); }
  li.revoked { opacity: 0.6; }
  li p { font-size: 0.85rem; }
  .tag { margin-left: 8px; font-size: 0.72rem; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: var(--fill); color: var(--fg); }
  .confirm { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
</style>
