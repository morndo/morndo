import { sampleOverview } from "../../cockpit-standin/src/overview.ts";
import jumpOffice from "../../../packages/cockpit-api/fixtures/gtm/workspace.json" with { type: "json" };
import { cardOf } from "@morndo/domain";
import { start } from "../../cockpit-standin/src/main.ts";
import { missing } from "../../cockpit-standin/src/protocol.ts";
import { artwork } from "../../cockpit-standin/src/artwork.ts";
import { phoneSignupSize } from "../../cockpit-standin/src/pictures.ts";
import { briefView } from "../../hub/src/application/cockpit-views/brief.ts";
import { decisionIdOf, watchDecisions } from "../../hub/src/application/cockpit-views/decisions.ts";
import { filedComparison } from "./markdown-brief.mjs";
import { cockpitLaneId } from "../../hub/src/application/cockpit-views/common.ts";
import { laneActor, owner } from "../../hub/src/application/cockpit-views/actors.ts";
import { laneView } from "../../hub/src/application/cockpit-views/lane.ts";
import { SESSION_LANE_POINTER } from "../../hub/src/application/manager-chat.ts";
import { managerView } from "../../hub/src/application/cockpit-views/manager.ts";
import { sidebarView } from "../../hub/src/application/cockpit-views/sidebar.ts";
import { accountViews } from "../../hub/src/application/cockpit-views/accounts.ts";

const design = process.argv.includes("--design");
const jump = process.argv.includes("--jump");
const plain = process.argv.includes("--plain");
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
    today: {
      kind: "picture", id: "phone-signup-today", ...phoneSignupSize,
      alt: "The sign-up form asks for account details before showing a price.",
      caption: "The form asks first",
      figure: { value: "52 of 100 leave", note: "Last 14 days" },
    },
    after: {
      kind: "picture", id: "phone-signup-after", ...phoneSignupSize,
      alt: "The new page shows a plan for €29 a month before sign-up.",
      caption: "The price comes first",
      figure: { value: "About 38 leave", note: "Estimate, small test" },
    },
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

const draft = {
  title: "Send the workshop note",
  cardTitle: "Send the workshop note",
  shortTitle: "Workshop note",
  topicName: "Workshop",
  cardContext: "The agenda is ready for the group.",
  contextLine: "The agenda is ready for the group.",
  dueAt: "2026-12-31T12:00:00+01:00",
  minutes: 1,
  options: [{ key: "draft", label: "Send the draft", recommended: true }],
};

const decisions = new Map([["d1", price], ["d2", offer], ["d3", draft]]);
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

function projectBrief(view) {
  const rows = view.decisions.filter(row => decisions.has(row.id) && row.state === "open").map(row => ({
    ...row, need: row.id === "d3" ? "task" : "decision", title: decisions.get(row.id).cardTitle, laneId: row.id === "d1" ? siteId : row.id === "d2" ? offerId : null,
  }));
  const count = ["No", "One", "Two", "Three"][rows.length];
  const waiting = rows.length === 1 ? "decision needs" : "decisions need";
  return {
    ...view, title: "The Wednesday Brief", at, artwork: artwork(13),
    lede: `${count} ${waiting} you. Everything else moved on its own while you slept.`,
    nextBriefAt: "2026-12-30T13:00:00+01:00", cadence: "",
    openCount: rows.length, minutes: rows.reduce((total, row) => total + row.minutes, 0),
    overnight, overnightSinceAt: "2026-12-29T18:00:00+01:00", decisions: rows,
  };
}

