<script lang="ts">
  import type { Snippet } from "svelte";

  let { state = "idle", question = false, children }: {
    state?: "idle" | "waiting" | "in";
    question?: boolean;
    children: Snippet;
  } = $props();

  function greeting(hour: number) {
    if (hour < 12) return "Good morning.";
    if (hour < 18) return "Good afternoon.";
    return "Good evening.";
  }
</script>

<main data-dawn={state} class={{ question }}>
  <div class="scene" aria-hidden="true">
    <img alt="" src="/dawn/09-seaport-960.webp"
      srcset="/dawn/09-seaport-960.webp 960w, /dawn/09-seaport-1536.webp 1536w"
      sizes="(min-width: 820px) 1536px, 960px" />
    <div class="sun"></div>
    <div class="veil"></div>
  </div>
  <div class="words" inert={state === "in"}>
    <svg aria-hidden="true" width="30" height="30" viewBox="0 0 48 48" fill="#f2dc8a">
      <path fill-rule="evenodd" d="M0 0H48V48H0Z M8 26A16 16 0 0 1 40 26A16 16 0 0 1 8 26Z M8 27H40V33H8Z" />
    </svg>
    {@render children()}
  </div>
  {#if state === "in"}
    <div class="hello" role="status">{greeting(new Date().getHours())}</div>
  {/if}
  <div class="caption">Seaport at sunrise</div>
</main>

<style>
  @font-face {
    font-family: Newsreader;
    src: url(/dawn/newsreader.woff2) format("woff2");
    font-weight: 200 800;
    font-display: swap;
  }
  @font-face {
    font-family: "Schibsted Grotesk";
    src: url(/dawn/schibsted-grotesk.woff2) format("woff2");
    font-weight: 400 900;
    font-display: swap;
  }
  main {
    --art-wait: #1e2b29;
    --rise: cubic-bezier(.2,.7,.2,1);
    --inset: 26px;
    position: relative; isolation: isolate; display: flex; align-items: end;
    box-sizing: border-box; min-height: 100svh; min-height: 100dvh;
    padding: max(44px, env(safe-area-inset-top)) var(--inset) max(44px, env(safe-area-inset-bottom));
    background: #111; color: white; font: 1rem/1.5 "Schibsted Grotesk", sans-serif;
    overflow-wrap: anywhere; -webkit-font-smoothing: antialiased;
    /* The scene is dark whatever the system says, so what sits in it takes dark colours. */
    color-scheme: dark;
    --fg: white; --muted: #c4c4c4; --danger: #f46974; --danger-text: #ffbf9d; --surface: #222; --fill: #333;
    --line: #2c2f36; --edge: #979ba4;
  }
  .scene {
    position: absolute; z-index: -1; overflow: hidden; inset: 0 0 auto;
    height: min(100%, 76svh); background: var(--art-wait);
  }
  img, .veil { position: absolute; inset: 0; width: 100%; height: 100%; }
  img { object-fit: cover; transform-origin: 49% 66%; transition: filter 1.1s; }
  .scene::after {
    content: ""; position: absolute; inset: 0;
    background: radial-gradient(circle at 48% 66%, #ff803f 0, transparent 13%);
    mix-blend-mode: color; opacity: .6;
  }
  .sun {
    position: absolute; width: 340px; aspect-ratio: 1; left: 47.5%; top: 66.4%; translate: -50% -50%;
    mix-blend-mode: screen;
    background: radial-gradient(circle, rgb(255 122 42 / .34), rgb(255 95 32 / .12) 38%, transparent 70%);
    transition: scale 1.1s var(--rise);
  }
  .veil {
    background: linear-gradient(#1117, transparent 19%, transparent 59%, rgb(17 17 17 / .72) 81%, #111 99%);
  }
  .words {
    width: 100%; min-width: 0; display: flex; flex-direction: column;
    transition: opacity .7s;
  }
  @media (max-width: 819px) {
    .words { position: relative; }
    .words::before {
      content: ""; position: absolute; z-index: -1; inset: -76px calc(-1 * var(--inset)) 0;
      background: linear-gradient(transparent, #1116 25%, #111a 42%, transparent);
    }
  }
  .words > svg { margin-bottom: 18px; }
  .words :global(h1), .hello {
    margin: 0; font: 400 clamp(2.125rem, 1.1rem + 6.7vw, 2.75rem)/1.06 Newsreader, Georgia, serif;
    letter-spacing: -.6px; text-wrap: balance;
  }
  .question :global(h1) { font-size: 2.25rem; line-height: 1.12; }
  .words > :global(p), .words > :global(.linking > p) { color: #c4c4c4; margin: 12px 0 0; text-wrap: pretty; }
  .words :global(.error) {
    align-self: flex-start;
    background: rgb(17 17 17 / .86); color: #ffbf9d; padding: 6px 10px; border-radius: 10px; corner-shape: squircle;
  }
  .words :global(.error)::before {
    content: ""; display: inline-block; vertical-align: .1em; margin-right: 8px;
    width: 8px; height: 8px; border-radius: 50%; background: currentColor;
  }
  .words :global(.actions) { display: flex; flex-direction: column; margin-top: 26px; gap: 6px; }
  .words :global(.btn) {
    max-width: 100%; overflow-wrap: anywhere;
    display: flex; justify-content: center; align-items: center; gap: 10px; cursor: pointer;
    min-height: 54px; padding: 8px 14px; border-radius: 27px;
    font: 600 1.0625rem/1.25 "Schibsted Grotesk", sans-serif;
    text-align: center; text-decoration: none;
  }
  .words :global(.btn:not(.danger)) { border: 0; background: #f5f5f5; color: #111; }
  /* A dangerous button must not pass for the primary one: no ground, danger text and edge. */
  .words :global(.btn.danger) { background: transparent; color: var(--danger-text); border: 1px solid var(--danger); }
  .words :global(.btn.quiet) { background: transparent; color: #c4c4c4; font-weight: 500; min-height: 46px; }
  .words :global(.btn:not(.danger):hover:enabled) { background: white; }
  .words :global(.btn.quiet:hover:enabled) { background: #ffffff19; color: white; }
  /* Inside a box a quiet button is one control among others, and its edge is what says it is one. */
  .words :global(section .btn.quiet) { border: 1px solid var(--edge); }
  .words :global(:focus-visible) { outline: 3px solid #f2dc8a; outline-offset: 3px; }
  .words :global(.btn:disabled) { cursor: default; opacity: .8; }
  .words :global(.btn.quiet:disabled) { opacity: .55; }
  .words :global(.passkey)::before {
    content: ""; flex: 0 0 20px; height: 20px;
    background: center / contain no-repeat url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' stroke='%23111' fill='none' stroke-width='1.7' stroke-linecap='round'%3E%3Ccircle cx='8' cy='9' r='4.2'/%3E%3Cpath d='M11.4 11.6 20 20m-3.2-3.2 2.4-2.4'/%3E%3C/svg%3E");
  }
  .words :global(section) { max-width: 100%; padding: 14px; background: #111d; border-radius: 16px; corner-shape: squircle; }
  .words > :global(section), .words > :global(.linking > section) { margin-top: 20px; min-width: 0; }
  .hello { position: absolute; left: var(--inset); right: var(--inset); bottom: min(150px, 18vh); }
  [data-dawn=in] .words { opacity: 0; }
  [data-dawn=in] img { filter: brightness(1.25) saturate(1.1) hue-rotate(-6deg); }
  .caption { display: none; }
  @media (max-width: 819px) and (max-height: 720px) {
    .scene { height: 68svh; }
  }
  @media (min-width: 820px) {
    main { --inset: 64px; padding-block: 64px; }
    .scene { height: 100%; }
    .sun { width: 640px; left: 49%; }
    .veil {
      background: linear-gradient(90deg, #111b 0, rgb(17 17 17 / .52) 34%, transparent 58%),
                  linear-gradient(0deg, rgb(17 17 17 / .58), transparent 46%);
    }
    .words { width: min(100%, max(430px, 27rem)); }
    .words > :global(p) { max-width: min(100%, 38vw); }
    .words :global(h1), .hello { font-size: 4rem; letter-spacing: -1.2px; }
    .question :global(h1) { font-size: 2.75rem; }
    .words :global(.actions) { flex-direction: row; flex-wrap: wrap; gap: 8px; }
    .words :global(.btn) { padding-inline: 26px; min-height: 52px; }
    .words :global(.btn.quiet) { padding-inline: 8px; min-height: 52px; }
    .hello { bottom: 120px; }
    .caption { display: block; position: absolute; right: 28px; bottom: 24px; font: italic 400 .8125rem Newsreader, serif; color: #fffa; }
  }
  @media (prefers-reduced-motion: no-preference) {
    img { animation: drift 48s ease-in-out infinite alternate; }
    .sun { animation: breathe 7s ease-in-out infinite; }
    [data-dawn=waiting] .sun { animation-duration: 1.9s; scale: 1.25; }
    [data-dawn=in] .sun { scale: 2.6; }
    .words > :global(*) { animation: rise .9s var(--rise) backwards; }
    .words > :global(:nth-child(2)) { animation-delay: .09s; }
    .words > :global(:nth-child(3)) { animation-delay: .18s; }
    .words > :global(:nth-child(4)) { animation-delay: .27s; }
    .hello { animation: fade .7s; }
  }
  @keyframes drift { from { transform: scale(1.02); } to { transform: scale(1.1); } }
  @keyframes breathe {
    0%, 100% { opacity: .55; transform: scale(.94); }
    50% { opacity: 1; transform: scale(1.06); }
  }
  @keyframes rise { from { opacity: 0; transform: translateY(16px); } }
  @keyframes fade { from { opacity: 0; } }
</style>
