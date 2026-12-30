import { check, encoded, fields, question, report, sha } from "@morndo/relay";

import { Refused } from "./http.ts";
import type { Suggestion } from "./model.ts";

type Report = ReturnType<typeof report>["body"];
type Request = (op: string, args: object, signal?: AbortSignal) => Promise<unknown>;
type Ports = {
  hub: Request;
  relay: Request;
  model: (body: Report, stillAllowed: () => Promise<boolean>) => Promise<Suggestion | undefined>;
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
};

const berlin = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export function currentTalk(now: number) {
  const [day, time] = berlin.format(now).split(" ");
  const [hour, minute] = time!.split(":").map(Number);
  const local = hour! * 60 + minute!;
  if (local >= 450 && local < 690) return day + "/am";
  if (local >= 900 && local < 1140) return day + "/pm";
  return "-";
}

function record(value: unknown) {
  check(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function status(value: unknown) {
  const result = record(value);
  check(
    result.state === "waiting" || result.state === "dropped" || result.state === "approved" ||
    (result.state === "none" && typeof result.report === "boolean" && typeof result.called === "boolean"),
  );
  return result;
}

function approved(value: unknown, talk: string) {
  fields(value, "document signature");
  const { document, signature } = value;
  check(typeof document === "string" && document.length <= 4096 && typeof signature === "string");
  encoded(signature, 64);
  const lines = document.split("\n");
  check(lines.shift() === "relay-approve/1" && lines.pop() === "");
  const parts = Object.fromEntries(lines.map((line) => line.split("=")));
  check(parts.talk === talk && parts.action === "send-question" && parts.to === "grok" && parts.text);
  const post = Number(parts.post);
  const text = encoded(parts.text).toString("utf8");
  const body = parts.class === "list"
    ? { class: "list", table: Number(parts.table), item: Number(parts.item), post }
    : { class: parts.class, post, text };
  const form = question(body, 10).body;
  check(form.text === text && sha(text) === parts.text_sha256);
  return { kind: "question", body, approval: value };
}

export async function runPass({ hub, relay, model, now, sleep }: Ports) {
  const talk = currentTalk(now());
  const end = (step: string, code: string) => ({ talk, step, code });
  if (talk === "-") return end("window", "outside");

  let step = "status";
  const may = async (step: string) => record(await hub("may", { talk, step })).yes === true;
  try {
    const state = status(await hub("status", { talk }));
    if (state.next === "nothing") return end(step, "idle");
    if (state.next === "send") {
      check(state.state === "approved");
      step = "send";
      if (!await may("send")) return end(step, "denied");
      const sent = record(await relay("relay_send", approved(state.approval, talk)));
      return end(step, sent.status === "accepted" && sent.id === talk + "/question" ? "accepted" : "denied");
    }

    check(state.next === "fetch");
    step = "fetch";
    if (!await may("fetch")) return end(step, "denied");
    const fetched = record(await relay("relay_fetch", {}));
    if (fetched.message === null) return end(step, "empty");
    const message = record(fetched.message);
    const { delivery } = message;
    check(message.id === talk + "/report" && message.kind === "report" && message.from === "grok");
    check(typeof delivery === "string" && delivery.length > 0 && delivery.length <= 128);

    const ack = async (close: boolean) => {
      step = "ack";
      if (!await may("fetch")) return end(step, "denied");
      const receipt = record(await relay("relay_ack", close ? { delivery, close: true } : { delivery }));
      return end(step, receipt.status === "confirmed" ? "confirmed" : "denied");
    };
    if (state.state !== "none") return await ack(false);
    let valid: Report;
    try {
      valid = report(message.body).body;
    } catch {
      return await ack(true);
    }

    if (!state.report) return await ack(true);

    step = "call";
    if (!await may("call")) {
      step = "status";
      const current = status(await hub("status", { talk }));
      return await ack(current.state === "none");
    }

    const proposal = await model(valid, () => may("fetch")).catch(() => undefined);
    if (!proposal) return await ack(true);

    step = "submit";
    // Share one deadline across both forms. The rest of the pass needs
    // time for peer requests and the model within the unit's 100 seconds.
    const handIn = AbortSignal.timeout(50_000);
    const moneyRefusal = (reply: ReturnType<typeof status>) =>
      reply.state === "dropped" && reply.reason === "asks_for_money";
    const submit = async (form: object, replacement = false) => {
      for (let attempt = 0; attempt < 4 && !handIn.aborted; attempt++) {
        if (attempt) {
          await sleep(5000, handIn);
          if (handIn.aborted) return;
        }
        const reply = await hub("submit", { talk, question: form }, handIn).catch((error: unknown) => {
          if (error instanceof Refused && error.status === 409) return undefined;
          throw error;
        });
        if (reply !== undefined) {
          const submitted = status(reply);
          check(submitted.state !== "none");
          return submitted;
        }
        // A missing receipt and a conflict can both follow a durable hand-in.
        if (handIn.aborted) return;
        const receipt = await hub("status", { talk }, handIn);
        if (receipt === undefined) continue;
        const current = status(receipt);
        if (current.state !== "none" && !(replacement && moneyRefusal(current))) return current;
      }
    };
    const submitted = await submit(proposal.question);
    if (!submitted) return end(step, "unanswered");
    if (moneyRefusal(submitted) && proposal.instead && !await submit(proposal.instead, true))
      return end(step, "unanswered");
    return await ack(false);
  } catch (error) {
    return end(step, error instanceof Refused ? "denied" : "unanswered");
  }
}
