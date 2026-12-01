// Sealing the text a comment holds (H37). In the stored JSON only the text fields are sealed (a message's `text`, a words
// comment's `target.words.quote`), so `json_extract(body, '$.author.kind')` and the rest keep working. The row id the value
// is bound to is the row's own id column, not the one inside the JSON.
import type { Sealer } from "./record-seal.ts";

const HEAD = (id: string) => ({ table: "cockpit_comments", row: id, column: "body.target.words.quote" });
const MESSAGE = (id: string) => ({ table: "cockpit_comment_messages", row: id, column: "body.text" });

type Head = { target?: { kind?: string; words?: { quote?: unknown } } };
type Message = { text?: unknown };

/** The comment's JSON with its quote sealed. A text is always sealed, whatever it looks like: nothing here decides from its form. */
export function sealHead(body: string, id: string, seals: Sealer): string {
  const head = JSON.parse(body) as Head;
  const words = head.target?.kind === "words" ? head.target.words : undefined;
  if (words && typeof words.quote === "string") {
    words.quote = seals.seal(words.quote, HEAD(id));
    return JSON.stringify(head);
  }
  return body;
}
export function openHead(body: string, id: string, seals: Sealer): string {
  const head = JSON.parse(body) as Head;
  const words = head.target?.kind === "words" ? head.target.words : undefined;
  if (words && typeof words.quote === "string") words.quote = seals.reveal(words.quote, HEAD(id));
  return JSON.stringify(head);
}
export function sealMessage(body: string, id: string, seals: Sealer): string {
  const message = JSON.parse(body) as Message;
  if (typeof message.text === "string") {
    message.text = seals.seal(message.text, MESSAGE(id));
    return JSON.stringify(message);
  }
  return body;
}
export function openMessage(body: string, id: string, seals: Sealer): string {
  const message = JSON.parse(body) as Message;
  if (typeof message.text === "string") message.text = seals.reveal(message.text, MESSAGE(id));
  return JSON.stringify(message);
}

/** For the one-time pass over rows an earlier build wrote: the same, except that a value that already opens in its place
 * (a row an unreleased build sealed) is left as it is. Authenticated, never guessed from the text's form. */
export function sealEarlierHead(body: string, id: string, seals: Sealer): string {
  const head = JSON.parse(body) as Head;
  const words = head.target?.kind === "words" ? head.target.words : undefined;
  return words && typeof words.quote === "string" && seals.opens(words.quote, HEAD(id)) ? body : sealHead(body, id, seals);
}
export function sealEarlierMessage(body: string, id: string, seals: Sealer): string {
  const message = JSON.parse(body) as Message;
  return typeof message.text === "string" && seals.opens(message.text, MESSAGE(id)) ? body : sealMessage(body, id, seals);
}
