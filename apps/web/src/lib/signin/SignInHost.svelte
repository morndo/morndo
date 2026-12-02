<script lang="ts">
  // One per layout (desktop, phone). Holds the sheet that decision cards open, so it outlives the card.
  import SignInSheet from "./SignInSheet.svelte";
  import { signInHost } from "./host.svelte.ts";
</script>

<SignInSheet target={signInHost.target} bind:open={signInHost.open} onClosed={() => { signInHost.target = null; }} />
