<script lang="ts">
  import { onMount } from "svelte";
  import { browserSupportsWebAuthn, startAuthentication } from "@simplewebauthn/browser";
  import { hubIdentityMatches } from "@morndo/domain";
  import { api, ApiError, explain } from "#lib/api.ts";
  import { stepUp } from "#lib/stepup.ts";
  import { checkHub, readPin, writePin, type HubCheck } from "#lib/hub.ts";
  import DawnScene from "#lib/DawnScene.svelte";
  import Fingerprint from "#lib/Fingerprint.svelte";
  import Phone from "#lib/phone/Phone.svelte";
  import Desktop from "#lib/desktop/Desktop.svelte";
  import LinkRequest from "#lib/LinkRequest.svelte";
  import MemberDevices from "#lib/MemberDevices.svelte";
  import type { Policy } from "#lib/SecurityChoices.svelte";
  type Me = { person?: { id: string; name: string }; endpoint: { name: string }; office: string; session: { verifiedAt: number }; policy: Policy; desktop?: boolean; engines?: boolean; updates?: boolean };

  type View =
    | { kind: "checking" }
    | { kind: "mismatch"; pinned: string; presented: string }
    | { kind: "locked"; paired: boolean }
    | { kind: "member"; office: string; name: string; verified: boolean }
    | { kind: "ready"; device: string; office: string; verifiedAt: number | null; policy: Policy; desktop: boolean; engines: boolean; updates: boolean }
    | { kind: "failed"; message: string };

  let view = $state<View>({ kind: "checking" });
  let hub: HubCheck | null = null;
  let checkingPasskey = $state(false);
  let entering = $state(false);
  // null until first opened. Closing only hides the part: a request that waits for approval goes on.
  let linking = $state<boolean | null>(null);
  let busy = $state(false);
  let error = $state<string | null>(null);
  // Desktop (the Slack-style client) from 900px; narrower screens get the phone: Chats, Today, Status, Board and Home.
  let wide = $state(typeof matchMedia === "function" && matchMedia("(min-width: 900px)").matches);
  onMount(() => {
    const mq = matchMedia("(min-width: 900px)");
    const on = () => (wide = mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  });

  function signedIn(me: Me): View {
    if (me.person?.id !== "owner" && me.person) {
      return { kind: "member", office: me.office, name: me.person.name, verified: me.session.verifiedAt > 0 };
    }
    return {
      kind: "ready", device: me.endpoint.name, office: me.office, verifiedAt: me.session.verifiedAt, policy: me.policy,
      desktop: me.desktop === true, engines: me.engines === true, updates: me.updates === true,
    };
  }

  async function verifyMember() {
    if (view.kind !== "member") return;
    busy = true;
    error = null;
    try {
      checkingPasskey = true;
      await stepUp();
      if (view.kind === "member") view = { ...view, verified: true };
    } catch (e) {
      error = explain(e);
    } finally {
      checkingPasskey = false;
      busy = false;
    }
  }

  async function leaveWorkspace() {
    busy = true;
    error = null;
    try {
      await api.post("/api/logout");
      view = { kind: "locked", paired: true };
    } catch (e) {
      error = explain(e);
    } finally {
      busy = false;
    }
  }

  async function load() {
    try {
      hub = await checkHub();
      const pin = readPin();
      if (pin && !hubIdentityMatches(pin.fingerprint, hub.fingerprint)) {
        view = { kind: "mismatch", pinned: pin.fingerprint, presented: hub.fingerprint };
        return;
      }
      const me = await api.get<Me>("/api/me").catch(e => {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      });
      view = me ? signedIn(me) : { kind: "locked", paired: pin !== null };
    } catch (e) {
      view = { kind: "failed", message: explain(e) };
    }
  }

  // The Updates link (updates §8.2, PR 6c part 2) follows /api/me's `updates`, as the Engines one follows `engines`:
  // never a probe of /api/updates, whose 404 on a hub without a fleet every page logged as a console error.

  async function unlock() {
    checkingPasskey = true;
    busy = true;
    error = null;
    try {
      const { flowId, options } = await api.post<{ flowId: string; options: Parameters<typeof startAuthentication>[0]["optionsJSON"] }>("/api/login/options");
      const response = await startAuthentication({ optionsJSON: options });
      await api.post<{ endpoint: { name: string } }>("/api/login/verify", { flowId, response });
      entering = true;
      const me = await api.get<Me>("/api/me");
      if (!readPin() && hub) writePin({ fingerprint: hub.fingerprint, device: me.endpoint.name, pairedAt: Date.now() });
      view = signedIn(me);
      linking = null;
    } catch (e) {
      error = explain(e);
    } finally {
      checkingPasskey = false;
      busy = false;
      entering = false;
    }
  }

  onMount(load);
</script>

{#if view.kind === "ready" && wide}
  <Desktop device={view.device} office={view.office} verifiedAt={view.verifiedAt} policy={view.policy} desktop={view.desktop} engines={view.engines} updates={view.updates} onSignedOut={() => (view = { kind: "locked", paired: true })} />
{:else if view.kind === "ready"}
  <Phone device={view.device} verifiedAt={view.verifiedAt} policy={view.policy} desktop={view.desktop} engines={view.engines} updates={view.updates} onSignedOut={() => (view = { kind: "locked", paired: true })} />
{:else if view.kind === "mismatch"}
  <main class="page">
    <div class="brand">
      <img src="/favicon.svg" alt="" width="56" height="56" />
      <div>
        <h1>Morndo</h1>
        <p class="muted">By morning, it's done.</p>
      </div>
    </div>

    <section class="stop" role="alert">
      <h2>The hub's identity changed</h2>
      <p>This device paired with a different hub. Someone may be pretending to be yours, or the hub was reinstalled. Don't unlock here.</p>
      <p class="muted">Pinned at pairing:</p>
      <Fingerprint value={view.pinned} />
      <p class="muted">This hub shows:</p>
      <Fingerprint value={view.presented} />
      <p>If you reinstalled the hub yourself, pair this device again with <code>morndo pair</code>.</p>
    </section>
  </main>
{:else}
  <DawnScene state={entering ? "in" : checkingPasskey ? "waiting" : "idle"}>
    {#if view.kind === "member"}
      <h1>{view.office}</h1>
      <p>Signed in as {view.name}.</p>
      <p>Use Morndo for Mac to open this workspace.</p>
      {#if error}<p class="error" role="alert">{error}</p>{/if}
      <div class="actions">
        {#if view.verified}
          <a class="btn" href="morndo://auth">Open Morndo for Mac</a>
        {:else}
          <button class="btn passkey" onclick={verifyMember} disabled={busy}>Verify with your passkey</button>
        {/if}
        <button class="btn quiet" onclick={leaveWorkspace} disabled={busy}>Sign out</button>
      </div>
      <MemberDevices onSignedOut={() => (view = { kind: "locked", paired: true })} />
    {:else}
      <h1>By morning, it's done.</h1>
      {#if view.kind === "checking"}
        <p>Checking the hub's identity…</p>
      {:else if view.kind === "failed"}
        <p class="error" role="alert">{view.message}</p>
        <div class="actions"><button class="btn" onclick={load}>Try again</button></div>
      {:else}
        <p>Unlock to see what your agents did overnight and what needs you.</p>
        {#if error}<p class="error" role="alert">{error}</p>{/if}
        {#if browserSupportsWebAuthn()}
          <div class="actions">
            <button class="btn passkey" onclick={unlock} disabled={busy}>{busy ? "Waiting for your passkey…" : "Unlock with passkey"}</button>
            <button class="btn quiet" aria-expanded={linking === true} onclick={() => (linking = !linking)}>Link a new device</button>
          </div>
        {:else}
          <p class="error">This browser can't use passkeys, so it can't unlock Morndo.</p>
        {/if}
        {#if linking !== null || !browserSupportsWebAuthn()}
          <div class="linking" hidden={browserSupportsWebAuthn() && !linking}>
            {#if !view.paired}
              <p>New device? Link it from a device that is signed in, or run <code>morndo pair</code> on your computer and scan its QR code.</p>
            {/if}
            {#if browserSupportsWebAuthn()}<LinkRequest />{/if}
          </div>
        {/if}
      {/if}
    {/if}
  </DawnScene>
{/if}

<style>
  .brand { display: flex; align-items: center; gap: 14px; padding-top: 12vh; }
  .brand img { border-radius: 14px; }
  .stop { display: grid; gap: 12px; padding: 16px; border-radius: 14px; border: 1px solid var(--danger); }
  .stop h2 { margin: 0; color: var(--danger-text); font-size: 1.2rem; }
</style>
