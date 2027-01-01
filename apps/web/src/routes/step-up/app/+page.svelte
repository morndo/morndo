<script lang="ts">
  // Step-up for Morndo. The session that asked already has a flow. This page runs that passkey prompt and
  // opens morndo://step-up itself.
  import DawnScene from "#lib/DawnScene.svelte";
  import { startAuthentication } from "@simplewebauthn/browser";
  import { api, explain } from "#lib/api.ts";

  const params = new URLSearchParams(typeof location === "undefined" ? "" : location.search);
  const flow = params.get("flow") ?? "";
  const returned = params.get("state") ?? "";
  let busy = $state(false);
  let signedIn = $state(false);
  let problem = $state("");

  function cancel() {
    location.assign(`morndo://step-up?error=cancelled&state=${encodeURIComponent(returned)}`);
  }

  async function confirm() {
    busy = true;
    problem = "";
    try {
      const offered = await api.get<{ flowId: string; options: Parameters<typeof startAuthentication>[0]["optionsJSON"] }>(
        `/api/pair/app/step-up/options?flow=${encodeURIComponent(flow)}`,
      );
      const response = await startAuthentication({ optionsJSON: offered.options });
      const done = await api.post<{ callback: string }>("/api/pair/app/step-up/verify", { flow, response });
      signedIn = true;
      location.assign(done.callback);
    } catch (error) {
      signedIn = false;
      problem = explain(error);
    } finally {
      busy = false;
    }
  }
</script>

<DawnScene question state={signedIn ? "in" : busy ? "waiting" : "idle"}>
  <h1>Confirm it's you for Morndo?</h1>
  <p class="muted">Your last press in Morndo needs a fresh passkey check. Face ID, Touch ID or a device PIN.</p>
  {#if problem}<p class="error" role="alert">{problem}</p>{/if}
  <div class="actions">
    <button class="btn passkey" onclick={confirm} disabled={busy}>{busy ? "Waiting for your passkey…" : "Confirm"}</button>
    <button class="btn quiet" onclick={cancel} disabled={busy}>Cancel</button>
  </div>
</DawnScene>
