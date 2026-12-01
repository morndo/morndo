<script lang="ts">
  import { onMount } from "svelte";
  import { goto } from "$app/navigation";
  import { browserSupportsWebAuthn, startRegistration } from "@simplewebauthn/browser";
  import { hubIdentityMatches } from "@morndo/domain";
  import { api, ApiError, explain } from "$lib/api.ts";
  import { checkHub, writePin, type HubCheck } from "$lib/hub.ts";
  import Fingerprint from "$lib/Fingerprint.svelte";
  import CodeInput from "$lib/CodeInput.svelte";

  let token = $state("");
  let expected = $state("");
  let hub = $state<HubCheck | null>(null);
  let name = $state(guessName());
  let problem = $state<string | null>(null);
  let busy = $state(false);
  // A token from "Add a device" on a signed-in device (ADR-0008 phase E) needs the code that device shows, typed here
  // before the passkey (amendment 11); a wrong one ends the link. One from the console or a Link request needs none.
  let needsCode = $state(false);
  let typed = $state("");
  let invitation = $state<{ workspaceName: string; personName: string } | null>(null);
  // The console's invitation link says it is one (`i=1`), so even a link the hub refuses is answered in an invitee's words.
  let invited = $state(false);
  let loadAttempt = 0;

  function guessName() {
    const ua = navigator.userAgent;
    if (/iPhone/.test(ua)) return "iPhone";
    if (/iPad/.test(ua)) return "iPad";
    if (/Android/.test(ua)) return "Android phone";
    if (/Macintosh/.test(ua)) return "Mac";
    return "Browser";
  }

  // A new link opened in this same tab changes only the fragment: it starts over (no reload happens).
  onMount(() => {
    void load();
    const again = () => { if (location.hash) void load(); };
    addEventListener("hashchange", again);
    return () => removeEventListener("hashchange", again);
  });

  async function load() {
    const attempt = ++loadAttempt;
    problem = null; hub = null; needsCode = false; typed = ""; invitation = null;
    // The code travels in the fragment, which browsers never send to a server. Take it out of the address bar at once.
    const params = new URLSearchParams(location.hash.slice(1));
    token = params.get("t") ?? "";
    expected = params.get("f") ?? "";
    invited = params.get("i") === "1";
    history.replaceState(null, "", "/pair");
    if (!token || !/^[0-9a-f]{64}$/i.test(expected)) {
      problem = "This link is incomplete. If someone invited you, ask them for a new link. To link your own device, make a new one: Add a device on a signed-in device, or `morndo pair` on your computer.";
      return;
    }
    try {
      const checked = await checkHub();
      if (attempt !== loadAttempt) return;
      if (!hubIdentityMatches(expected, checked.fingerprint)) {
        problem = "The hub that answered isn't the one that made this QR code. Don't pair here.";
        return;
      }
      const info = await api.post<{ needsCode: boolean; invitation?: NonNullable<typeof invitation> }>("/api/pair/check", { token });
      if (attempt !== loadAttempt) return;
      needsCode = info.needsCode;
      invitation = info.invitation ?? null;
      hub = checked;
    } catch (e) {
      if (attempt !== loadAttempt) return;
      problem = explain(e, { invitation: invited });
      hub = null;
    }
  }

  async function pair() {
    const pairedHub = hub;
    if (!pairedHub) return;
    const attempt = loadAttempt;
    busy = true;
    problem = null;
    try {
      const { flowId, options } = await api.post<{ flowId: string; options: Parameters<typeof startRegistration>[0]["optionsJSON"] }>(
        "/api/pair/options", { token, name, ...(needsCode ? { code: typed } : {}) });
      if (attempt !== loadAttempt) return;
      const response = await startRegistration({ optionsJSON: options });
      if (attempt !== loadAttempt) return;
      const r = await api.post<{ endpoint: { name: string } }>("/api/pair/verify", { flowId, response });
      writePin({ fingerprint: pairedHub.fingerprint, device: r.endpoint.name, pairedAt: Date.now() });
      token = "";
      await goto("/", { replaceState: true });
    } catch (e) {
      if (attempt !== loadAttempt) return;
      problem = explain(e, { invitation: invited || invitation !== null });
      if (e instanceof ApiError && (e.code === "wrong_code" || e.code === "expired" || e.code === "used")) hub = null;   // this link is over
    } finally {
      busy = false;
    }
  }
</script>

<main class="page">
  <h1>Pair this device</h1>
  {#if hub}
    {#if invitation}
      <p>Join <strong>{invitation.workspaceName}</strong> as <strong>{invitation.personName}</strong>.</p>
      <p>Check that this hub identity matches the one from the workspace owner.</p>
    {:else}
      <p>Check that your terminal or your other device shows this hub identity. Every group must match.</p>
    {/if}
    <Fingerprint value={hub.fingerprint} />
    {#if invitation}
      <CodeInput label="Code the owner gave you" bind:value={typed} disabled={busy}
        warning="Enter the six-digit code you got separately from the workspace owner." />
    {:else if needsCode}
      <CodeInput label="Code shown on your signed-in device" bind:value={typed} disabled={busy}
        warning="Type the code from the signed-in device you're holding. If someone sent you a code or a QR, stop." />
    {/if}
    {#if hub.signature === "unsupported"}
      <p class="muted">This browser can't check the hub's signature, so only the hub identity above was compared.</p>
    {/if}
    <label class="field">
      <span>Device name</span>
      <input id="device-name" bind:value={name} maxlength="40" autocomplete="off" />
    </label>
    {#if browserSupportsWebAuthn()}
      <button class="btn" onclick={pair} disabled={busy || !name.trim() || (needsCode && typed.length !== 6)}>
        {busy ? "Waiting for your passkey…" : "Create passkey and pair"}
      </button>
      <p class="muted">Face ID, Touch ID or your device PIN protects the passkey. Morndo never sees a password.</p>
    {:else}
      <p class="error">This browser can't use passkeys, so it can't be paired.</p>
    {/if}
  {:else if !problem}
    <p class="muted">Checking the hub's identity…</p>
  {/if}
  {#if problem}<p class="error" role="alert">{problem}</p>{/if}
</main>

<style>
  .field { display: grid; gap: 6px; }
  .field span { font-size: 0.85rem; color: var(--muted); }
  input {
    font: inherit; min-height: 48px; padding: 0 14px; border-radius: 12px;
    border: 1px solid var(--line); background: var(--surface); color: var(--fg);
  }
</style>