function seedDecision(view) {
  const sample = decisions.get(view.id);
  if (!sample) return view;
  const { cardTitle: _cardTitle, ...words } = sample;
  const { quickAnswers } = cardOf({
    ...words, answerBy: "tap", brief: null, summary: words.cardContext,
    context: words.contextLine, details: null, deadline: Date.parse(words.dueAt),
  });
  return {
    ...view, state: "open", canDecide: true, canUndo: false, context: null, sections: [],
    blocks: [], numbers: [], opportunity: null, risk: null, proof: null, rule: null,
    goalChange: null, release: null, laterUntil: null, nextSteps: [], doneNote: "",
    approveLabel: words.blocks?.length ? "" : quickAnswers[0]?.label ?? "",
    ...words,
  };
}

function plainFixture() {
  const now = Date.parse(at);
  const ask = {
    id: "workshop-note", version: "v1", asker: { kind: "manager", name: "Workshop", workerId: null },
    need: "decision", title: "What should the workshop note cover?", shortTitle: null,
    summary: "The draft is ready for your direction.", minutes: null, link: null,
    context: null, contextKind: "markdown", details: "Say what you want the group to hear.",
    options: [], answerBy: "words", recommendation: null, ifNoAnswer: null, deadline: null,
    blocking: false, project: null, askedAt: now, messageId: null, tracking: "ledger",
    status: "open", source: "open", decision: null, resolution: null, settledAt: null, askedAgain: false,
    answerable: null, brief: null, briefVersion: 0, draftedBy: null,
  };
  const brief = filedComparison(now);
  const filed = {
    ...ask, id: "workshop-labels", laneId: cockpitLaneId("labels"), title: brief.headline, shortTitle: "Workshop labels",
    brief, briefVersion: 1, answerBy: "tap", options: brief.options.map(option => ({ ...option, detail: null })),
    recommendation: brief.recommend, minutes: brief.minutes, deadline: brief.due,
  };
  // Keep the stand-in's route IDs while using the real hub's projection.
  const asks = new Map([["d1", ask], ["d2", filed]]);
  const projected = watchDecisions({ board: () => ({ items: [...asks.values()] }), subscribe: () => () => {} }, () => now, () => {});
  const details = new Map([...asks].map(([id, source]) => {
    const detail = projected.read(decisionIdOf(source));
    if (!detail) throw new Error("The hub did not project the plain decision.");
    return [id, { ...detail, id }];
  }));
  // Keep the roster and its real projected questions. Two extra rows
  // exercise detail that has closed and a task with no named options.
  const note = details.get("d1");
  details.set("d3", { ...note, id: "d3", title: "File the blue card", shortTitle: "Blue card",
    laneId: filed.laneId, need: "task", doneLabel: "Done" });
  details.set("d4", { ...note, id: "d4", title: "Fold the sheet", shortTitle: "Fold",
    state: "expired", canDecide: false });
  projected.stop();
  return {
    seedDecision: view => details.get(view.id) ?? view,
    projectBrief: view => {
      const open = [...asks].filter(([id]) => view.decisions.some(row => row.id === id && row.state === "open"));
      const brief = briefView(open.map(([, source]) => source), now);
      return {
        ...brief,
        decisions: open.flatMap(([id, source]) => brief.decisions
          .filter(row => row.id === decisionIdOf(source)).map(row => ({ ...row, id }))).concat(
            ["d3", "d4"].map(id => ({ ...brief.decisions.find(row => row.id === decisionIdOf(ask)),
              id, title: details.get(id).title, need: details.get(id).need }))),
      };
    },
  };
}

