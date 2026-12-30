import { lintBrief } from "@morndo/domain";

// The comparison capture files this brief through the same linter as the hub.
export function filedComparison(now) {
  const draft = {
    topic: "Workshop labels",
    due: now + 8 * 60 * 60 * 1000,
    minutes: 3,
    headline: "Approve option B for the workshop labels",
    recommend: "b",
    ask: {
      text: "Choose how to label the **workshop drawers**.",
      alternative: "Print a full set before trying any of them.",
      uncertainty: "Only one shelf has been tried.",
    },
    whyNow: "- The next workshop starts on 2026-12-31.\n- The current labels are hard to read.",
    options: [
      { key: "a", label: "Keep the cards" },
      { key: "b", label: "Trial new labels" },
      { key: "c", label: "Print a full set" },
    ],
    comparison: {
      rows: [
        { factor: "Setup", cells: ["Keep existing slips", "**Print a sample sheet**", "Print six sheets"] },
        { factor: "Coverage", cells: ["Two drawers", "One trial shelf", "Every cabinet"] },
        { factor: "Stock", cells: ["Paper cards", "Matte &#124; removable", "Glossy labels"] },
        { factor: "Reversal", cells: ["No work to undo", "Peel off samples", "Replace the full run"] },
      ],
      note: "Check readability in the evening light.",
    },
    why: {
      text: "A small trial leaves the rest of the workshop available.",
      assumptions: ["The tray stays free.", "The labels are easy to peel."],
      downside: "We may need to print the samples again.",
    },
    changeIf: "Choose A if the samples lift at the edges.",
    risk: { risk: "The labels might smudge.", control: "Wipe the trial shelf after one session." },
    authorizes: {
      limits: ["Use one sheet of labels.", "Try the labels on the sample shelf."],
      freshApproval: "Printing enough labels for the whole workshop.",
      reviewPoint: "After the next workshop on 2026-12-31.",
    },
    ifNoAnswer: "Keep the existing cards.",
    evidence: [{ label: "Trial notes", url: "https://workshop.example/trial" }],
    blocking: false, project: null, task: null, ref: null,
  };
  const filed = lintBrief(draft, now);
  if (!filed.brief) throw new Error(JSON.stringify(filed.problems));
  return filed.brief;
}
