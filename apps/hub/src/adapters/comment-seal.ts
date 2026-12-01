// Sealing the text a comment holds (H37). In the stored JSON only the text fields are sealed (a message's `text`, a words
// comment's `target.words.quote`), so `json_extract(body, '$.author.kind')` and the rest keep working. The row id the value
// is bound to is the row's own id column, not the one inside the JSON.
import { isSealed, type Sealer } from "./record-seal.ts";

const HEAD = (id: string) => ({ table: "cockpit_comments", row: id, column: "body.target.words.quote" });
const MESSAGE = (id: string) => ({ table: "cockpit_comment_messages", row: id, column: "body.text" });

type Head = { target?: { kind?: string; words?: { quote?: unknown } } };
type Message = { text?: unknown };

/** The comment's JSON with its quote sealed (already sealed: unchanged). */
export function sealHead(body: string, id: string, seals: Sealer): string {
  const head = JSON.parse(body) as Head;
  const words = head.target?.kind === "words" ? head.target.words : undefined;
  if (words && typeof words.quote === "string" && !isSealed(words.quote)) {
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
  if (typeof message.text === "string" && !isSealed(message.text)) {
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
