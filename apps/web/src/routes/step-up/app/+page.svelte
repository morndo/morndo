<script lang="ts">
  // Step-up for the Mac app. The session that asked already has a flow. This page runs that passkey prompt and
  // opens morndo://step-up itself.
  import { startAuthentication } from "@simplewebauthn/browser";
  import { api, explain } from "$lib/api.ts";

  const params = new URLSearchParams(typeof location === "undefined" ? "" : location.search);
  const flow = params.get("flow") ?? "";
  const returned = params.get("state") ?? "";
  let busy = $state(false);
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
      location.assign(done.callback);
    } catch (error) {
      problem = explain(error);
    } finally {
      busy = false;
    }
  }
</script>

<main class="page">
  <h1>Confirm it's you for Morndo for Mac?</h1>
  <p class="muted">A command on the Mac needs a fresh passkey check. Face ID, Touch ID or a device PIN.</p>
  <button class="btn" onclick={confirm} disabled={busy}>{busy ? "Waiting for your passkey…" : "Confirm"}</button>
  <button class="btn quiet" onclick={cancel} disabled={busy}>Cancel</button>
  {#if problem}<p class="error" role="alert">{problem}</p>{/if}
</main>
