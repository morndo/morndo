import type { OverviewView } from "@morndo/cockpit-api";

export function sampleOverview(at: string): OverviewView {
  const project = "folding-kites";
  const date = at.slice(0, 10);
  return {
    version: 1,
    sheet: {
      at,
      lede: "The first paper kite held its shape in the wind.",
      projects: [{
        id: project, topicId: null, name: "Folding Kites", at,
        health: { state: "warn", word: "Short cord" },
        line: "Two of the three sails are dry.",
        next: { day: date, word: "Wind test" },
        counts: { live: 1, dated: 1, undated: 0 },
        strip: [{ state: "live", share: 0.5 }, { state: "dated", share: 0.25 }],
        steps: ["Frame", "Sail", "Flight"],
        parts: [
          { name: "Paper sail", line: "Two sails are dry.", step: 2, day: null, word: "Drying", state: "live" },
          { name: "Wind test", line: "The test window is this afternoon.", step: 3, day: date, word: "Afternoon", state: "day" },
        ],
        holds: [{ who: "Workshop", what: "The long spool is still in use." }],
        done: [{ what: "First frame", line: "The joints held.", at }],
        numbers: [{ label: "Dry sails", value: "2", sub: "Of 3" }],
      }],
      burns: [{ project, title: "Short cord", detail: "The short spool ran out during the first test.", at }],
      shippedSince: `${date}T00:00:00Z`,
      shipped: [{ project, text: "The first folded frame passed its bench test.", at }],
      work: { zone: "Europe/Paris", providers: [{
        provider: "Sample Engine",
        days: [
          { date, hours: [0, 0, 0, 0, 50, 100, 75, 25, ...Array<null>(16).fill(null)] },
          { date: new Date(Date.parse(at) - 86_400_000).toISOString().slice(0, 10), hours: null },
        ],
      }] },
    },
  };
}