function thinPages() {
  const roster = [
    ["manager", "active", at],
    ["Labels", "active", at],
    ["Paper", "quiet", at],
    ["Envelopes", "quiet", "2026-12-29T21:15:00+01:00"],
    ["Print", "quiet", "2026-12-27T14:03:00+01:00"],
    ["Binding", "quiet", "2026-12-26T14:03:00+01:00"],
  ].map(([name, state, changed]) => ({
    id: name.toLowerCase(), node: "desk", name, location: "desk", offline: name === "Binding",
    title: null, state, needsYou: false, waitingOn: null, changedAt: Date.parse(changed), lastMessageAt: null,
  }));
  const sidebar = sidebarView(roster);
  const { usage } = accountViews({
    now: Date.parse(at), nodes: [{ runtime: "claude", node: "desk", accounts: [
      { name: "paper", email: null, plan: null, signedIn: "ok", retired: false },
    ] }],
    usage: [], statusLineUsage: () => undefined, laneRecords: [], lanes: [],
  });
  const phoneAgents = roster.filter(row => row.id !== "manager").map(row => {
    const lane = laneView(row, "You");
    const messages = row.id === "labels" ? [
      agentMessage("m90001", laneActor(row.id, row.name), at, "The labels are ready to check."),
    ] : [];
    return { lane, thread: agentThread(lane, row.name, messages) };
  });
  return { projectSidebar: () => sidebar, projectUsage: () => usage, phoneAgents };
}

// The interactive brief keeps the stand-in's lane ids so its undo and feed still refer to the same decision.
const siteId = "search-budget";
const offerId = "sequence-b";

function designRoster() {
  const agents = [
    [siteId, "Site builder", "Website", "warn", "Waits for your OK on the price.", "09:18"],
    [offerId, "Offer writer", "Clients", "warn", "The yearly offer is ready to send.", "08:47"],
    ["books", "Bookkeeper", "Books", "ok", "Prepares the year-end report.", "09:39"],
    ["help", "Help desk", "Support", "ok", "Answers three new mails.", "09:35"],
    ["reads", "Researcher", "Research", "idle", "Read 20 reviews. Back at 18:00.", "06:05"],
  ];
  // The interactive journey needs a real scroll range. Keep capture 06
  // at the five rows in the design.
  if (!design) {
    for (let index = 1; index <= 12; index++) {
      agents.push([`archive-${index}`, `Archive ${index}`, "Library", "idle", "Filed the draft.", "05:30"]);
    }
  }
  return agents;
}

function designSidebar(view) {
  const offline = new Set(view.managerLanes.filter(lane => lane.state === "parked").map(lane => lane.id));
  const groups = designRoster().map(([id, title, name, state, doing, hour]) => {
    const stateWord = { warn: "needs you", ok: "working", idle: "idle" }[state];
    const changedAt = "2026-12-30T" + hour + ":00+01:00";
    const lane = { id, title, state, stateWord, doing, changedAt, leadName: "You", fresh: false };
    return { id, name, stateWord, icon: "pen", kind: "project", open: true, mark: null,
      lanes: [offline.has(id) ? { ...lane, state: "parked", stateWord: "offline", doing: null } : lane] };

  });
  return { ...view, groups, manager: { kind: "window", laneId: "paper" }, managerLanes: [] };
}

function agentMessage(id, author, time, text) {
  return {
    id, author, at: time, text, actions: [], addressee: null, attachment: null, decisionId: null,
    model: null, label: null, threadCard: null, readBack: null, page: null, audience: { kind: "owner" },
  };
}

function agentThread(lane, name, messages) {
  return {
    id: `lane:${lane.id}`, title: name, scope: "lane", placeholder: `Message ${name}`,
    sub: lane.session ? SESSION_LANE_POINTER
      : lane.state === "parked" ? "This agent is offline. Try again when it reconnects." : null,
    reading: null, since: null, pinned: null,
    agents: null, messages, nextCursor: null, suggestions: [],
  };
}

const offerFiles = [
  { id: "00000000000000000000000000000001", name: "offer-notes.txt",
    caption: "The draft for review.", contents: "Review the yearly offer before sending.\n" },
  { id: "00000000000000000000000000000002", name: "offer-counts.txt",
    contents: "Two copies for the sample folder.\n" },
];

