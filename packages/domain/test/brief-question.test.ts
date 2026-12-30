import { expect, it } from "vitest";
import { briefQuestionScore } from "@morndo/domain";

const question = ([topic, headline]: string[]) => ({ topic: topic!, headline: headline! });

it.each([
  [["Release", "Release 0.9.0 today?"], ["release", "Today, release 0.9.0!"]],
  [["Merge", "Should we merge PR 12?"], ["PR 12", "Merge it?"]],
  [["Küche", "Die Küche gelb streichen?"], ["Kuche", "Streichen wir die Küche gelb?"]],
  [["Menu", "Print the café menu?"], ["CAFÉ", "Print menu!"]],
  [["Winter", "Open the winter garden today?"], ["Garden", "Open winter garden today, please?"]],
  [["Ticket Q-18", "Close the umbrella ticket?"], ["Umbrella", "Close ticket q-18?"]],
  [["Artwork", "Use the blue, square cover?"], ["Square cover", "Use blue artwork?"]],
  [["Lager", "Das Paket im Lager öffnen?"], ["Paket", "Paket im Lager offnen!"]],
  [["Garden", "Approve option 1: plant bulbs today"], ["Garden", "Approve option 2: plant bulbs today"]],
  [["Garden", "Choose option merge-4: plant bulbs"], ["Garden", "Approve option merge-5: plant bulbs"]],
  [["Garden", "Choose option b: plant bulbs"], ["Garden", "Plant bulbs"]],
])("matches %j and %j", (left, right) => {
  expect(briefQuestionScore(question(left), question(right))).toBeGreaterThanOrEqual(0.6);
  expect(briefQuestionScore(question(right), question(left))).toBe(briefQuestionScore(question(left), question(right)));
});

it.each([
  [["Release", "Release 0.9.0 today?"], ["Release", "Release 0.10.0 today?"]],
  [["Merge", "Merge PR 12?"], ["Merge", "Merge PR 13?"]],
  [["Shipping", "Ship version 1.2.1 to staging?"], ["Shipping", "Ship version 1.1.2 to staging?"]],
  [["Umbrella", "Close ticket Q-18 today?"], ["Umbrella", "Close ticket R-18 today?"]],
  [["Print", "Print 30 menus today?"], ["Print", "Print 300 menus today?"]],
  [["Garden", "Open the garden for winter?"], ["Garden", "Hire a gardener for winter?"]],
  [["Artwork", "Paint the square cover blue?"], ["Artwork", "Print the square cover red?"]],
  [["Lager", "Das Paket im Lager öffnen?"], ["Lager", "Den Schrank im Lager reparieren?"]],
  [["The", "Is it?"], ["Die", "Ist es?"]],
  [["Shed", "Approve option b: paint it today"], ["Fence", "Approve option b: paint it today"]],
  [["Release", "Approve option a: start it today"], ["Backup", "Approve option a: start it today"]],
  [["Shed", "Approve option b: paint panels today"], ["Fence", "Approve option b: paint panels today"]],
])("distinguishes %j from %j", (left, right) => {
  expect(briefQuestionScore(question(left), question(right))).toBeLessThan(0.6);
});
