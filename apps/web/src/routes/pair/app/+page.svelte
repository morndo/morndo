<script lang="ts">
  // The Mac app's sign-in sheet. The hub issues one challenge; this page runs the passkey prompt and opens the
  // morndo:// callback itself. A fetch cannot follow a redirect to a custom scheme.
  import { startAuthentication } from "@simplewebauthn/browser";
  import { api, explain } from "$lib/api.ts";

  const params = new URLSearchParams(typeof location === "undefined" ? "" : location.search);
  const device = params.get("device")?.trim() || "this Mac";
  const returned = params.get("state") ?? "";
  let busy = $state(false);
  let problem = $state("");

  function cancel() {
    location.assign(`morndo://auth?error=cancelled&state=${encodeURIComponent(returned)}`);
  }

  async function signIn() {
    busy = true;
    problem = "";
    try {
      const offered = await api.get<{ flowId: string; options: Parameters<typeof startAuthentication>[0]["optionsJSON"] }>(
        `/api/pair/app/options?${params.toString()}`,
      );
      const response = await startAuthentication({ optionsJSON: offered.options });
      const done = await api.post<{ callback: string }>("/api/pair/app/verify", { flowId: offered.flowId, response });
      location.assign(done.callback);
    } catch (error) {
      problem = explain(error);
    } finally {
      busy = false;
    }
  }
</script>

<main class="page">
  <h1>Sign in Morndo for Mac on {device}?</h1>
  <p class="muted">Morndo asks for the passkey on this device. A password is never enough.</p>
  <button class="btn" onclick={signIn} disabled={busy}>{busy ? "Waiting for your passkey…" : "Sign in"}</button>
  <button class="btn quiet" onclick={cancel} disabled={busy}>Cancel</button>
  {#if problem}<p class="error" role="alert">{problem}</p>{/if}
</main>
