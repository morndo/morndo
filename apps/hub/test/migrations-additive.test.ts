import { describe, expect, it } from "vitest";
import { lintMigrations } from "@morndo/service-kit";
import { MIGRATIONS } from "../src/adapters/migrations.ts";

describe("the hub's migrations", () => {
  it("raise the floor only for device ownership and signed letters", () => {
    expect(MIGRATIONS.filter(m => m.compat !== "additive").map(m => m.name))
      .toEqual([
        "people: persons, invitations, and whose each device is",
        "require a hub that protects owner-signed letter decisions",
        "require the hub that limits access to stored letters",
      ]);
    expect(lintMigrations(MIGRATIONS)).toEqual([]);
  });
});
