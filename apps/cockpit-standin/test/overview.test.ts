import { validate, type OverviewView } from "@morndo/cockpit-api";
import { expect, it } from "vitest";
import { World } from "../src/world.ts";

it("serves a made-up overview sheet through the stand-in's route table", () => {
  const world = new World("dev");
  const reply = world.get("/overview", new URLSearchParams());
  expect(reply).toMatchObject({ status: 200, definition: "OverviewView" });
  expect(validate<OverviewView>("OverviewView", reply.body)).toMatchObject({
    ok: true, value: { version: 1, sheet: {
      shippedSince: expect.any(String),
      projects: [{ id: "folding-kites", name: "Folding Kites", topicId: null }],
      work: { providers: [{ days: [{ hours: expect.arrayContaining([0, 100, null]) }, { hours: null }] }] },
    } },
  });
});

it("leaves activity after the sample's local snapshot time unknown", () => {
  const world = new World("dev");
  const reply = world.get("/overview", new URLSearchParams());
  const view = validate<OverviewView>("OverviewView", reply.body);
  expect(view.ok && view.value.sheet?.work.providers[0]?.days[0]?.hours?.slice(9)).toEqual(Array(15).fill(null));
});

it("returns a null sheet to a topic reader when the sample project is unlinked", () => {
  const world = new World("dev");
  const viewer = { ...world.owner, id: "sample-reader" };
  expect(world.read("OverviewView", undefined, new URLSearchParams(), viewer)).toEqual({ sheet: null });
});
