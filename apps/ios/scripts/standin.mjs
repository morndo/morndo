import { start } from "../../cockpit-standin/src/main.ts";
import { artwork } from "../../cockpit-standin/src/artwork.ts";

const design = process.argv.includes("--design");
const portFlag = process.argv.indexOf("--port");
const requestedPort = portFlag < 0 ? 0 : Number(process.argv[portFlag + 1]);

const price = {
  title: "Show the price before people sign up",
  cardTitle: "Show the price before sign-up",
  shortTitle: "Show the price",
  topicName: "Website",
  cardContext: "Half of the visitors leave at the form. Most of them never saw a price.",
  contextLine: "Half of the visitors leave at the form. In calls, most say they could not find a price.",
  dueAt: "2026-12-30T18:00:00+01:00",
  minutes: 3,
  options: [
    { key: "price", label: "Show the price", detail: "The new page goes live tonight at 22:00.", recommended: true },
    { key: "test", label: "Test longer", detail: "Two more weeks with half of the visitors.", recommended: false },
    { key: "keep", label: "Not now", detail: "The page stays as it is.", recommended: false },
  ],
  blocks: [{
    kind: "comparison", title: "Today and after",
    today: { kind: "text", text: "Create your account\n\nSign up\n\n52 of 100 leave\nLast 14 days" },
    after: { kind: "text", text: "One plan for all\n\n€29 a month\n\nStart now" },
  }],
  numbers: [
    { label: "Without the price", value: "48 of 100", sub: "signed up", money: null },
    { label: "With the price", value: "62 of 100", sub: "signed up", money: null },
  ],
  ifNoAnswer: "If you do not answer by 18:00, nothing changes.",
  suggestion: "Show the price tonight. We can take it back in one minute.",
  guardrail: "If fewer people sign up for 3 days, the old page comes back and you hear about it.",
};

const offer = {
  title: "Offer Halden Bikes a yearly plan",
  cardTitle: "Offer Halden Bikes a yearly plan",
  shortTitle: "Yearly plan",
  topicName: "Clients",
  cardContext: "They have paid monthly for two years. A yearly plan saves them €240.",
  contextLine: "They have paid monthly for two years. A yearly plan saves them €240.",
  dueAt: "2026-12-31T12:00:00+01:00",
  minutes: 2,
  options: [{ key: "offer", label: "Send the offer", recommended: true }],
};

const decisions = new Map([["d1", price], ["d2", offer]]);
const at = "2026-12-30T07:15:00+01:00";
const overnight = [
  ["Books", "Books matched 38 invoices.", "2026-12-29T23:12:00+01:00"],
  ["Support", "Support answered 12 mails.", "2026-12-30T01:40:00+01:00"],
  ["Website", "Website fixed the slow start page.", "2026-12-30T04:30:00+01:00"],
  ["Research", "Research read 20 reviews.", "2026-12-30T06:05:00+01:00"],
].map(([topicName, text, time], index) => ({
  id: `night-${index + 1}`, topicName, text, at: time, laneId: null, outcome: null,
  rule: null, topicId: null, undoUntilAt: null, undoable: false, undone: false,
}));

function projectView(definition, view) {
  if (definition === "BriefView") {
    return {
      ...view, title: "The Wednesday Brief", at, artwork: artwork(13),
      lede: "Two decisions need you. Everything else moved on its own while you slept.",
      nextBriefAt: "2026-12-30T13:00:00+01:00", cadence: "", minutes: 5, openCount: 2,
      overnight, overnightSinceAt: "2026-12-29T18:00:00+01:00",
      decisions: view.decisions.filter(row => decisions.has(row.id)).map(row => {
        const sample = decisions.get(row.id);
        return {
          ...row, state: "open", canDecide: true, rule: null,
          title: sample.cardTitle, context: sample.cardContext, topicName: sample.topicName,
          dueAt: sample.dueAt, minutes: sample.minutes,
        };
      }),
    };
  }
  if (definition === "DecisionView" && decisions.has(view.id)) {
    const { cardTitle: _cardTitle, ...words } = decisions.get(view.id);
    return {
      ...view, state: "open", canDecide: true, canUndo: false, context: null, sections: [],
      blocks: [], numbers: [], opportunity: null, risk: null, proof: null, rule: null,
      goalChange: null, release: null, laterUntil: null, nextSteps: [],
      approveLabel: words.options.find(option => option.recommended)?.label ?? "",
      ...words,
    };
  }
  return view;
}

const { port, close } = await start("gtm", requestedPort,
  design ? () => at : undefined, undefined, design ? { projectView } : undefined);
process.stdout.write(`http://127.0.0.1:${port}\n`);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => { void close().finally(() => process.exit(0)); });
}
