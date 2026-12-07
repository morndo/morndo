import type { AccountItem, AccountsView, UsageView } from "@morndo/cockpit-api";

type Login = Omit<AccountItem, "lanes" | "meters" | "state"> & { state?: AccountItem["state"] };

// Keep the meter data in usage.json. Each module only has the logins whose usage rows it serves.
const logins: ReadonlyArray<readonly [usageName: string, login: Login]> = [
  ["Claude Max", {
    id: "finch-bay/claude/paper-kite", kind: "claude", provider: "Anthropic", name: "paper-kite", node: "finch-bay",
    email: "kite@example.com", org: "Paper Workshop", plan: "Max", sameAs: ["kite-bay/claude/spare-kite"],
  }],
  ["Claude Archive", {
    id: "kite-bay/claude/archive-kit", kind: "claude", provider: "Anthropic", name: "archive-kit", node: "kite-bay",
    email: "archive@example.com", org: null, plan: "Pro", state: "retired", sameAs: [],
  }],
  ["Claude Field", {
    id: "kite-bay/claude/field-kit", kind: "claude", provider: "Anthropic", name: "field-kit", node: "kite-bay",
    email: "field@example.com", org: null, plan: "Pro", state: "signedOut", sameAs: [],
  }],
  ["Claude Max spare", {
    id: "kite-bay/claude/spare-kite", kind: "claude", provider: "Anthropic", name: "spare-kite", node: "kite-bay",
    email: "kite@example.com", org: "Paper Workshop", plan: "Max", sameAs: ["finch-bay/claude/paper-kite"],
  }],
  ["ChatGPT Pro · Codex", {
    id: "finch-bay/codex/thread-kit", kind: "codex", provider: "OpenAI", name: "thread-kit", node: "finch-bay",
    email: "thread@example.com", org: null, plan: "Pro", sameAs: [],
  }],
  ["Cursor Pro", {
    id: "kite-bay/cursor/quill-kit", kind: "cursor", provider: "Cursor", name: "quill-kit", node: "kite-bay",
    email: "quill@example.com", org: null, plan: "Pro", sameAs: [],
  }],
  ["Anthropic API", {
    id: "finch-bay/apiKey/spare-budget", kind: "apiKey", provider: "Anthropic", name: "spare-budget", node: "finch-bay",
    email: null, org: null, plan: null, hint: "2222", sameAs: [],
  }],
  ["OpenAI API", {
    id: "kite-bay/apiKey/quill-budget", kind: "apiKey", provider: "OpenAI", name: "quill-budget", node: "kite-bay",
    email: null, org: null, plan: null, hint: "3333", sameAs: [],
  }],
];

export function accountFixture(usage: UsageView): AccountsView {
  const rows = new Map([...usage.subscriptions, ...usage.keys].map(row => [row.name, row]));
  const accounts = logins.flatMap(([usageName, login]): AccountItem[] => {
    const row = rows.get(usageName);
    if (!row) return [];
    return [{
      ...login, lanes: row.lanes, meters: row.meters, state: login.state ?? (row.state === "limit" ? "limit" : "signedIn"),
    }];
  });
  const ids = new Set(accounts.map(account => account.id));
  for (const account of accounts) account.sameAs = account.sameAs.filter(id => ids.has(id));
  return { at: usage.at, accounts };
}
