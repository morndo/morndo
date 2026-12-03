import { SIGNIN_ACCOUNT, problemWords, type SignInRuntime } from "@morndo/domain";
import type { AccountRow } from "@morndo/protocol";

const RUNTIME_WORD: Record<SignInRuntime, string> = { claude: "Claude", cursor: "Cursor" };

export function sheetTitle(node: string, runtime: SignInRuntime, account: string, create: boolean): string {
  const word = RUNTIME_WORD[runtime];
  if (create) return `Sign in: add ${word} ${account} on ${node}`;
  if (runtime === "cursor") return `Sign in: ${word} on ${node}`;
  return account === "main" ? `Sign in: ${word} (main) on ${node}` : `Sign in: ${word} ${account} on ${node}`;
}

export { problemWords };

export function accountStateWords(row: AccountRow): string {
  if (row.retired) return "Retired";
  if (row.signedIn === "ok") return "Signed in";
  if (row.signedIn === "missing") return "Signed out";
  return "Unknown";
}

export function badAccountName(name: string): string | null {
  if (name !== "main" && SIGNIN_ACCOUNT.test(name)) return null;
  return "Use lowercase letters, digits, dashes and underscores; 1–31 characters, not main.";
}
