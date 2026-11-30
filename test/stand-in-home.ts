// A stand-in pane writes its session file into whatever --claude it is given. That directory is a
// temp one from the test. The account's own Claude home is never one of them.
import { realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve, sep } from "node:path";

export function accountClaudeDir(): string {
  return join(userInfo().homedir, ".claude");
}

function canonical(path: string): string {
  let out: string;
  try { out = realpathSync(path); }
  catch { out = resolve(path); }
  return out.length > 1 && out.endsWith(sep) ? out.slice(0, -1) : out;
}

// True when `dir` is the account home, its Claude directory, or anything inside that directory.
export function isAccountClaude(dir: string): boolean {
  const account = canonical(userInfo().homedir);
  const claude = canonical(accountClaudeDir());
  const asked = canonical(dir);
  return asked === account || asked === claude || asked.startsWith(`${claude}${sep}`);
}

export function assertStandInClaude(dir: string): void {
  if (isAccountClaude(dir)) throw new Error("a stand-in does not write into the account's Claude home");
}
