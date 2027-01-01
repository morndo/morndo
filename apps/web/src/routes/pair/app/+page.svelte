<script lang="ts">
  // The app's sign-in sheet. Morndo registered its PKCE challenge, its state and its name with the hub before it
  // opened this page (S8, H53), so the page's address carries only that flow, and the page sends the hub the flow and
  // nothing else: a challenge, a state or a name in its address is never read. The hub answers the device's name and its
  // state, and one passkey challenge per look; this page runs the prompt and opens the morndo:// callback itself. A
  // fetch cannot follow a redirect to a custom scheme.
  import { onMount } from "svelte";
  import DawnScene from "#lib/DawnScene.svelte";
  import { startAuthentication } from "@simplewebauthn/browser";
  import { api, ApiError, explain } from "#lib/api.ts";

  type Offered = { flowId: string; options: Parameters<typeof startAuthentication>[0]["optionsJSON"]; deviceName: string; state: string };

  const flow = new URLSearchParams(typeof location === "undefined" ? "" : location.search).get("flow") ?? "";
  let offered = $state<Offered | null>(null);
  // A verify spends its look's challenge, so a second try asks for a fresh one.
  let tried = false;
  let busy = $state(false);
  let signedIn = $state(false);
  let problem = $state("");
  // A 429 says when to try again; Sign in is off until then.
  let waiting = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;

  const look = () => api.get<Offered>(`/api/pair/app/options?${new URLSearchParams({ flow }).toString()}`);
  const words = (error: unknown) => error instanceof ApiError && error.code === "bad_flow"
    ? "This sign-in has ended: it lasts five minutes and signs in once. Start it again in Morndo."
    : explain(error);

  // The words for a failed ask, and the wait a 429 names. A failed ask never takes Sign in away.
  function failed(error: unknown) {
    problem = words(error);
    if (error instanceof ApiError && error.code === "rate_limited" && error.retryAfterMs !== null) {
      waiting = true;
      clearTimeout(timer);
      timer = setTimeout(() => { waiting = false; }, Math.max(1, error.retryAfterMs));
    }
  }

  onMount(() => {
    look().then(answer => { offered = answer; }, failed);
    return () => clearTimeout(timer);
  });

  // The app registered the state, and the hub's answer carries it back; before that answer there is none to give, and
  // the callback says only that it was cancelled.
  function cancel() {
    location.assign(offered ? `morndo://auth?error=cancelled&state=${encodeURIComponent(offered.state)}` : "morndo://auth?error=cancelled");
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
      signedIn = true;
      location.assign(done.callback);
    } catch (error) {
      signedIn = false;
      failed(error);
    } finally {
      busy = false;
    }
  }
</script>

<DawnScene question state={signedIn ? "in" : busy ? "waiting" : "idle"}>
  {#if offered}
    <h1>Sign in Morndo on {offered.deviceName}?</h1>
    <p class="muted">Morndo asks for the passkey on this device. A password is never enough.</p>
  {:else if !problem}
    <p class="muted">Asking the hub for this sign-in…</p>
  {/if}
  {#if problem}<p class="error" role="alert">{problem}</p>{/if}
  <div class="actions">
    <button class="btn passkey" onclick={signIn} disabled={busy || waiting}>{busy ? "Waiting for your passkey…" : "Sign in"}</button>
    <button class="btn quiet" onclick={cancel} disabled={busy}>Cancel</button>
  </div>
</DawnScene>
