// A stand-in for SvelteKit's $app/state in the browser tests (harness.ts), reactive the way the real one is: Phone
// derives the open brief and the open chat from page.state, so a popstate that swaps it must re-run them. Kit 3.7.0
// keeps the shallow-routing state as text in "sveltekit:metadata" on every entry it numbered. After a reload it gives
// page.state back only for an entry written with persistState. An entry pushed outside the router (a raw
// history.pushState) carries none, and its popstate leaves page.state alone (review round 1, finding 3).
export type PageState = { brief?: string; chat?: string; screen?: boolean; openedSessionLane?: boolean };
type Entry = { historyIndex: number; state: string; persistState: boolean };

export function entryOf(state: unknown): Entry | null {
  if (!state || typeof state !== "object") return null;
  return (state as { "sveltekit:metadata"?: Entry })["sveltekit:metadata"] ?? null;
}

const first = typeof history === "undefined" ? null : entryOf(history.state);
export const page = $state({
  state: (first?.persistState ? JSON.parse(first.state) : {}) as PageState,
  url: new URL("http://localhost/"),
});

if (typeof addEventListener === "function") {
  addEventListener("popstate", async event => {
    const entry = entryOf((event as PopStateEvent).state);
    if (!entry) return;                                                         // a raw entry: Kit's else branch
    await Promise.resolve();                                                    // Kit resolves the route first
    page.state = JSON.parse(entry.state) as PageState;
  });
}