function designAgents() {
  const stamp = time => `2026-12-30T${time}:00+01:00`;
  return designRoster().map(([id, name, project, state, , hour]) => {
    const session = id === "help" ? { engine: "claude", host: "desk", sessionId: "help-session", state: "running" } : null;
    const lane = laneView({
      id, name, node: "desk", location: project, offline: false, changedAt: Date.parse(stamp(hour)),
      state: state === "idle" ? "quiet" : "active", needsYou: state === "warn",
    }, "You", session);
    // Keep the click-through IDs used by the interactive demo.
    lane.id = id;
    const messages = [];
    if (id === siteId) {
      lane.title = "The new price page";
      lane.stateWord = "Needs you";
      lane.openedAt = "2026-12-28T07:10:00+01:00";
      lane.acts = [{ id: "stop", label: "Stop", personId: null, target: null, tone: "quiet" }];
      const site = laneActor(id, name);
      messages.push(
        { ...agentMessage("m90002", site, stamp("07:10"), "5 quiet steps since 07:10"),
          notes: ["Read", "Check", "Read", "Search", "Read"].map((text, i) => ({
            id: `site-note-${i}`, kind: "activity", sender: name, at: stamp("07:10"), text,
          })) },
        agentMessage("m90003", site, stamp("08:52"), "The page with the price is ready."),
        agentMessage("m90004", owner("You"), stamp("08:57"), "Does it work on small phones?"),
        agentMessage("m90005", laneActor("layout", "Layout check"), stamp("09:04"),
          "Yes. I tried four sizes. The price stays in view on all of them."),
        agentMessage("m90006", site, stamp("09:18"), "Then only your OK is missing."),
      );
    }
    if (jump && id === siteId) {
      messages[2].author = jumpOffice.me;
      // More than two full pages after the reader's last question.
      for (let step = 0; step < 105; step++) {
        const time = new Date(Date.parse(stamp("09:19")) + step * 1000).toISOString();
        messages.push(agentMessage(`m${82000 + step}`, laneActor(id, name), time,
          `Checked the price on sample page ${step + 1}.`));
      }
    }
    if (!design && id === offerId) {
      for (const [index, file] of offerFiles.entries()) {
        const text = file.caption ? `${file.name} — ${file.caption}` : file.name;
        const message = agentMessage(`m${90007 + index}`, laneActor(id, name), stamp(hour), text);
        messages.push({ ...message, attachment: { name: file.name, url: `https://workshop.example/api/files/${file.id}` } });
      }
    }
    return { lane, thread: agentThread(lane, name, messages) };
  });
}

// The world's meters have already rolled over by capture day. Keep each
// reading, pressure and reset together on the design clock.
function designUsage() {
  function meter(what, used, resetsAt) {
    return { what, used, resetsAt, note: null, spend: null, cap: null, count: null };
  }
  function account(name, lanes, state, meters) {
    return { name, lanes, state, meters, note: null, failsOverTo: null };
  }
  return {
    at: "2026-12-30T09:40:00+01:00", missing: [],
    subscriptions: [
      account("Studio account", 4, "near", [
        meter("5 hours", 0.86, "2026-12-30T14:20:00+01:00"),
        meter("Week", 0.41, "2027-01-04T17:00:00+01:00"),
      ]),
      account("Night account", 2, "ok", [
        meter("5 hours", 0.18, "2026-12-30T12:05:00+01:00"),
        meter("Week", 0.33, "2026-12-31T17:00:00+01:00"),
      ]),
      account("Research account", 1, "ok", [{
        ...meter("Requests this month", 0.62, "2027-01-01T00:00:00+01:00"),
        count: { used: 312, of: 500 },
      }]),
    ],
    keys: [{
      ...account("Backup key", 0, "standingBy", [{
        ...meter("This month", 0.64, null),
        spend: { amountMinor: 9600, currency: "EUR" },
        cap: { amountMinor: 15000, currency: "EUR" },
      }]),
      note: "Takes over when Studio is at its limit.",
    }],
  };
}

function projectManager() {
  const view = managerView([]);
  if (!plain) view.since = [
    "Website: the price page is ready.",
    "Books: all December invoices match.",
    "Nothing is stuck.",
  ];
  return view;
}

