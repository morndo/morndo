// A stand-in for SvelteKit's $app/navigation in the browser tests (harness.ts): Phone.svelte and the lanes call goto,
// which only SvelteKit's router provides. A plain goto records where the app asked to go and goes nowhere. A shallow
// one writes the history entry the way Kit 3.7.0 does (update_state in client.js): a new object with the router's
// data under "sveltekit:metadata", the state in it as text, nothing kept of the entry before. It takes effect after
// an await, not at once, as Kit's does. The initial entry is numbered at start, as Kit's start() does.
import { page, entryOf, type PageState } from "./app-state.stub.svelte.ts";

type Options = { shallow?: boolean; replace?: boolean; persistState?: boolean; state?: PageState };

export function beforeNavigate(_fn: (nav: { type: string; cancel: () => void }) => void): void {}

let index = 0;

function entry(state: PageState, persistState: boolean) {
  return { "sveltekit:metadata": { historyIndex: index, navigationIndex: 0, pageUrl: page.url.href, state: JSON.stringify(state), persistState, resetIndex: 0 } };
}

if (typeof history !== "undefined" && typeof history.replaceState === "function") {
  // Kit's start() leaves an entry that already has its number alone, so a reload keeps it.
  const current = entryOf(history.state);
  if (current) index = current.historyIndex;
  else history.replaceState(entry({}, false), "", location.href);
}

export async function goto(url: string | URL, o: Options = {}): Promise<void> {
  if (!o.shallow) {
    const g = globalThis as unknown as { __goto?: string[] };
    (g.__goto ??= []).push(String(url));
    return;
  }
  const to = new URL(url, document.baseURI);
  await Promise.resolve();                                                      // Kit resolves the route first
  if (!o.replace) index += 1;
  const state = JSON.parse(JSON.stringify(o.state ?? {})) as PageState;
  history[o.replace ? "replaceState" : "pushState"](entry(state, o.persistState ?? false), "", to);
  page.state = state;
}
