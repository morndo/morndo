// The sign-in sheet's life does not depend on the card that asked for it: a card calls `openSignInSheet(target)`, and
// the one SignInHost per layout shows the sheet until the person closes it, even after the hub resolves the decision
// and the card leaves the open list.
import type { SignInTarget } from "./api.ts";

export const signInHost = $state<{ target: SignInTarget | null; open: boolean }>({ target: null, open: false });

export function openSignInSheet(target: SignInTarget): void {
  signInHost.target = target;
  signInHost.open = true;
}
