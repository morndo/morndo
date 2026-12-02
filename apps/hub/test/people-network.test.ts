import { expect, it } from "vitest";
import { startInProcessHub } from "./inprocess-hub.ts";

it("any login but the owner's is refused as today", async () => {
  const owner = "own-login@example.test";
  const hub = await startInProcessHub({ requireProxyIdentity: true, principalLogin: owner });
  try {
    const cookie = await hub.cookie();
    for (const [login, status] of [[owner, 200], ["guest-login@example.test", 403], ["", 403]] as const) {
      const headers = { cookie: `__Host-morndo=${cookie}`, ...(login ? { "tailscale-user-login": login } : {}) };
      for (const path of ["/", "/api/identity", "/api/me", "/api/cockpit/workspace"]) {
        expect((await fetch(hub.base + path, { headers })).status, `${login || "no login"} ${path}`).toBe(status);
      }
    }
  } finally { await hub.close(); }
});
