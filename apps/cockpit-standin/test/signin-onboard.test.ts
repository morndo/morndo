// The stand-in the Mac UI tests drive: a Codex sign-in waits, the next read finishes it, and Accounts then lists the login.
import { expect, it } from "vitest";
import type { AccountsView, Command, CommandResult, SignInState } from "@morndo/cockpit-api";
import { start } from "../src/main.ts";
import type { Module } from "../src/world.ts";

async function withCockpit(module: Module, run: (url: string) => Promise<void>) {
  const server = await start(module, 0);
  try {
    await run(`http://127.0.0.1:${server.port}/api/cockpit`);
  } finally {
    await server.close();
  }
}

async function read<T>(url: string, path: string): Promise<T> {
  const response = await fetch(url + path);
  expect(response.status, path).toBe(200);
  return await response.json() as T;
}

async function act(url: string, command: Command) {
  const response = await fetch(url + "/actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(command),
  });
  expect(response.status, command.type).toBe(200);
  return await response.json() as CommandResult;
}

it("a Codex sign-in from the stand-in finishes on the next read and the login is on Accounts", async () => {
  await withCockpit("dev", async url => {
    const started = await act(url, { type: "account.signIn.start", node: "finch-bay", runtime: "codex", account: "north-wind" });
    expect(started.signIn).toMatchObject({
      phase: "waiting",
      runtime: "codex",
      account: "north-wind",
      node: "finch-bay",
      link: "https://auth.openai.com/codex/device",
      userCode: "WIND-4CODE",
      needsCode: false,
      recipient: null,
    });
    const done = await read<SignInState>(url, `/signins/${started.signIn?.id}`);
    expect(done.phase).toBe("done");
    expect(done.link).toBeNull();
    expect(done.userCode).toBeNull();
    const accounts = await read<AccountsView>(url, "/accounts");
    expect(accounts.accounts.find(account => account.id === "finch-bay/codex/north-wind")).toMatchObject({
      email: "north-wind@example.com",
      plan: "Plus",
      state: "signedIn",
      kind: "codex",
      name: "north-wind",
      node: "finch-bay",
    });
  });
});
