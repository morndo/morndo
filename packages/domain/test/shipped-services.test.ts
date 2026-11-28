// S10 and S11: an update's services are the machine's own, plus the session runtime when the Version
// ships morndo-sessiond for a node or a control plane, and without it when the Version does not.
import { describe, expect, it } from "vitest";
import { servicesForInstall, servicesForVersion } from "../src/releases.ts";

describe("the services a Version brings (S10, S11)", () => {
  it("installs the session runtime only when the tree ships morndo-sessiond", () => {
    expect(servicesForInstall("control-plane", true)).toEqual(["hub", "fleet", "node", "sessions"]);
    expect(servicesForInstall("node", true)).toEqual(["node", "sessions"]);
    expect(servicesForInstall("control-plane", false)).toEqual(["hub", "fleet", "node"]);
    expect(servicesForInstall("node", false)).toEqual(["node"]);
  });

  it("an update adds sessions when the target ships it, and drops it when the target does not", () => {
    expect(servicesForVersion(["node"], true)).toEqual(["node", "sessions"]);
    expect(servicesForVersion(["hub", "fleet", "node"], true)).toEqual(["hub", "fleet", "node", "sessions"]);
    expect(servicesForVersion(["hub", "fleet", "node", "sessions"], true)).toEqual(["hub", "fleet", "node", "sessions"]);
    expect(servicesForVersion(["node", "sessions"], false)).toEqual(["node"]);
    expect(servicesForVersion(["hub", "fleet", "node", "sessions"], false)).toEqual(["hub", "fleet", "node"]);
    expect(servicesForVersion([], true)).toEqual([]);
  });
});
