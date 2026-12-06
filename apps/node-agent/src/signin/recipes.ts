import type { SignInRuntime } from "@morndo/domain";

// The CLIs a node can sign in. Codex is the ChatGPT device login; it is not a sign-in card.
export type LoginRuntime = SignInRuntime | "codex";

export type Recipe = {
  argv: (bins: { claude: string; cursor: string; codex?: string | null }) => readonly string[];
  link: RegExp;
  codePrompt: RegExp | null;
  // A code the CLI prints for the person to type on the page. Null when the page shows the code instead.
  userCode: RegExp | null;
  extraEnv: (home: string, accountDir: string | null) => Record<string, string>;
};

const UNSET = [
  "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
  "CURSOR_API_KEY", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR",
] as const;

export function sessionCommand(
  home: string,
  bin: string,
  args: readonly string[],
  extra: Record<string, string>,
): readonly string[] {
  const out = ["env", ...UNSET.flatMap(u => ["-u", u]), `HOME=${home}`];
  for (const [k, v] of Object.entries(extra)) out.push(`${k}=${v}`);
  out.push(bin, ...args);
  return out;
}

export const RECIPES: Record<SignInRuntime, Recipe> = {
  claude: {
    argv: bins => [bins.claude, "auth", "login", "--claudeai"],
    link: /https:\/\/[^\s]+\/oauth\/authorize\?[^\s]*/,
    codePrompt: /Paste code here/i,
    userCode: null,
    extraEnv: (_home, claudeConfigDir) => (claudeConfigDir ? { CLAUDE_CONFIG_DIR: claudeConfigDir } : {}),
  },
  cursor: {
    argv: bins => [bins.cursor, "login"],
    link: /https:\/\/(?:www\.)?cursor\.com\/loginDeepControl\?[^\s]*/,
    codePrompt: null,
    userCode: null,
    extraEnv: () => ({ NO_OPEN_BROWSER: "1" }),
  },
};

// `codex login --device-auth` (developers.openai.com/codex/auth, "Login on headless devices"): the CLI prints the
// verification page and a one-time code, then finishes once that code is entered on the page. The login is auth.json
// under CODEX_HOME, which is ~/.codex unless this sets it. The code line matches the CLI's own prompt, ANSI included
// or not: "Enter this one-time code (expires in 15 minutes)" and the code on the next line.
const CODEX: Recipe = {
  argv: bins => (bins.codex ? [bins.codex, "login", "--device-auth"] : []),
  link: /https:\/\/auth\.openai\.com\/codex\/device(?:\?[^\s]*)?/,
  codePrompt: null,
  userCode: /one-time code[^\n]*\n+\s*([A-Za-z0-9-]{4,64})/i,
  extraEnv: (_home, dir) => (dir ? { CODEX_HOME: dir } : {}),
};

export function recipeFor(runtime: string): Recipe | undefined {
  if (runtime === "claude" || runtime === "cursor") return RECIPES[runtime];
  if (runtime === "codex") return CODEX;
  return undefined;
}
