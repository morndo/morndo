<script lang="ts">
  // The Mac app's sign-in sheet. The Mac registered its PKCE challenge, its state and its name with the hub before it
  // opened this page (S8, H53), so the page's address carries only that flow, and the page sends the hub the flow and
  // nothing else: a challenge, a state or a name in its address is never read. The hub answers the Mac's name and its
  // state, and one passkey challenge per look; this page runs the prompt and opens the morndo:// callback itself. A
  // fetch cannot follow a redirect to a custom scheme.
  import { onMount } from "svelte";
  import { startAuthentication } from "@simplewebauthn/browser";
  import { api, ApiError, explain } from "$lib/api.ts";

  type Offered = { flowId: string; options: Parameters<typeof startAuthentication>[0]["optionsJSON"]; deviceName: string; state: string };

  const flow = new URLSearchParams(typeof location === "undefined" ? "" : location.search).get("flow") ?? "";
  let offered = $state<Offered | null>(null);
  // A verify spends its look's challenge, so a second try asks for a fresh one.
  let tried = false;
  let busy = $state(false);
  let problem = $state("");

  const look = () => api.get<Offered>(`/api/pair/app/options?${new URLSearchParams({ flow }).toString()}`);
  const words = (error: unknown) => error instanceof ApiError && error.code === "bad_flow"
    ? "This sign-in has ended: it lasts five minutes and signs in once. Start it again from the Mac."
    : explain(error);

  onMount(() => {
    look().then(answer => { offered = answer; }, error => { problem = words(error); });
  });

  function cancel() {
    location.assign(`morndo://auth?error=cancelled&state=${encodeURIComponent(offered?.state ?? "")}`);
  }

  async function signIn() {
    busy = true;
    problem = "";
    try {
      const current = offered && !tried ? offered : await look();
      offered = current;
      tried = true;
      const response = await startAuthentication({ optionsJSON: current.options });
      const done = await api.post<{ callback: string }>("/api/pair/app/verify", { flowId: current.flowId, response });
      location.assign(done.callback);
    } catch (error) {
      problem = words(error);
    } finally {
      busy = false;
    }
  }
</script>

<main class="page">
  {#if offered}
    <h1>Sign in Morndo for Mac on {offered.deviceName}?</h1>
    <p class="muted">Morndo asks for the passkey on this device. A password is never enough.</p>
    <button class="btn" onclick={signIn} disabled={busy}>{busy ? "Waiting for your passkey…" : "Sign in"}</button>
  {:else if !problem}
    <p class="muted">Asking the hub for this sign-in…</p>
  {/if}
  <button class="btn quiet" onclick={cancel} disabled={busy}>Cancel</button>
  {#if problem}<p class="error" role="alert">{problem}</p>{/if}
</main>
