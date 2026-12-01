import { expect, it } from "vitest";
import { run } from "../src/cli.ts";

it("morndo-board topic add posts with the manager's token and prints the id; a refusal is one line", async () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const calls: unknown[] = [];
  let refuse = false;
  const add = () => run(["topic", "add", "Web app", "--module", "dev"],
    { MORNDO_HUB: "https://hub.example.test", MORNDO_AGENT_TOKEN: "sample-manager-token" }, {
      fetch: async (url, init) => {
        expect(typeof url).toBe("string");
        if (typeof init?.body !== "string") throw new Error("expected a JSON request");
        calls.push({ url, method: init.method, auth: new Headers(init.headers).get("authorization"), body: JSON.parse(init.body) });
        return refuse ? Response.json({ error: "manager only" }, { status: 403 }) : Response.json({ id: "web-app" }, { status: 201 });
      },
      lane: async () => null,
      out: line => stdout.push(line),
      err: line => stderr.push(line),
    });
  expect(await add()).toBe(0);
  expect(calls).toEqual([{
    url: "https://hub.example.test/api/agent/topics", method: "POST", auth: "Bearer sample-manager-token", body: { name: "Web app", module: "dev" },
  }]);
  expect(stdout).toEqual(["web-app"]);
  expect(stderr).toEqual([]);
  refuse = true;
  expect(await add()).toBe(1);
  expect(stderr).toEqual([expect.stringMatching(/^[^\n]*manager only[^\n]*$/)]);
  expect(stdout).toEqual(["web-app"]);
});