function seedManager(thread) {
  const [question, answer, notes] = thread.messages;
  const base = { label: null, attachment: null, threadCard: null, readBack: null, audience: { kind: "owner" } };
  const sent = { ...question, ...base, at: "2026-12-30T09:38:00+01:00", text: "What is still open on the price page?" };
  const reply = { ...answer, ...base, at: "2026-12-30T09:39:00+01:00",
    text: "One thing: your OK. The test is finished and the brief is written.\n\nSite builder leads it. Without your answer by 18:00 nothing changes." };
  if (jump) {
    const messages = [];
    for (const [index, topic] of ["fold", "paper", "cover"].entries()) {
      const time = offset => new Date(Date.parse("2020-03-03T08:00:00Z") - (6 - index * 2 - offset) * 60000).toISOString();
      messages.push(
        { ...sent, id: `m${81000 + index * 2}`, at: time(0), text: `Which ${topic}?` },
        { ...reply, id: `m${81001 + index * 2}`, at: time(1), text: [
          "The sample booklet is ready. Here is what I found on the first print run.",
          "The wider margin gives the drawings more room. Even on the smallest sheet, the captions sit clear of the seam.",
          ...(index === 2 ? [
            "The linen cover held its shape when I opened the booklet flat. On the other two samples the front edge curled upwards.",
            "I put each copy in the workshop bag with a pencil and a folded map. The linen came out clean. The untreated card picked up a few faint marks.",
            "The pencil marks came off with a soft eraser. I would still choose linen because people will be carrying the booklet all week.",
            "The shop has enough blue cloth for the whole order. It costs a little more, but we can use a single colour for the title and stay within the estimate.",
            "I would move the title up by a finger's width. That leaves space for a small stamp on each copy.",
            "The back can stay plain. There is a place inside for a date and a few lines of notes.",
          ] : []),
          "I also tried the blue stock. The ink dried evenly overnight, and the lines stayed sharp along the crease.",
          "For the next batch I would keep the same spacing and ask for a proof before printing.",
          "The print shop can send a sample on Friday. We have time to review it before the workshop opens.",
          "I saved the measurements with the order so the next run will match.",
          index === 2 ? "The proof is ready." : "The sample is ready.",
        ].join("\n\n") },
      );
    }
    return { ...thread, messages, scope: "manager", since: null, suggestions: [] };
  }
  const messages = plain ? [
    { ...notes, ...base, at },
    { ...sent, at, text: "Check the labels.", delivery: { state: "uncertain", at: null, reason: null, echoId: null } },
  ] : [sent, reply];
  return { ...thread, messages, scope: "manager", since: null, suggestions: [] };
}

// A waiting row whose detail has already expired.
const closed = {
  projectBrief: view => ({ ...view, decisions: view.decisions.filter(row => row.id === "d1")
    .map(row => ({ ...row, state: "open", canDecide: false })) }),
  seedDecision: view => ({ ...view, state: "expired", canDecide: false }),
};
const fixture = process.argv.includes("--closed") ? closed : plain ? { ...plainFixture(), ...thinPages() } : {
  projectSidebar: designSidebar, projectUsage: designUsage, phoneAgents: designAgents(),
  projectWorkspace: view => ({ ...view, workspace: { ...view.workspace, name: "Fernhill" },
    module: { ...view.module, name: "Studio" } }),
  ...(design ? { projectBrief, seedDecision } : {
    phoneFiles: new Map(offerFiles.map(file => [`/api/cockpit/files/${file.id}`, file.contents])),
  }),
};
// --overview start|quiet|burn|twenty|long|none|old|404
const modeIndex = process.argv.indexOf("--overview");
const mode = modeIndex < 0 ? undefined : process.argv[modeIndex + 1];

