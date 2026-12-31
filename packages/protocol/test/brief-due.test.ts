import { expect, it } from "vitest";
import { briefDue } from "../src/brief-template.ts";

it.each([
  ["Pacific/Auckland", "2027-04-03"],
  ["Pacific/Auckland", "2027-09-25"],
  ["Australia/Sydney", "2027-04-03"],
  ["Europe/Berlin", "2027-03-27"],
  ["Europe/Berlin", "2027-03-28"],
  ["Europe/Berlin", "2027-10-31"],
  ["America/New_York", "2027-03-13"],
  ["America/New_York", "2027-03-14"],
])("ends the local day in %s on %s", (timeZone, date) => {
  const due = briefDue(date, timeZone);
  if (due === null) expect.fail("The deadline could not be read.");
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(due);
  const local = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  expect(`${local.year}-${local.month}-${local.day}T${local.hour}:${local.minute}:${local.second}`).toBe(`${date}T23:59:59`);
});

it("returns a finite deadline for a skipped local day", () => {
  expect(Number.isFinite(briefDue("2011-12-30", "Pacific/Apia"))).toBe(true);
});
