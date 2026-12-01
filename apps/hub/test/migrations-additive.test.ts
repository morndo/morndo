import { describe, expect, it } from "vitest";
import { lintMigrations } from "@morndo/service-kit";
import { MIGRATIONS } from "../src/adapters/migrations.ts";

describe("the hub's migrations", () => {
  it("stay additive apart from the people migration", () => {
    expect(MIGRATIONS.filter(m => m.compat !== "additive").map(m => m.name))
      .toEqual(["people: persons, invitations, and whose each device is"]);
    expect(lintMigrations(MIGRATIONS)).toEqual([]);
  });
});