function overview() {
  if (mode === "none") return { sheet: null };
  const time = new Date(Date.parse(at) - (mode === "old" ? 27 : 1) * 3600000).toISOString();
  const result = sampleOverview(time);
  const sheet = result.sheet;
  if (!mode) return result;
  const first = sheet.projects[0];
  const names = [first.name, "Copper Meadow", "Willow Press"];
  const longest = {
    40: "Waiting for a fresh roll of flying\u00a0paper",
    80: "Willow Press and the paper workshop for the first flight on the western\u00a0hillside",
    240: "The first paper wings are ready for a flight. The paper came from the old print shop by the hill. "
      + "The first pair folded cleanly. The team is testing the next pattern in the wind today. "
      + "The last roll has paper left for two more test\u00a0flights.",
  };
  const fill = (text, size) => mode === "long" ? longest[size] : text.trim();
  sheet.projects = Array.from({ length: mode === "twenty" ? 20 : 3 }, (_, i) => ({
    ...first, id: i ? `studio-${i}` : first.id, name: fill(names[i] ?? `Paper mill ${i + 1}`, 80),
    health: i ? { state: "ok", word: "On time" } : first.health,
    line: fill(i ? "The first paper wings are ready for a flight." : first.line, 240),
    next: { ...first.next, word: fill(first.next.word, 80) },
  }));
  if (mode === "quiet") sheet.lede = "Nothing needs you right now.";
  if (mode !== "burn") sheet.burns = [];
  sheet.shippedSince = new Date(Date.parse(time) - 86400000).toISOString();
  sheet.work.providers = ["Wren", "Owl"].map((provider, index) => ({ provider,
    days: Array.from({ length: 7 }, (_, offset) => ({
      date: new Date(Date.parse(time) - (7 - offset) * 86400000).toISOString().slice(0, 10),
      hours: Array.from({ length: 24 }, (_, hour) => hour === 4 ? null : hour < 8 ? 0 : (hour * (offset + index)) % 101),
    })),
  }));
  return result;
}

// The shared sample now supplies a project unless the phone fixture opts out.
if (mode === "404") {
  fixture.overview = () => { throw missing("route"); };
} else if (plain || fixture === closed) {
  fixture.overview = () => ({ sheet: null });
} else {
  const page = overview();
  fixture.overview = () => page;
  if (mode === "usage") {
    page.sheet.work.providers = [];
    page.sheet.shipped = [];
    fixture.projectUsage = view => ({
      ...view, missing: ["codex", "cursor", "apiKey"], keys: [],
      subscriptions: ["Wren", "Owl", "Finch", "Heron", "Robin", "Lark", "Swan", "Tern"].map((name, i) => ({
        name, lanes: 1, state: "ok", failsOverTo: null, note: null,
        meters: i === 1 ? [] : [{ what: "Week", used: [0.6, 0, 0.94, 0.15, 0.8, 0.91, 0.3, 0.7][i],
          resetsAt: null, spend: null, cap: null, count: null, note: null }],
      })),
    });
  }
  if (mode) {
    fixture.projectBrief = view => {
      const brief = projectBrief(view);
      return mode === "quiet" ? { ...brief, decisions: [], openCount: 0, minutes: 0 } : brief;
    };
    fixture.seedDecision = view => {
      const row = seedDecision(view);
      if (mode !== "picture" || view.id !== "d1") return row;
      return { ...row, blocks: [{ kind: "picture", id: "folding-guide", width: 900, height: 2394,
        alt: "Three steps for folding a kite", caption: "The folding guide" }] };
    };
  }
}
const clock = mode ? () => at : design ? () => "2026-12-30T09:41:00+01:00" : plain ? () => at : undefined;
const { port, close } = await start("gtm", requestedPort, clock, undefined, { ...fixture, projectManager, seedManager });
process.stdout.write(`http://127.0.0.1:${port}\n`);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => { void close().finally(() => process.exit(0)); });
}
