import { utf8ByteLength } from "./transcription.ts";

// The CLI's v1 snapshot. Text is preserved as exact UTF-8 by the signer.
export type Letter = {
  purpose: "letter-send";
  version: 1;
  sender_line: string;
  receiver_line: string;
  id: string;
  thread: string;
  subject: string;
  reply: string | null;
  body: string;
};

export type LetterApproval = { letter: Letter; nonce: string; expires_at: number; signature: string };
export const LETTER_APPROVAL_SECONDS = 3600;
// The receiver allows an already mailed envelope this long past signing expiry.
export const LETTER_RECEIPT_GRACE_SECONDS = 300;
export type LetterAnswerContext = { subject: string; opening: string };
export type LetterSummary = Pick<Letter, "subject" | "sender_line" | "receiver_line">;
export const letterSummary = ({ subject, sender_line, receiver_line }: LetterSummary): LetterSummary =>
  ({ subject, sender_line, receiver_line });
export const LETTER_TOPIC = /^Letter 1-(?:[\da-f]{16}|[\da-f]{48})$/i;
export const SIGN_LETTER = "This letter needs the next version of Morndo for Mac. Nothing was sent.";
const keys = ["purpose", "version", "sender_line", "receiver_line", "id", "thread", "subject", "reply", "body"] as const;
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const id = /^[a-f0-9]{16}$/i;
const address = (s: string) => s.length <= 64 && /^[a-z\d][a-z\d._-]*@[a-z\d][a-z\d._-]*$/.test(s);
export const letterLine = (v: unknown): v is string => {
  if (typeof v !== "string") return false;
  const [name, code, extra] = v.split("#");
  return extra === undefined && address(name!) && /^[0-9abcdefghjkmnpqrstvwxyz]{25}[048cgmrw]$/.test(code ?? "");
};
const reference = (v: unknown) => {
  if (typeof v !== "string") return false;
  const [first, second, extra] = v.split("/");
  return extra === undefined && (second === undefined ? id.test(first!) : address(first!) && id.test(second));
};
const size = (v: unknown, min: number, max: number) => typeof v === "string" &&
  v.length >= min && v.length <= max && v.isWellFormed() && utf8ByteLength(v) <= max;
export function isLetter(v: unknown): v is Letter {
  return object(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k)) &&
    v.purpose === "letter-send" && v.version === 1 && letterLine(v.sender_line) && letterLine(v.receiver_line) &&
    typeof v.id === "string" && id.test(v.id) && reference(v.thread) && (v.reply === null || reference(v.reply)) &&
    size(v.subject, 0, 200) && size(v.body, 1, 8192) && !/\p{Co}/u.test(String(v.subject) + String(v.body));
}
export const sameLetter = (a: Letter, b: Letter) => keys.every(k => a[k] === b[k]);
export const letterHasRedactedField = (letter: Letter, redact: (text: string) => string) =>
  keys.some(key => {
    const value = letter[key];
    return typeof value === "string" && redact(value) !== value;
  });

// Shape only. morndo-post verifies the signature against the pinned owner key.
export function isLetterApproval(v: unknown): v is LetterApproval {
  return object(v) && Object.keys(v).length === 4 && isLetter(v.letter) &&
    typeof v.nonce === "string" && /^[A-Za-z0-9+/]{43}=$/.test(v.nonce) &&
    typeof v.expires_at === "number" && Number.isSafeInteger(v.expires_at) && v.expires_at > 0 &&
    typeof v.signature === "string" && v.signature.length >= 12 && v.signature.length <= 96 &&
    v.signature.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(v.signature);
}
export const LETTER_REASONS = {
  draft_changed: "draft changed",
  signature_expired: "signature expired",
  stopped: "letters stopped",
  mailbox_unreachable: "mailbox not reachable (still trying)",
  mailbox_receipt_pending: "waiting for a timed mailbox receipt (still trying)",
  mailbox_busy: "mailbox has reached a limit (still trying)",
  unanswered: "nobody answered in time",
  declined: "owner chose not to send",
  wrong_owner: "owner signature refused",
  approval_refused: "letter approval refused",
} as const;
export type LetterReason = keyof typeof LETTER_REASONS;
export type LetterDelivery = {
  state: "open" | "on_its_way" | "sent" | "not_sent";
  reason: LetterReason | null;
  accepted_at: number | null;
  deliverable_until?: number | null;
};
export function letterCanStillArrive(until: number | null | undefined, now: number): until is number {
  return typeof until === "number" && until > 0 && until >= Math.floor(now / 1000);
}
export function letterNote(delivery: LetterDelivery): string {
  if (delivery.state === "open") return "";
  if (delivery.state === "sent") return "Letter sent";
  if (delivery.reason === null) return "On its way";
  const until = delivery.deliverable_until;
  const time = typeof until === "number" && until > 0 && until <= 8.64e12
    ? " · Can still be delivered until " + new Date(until * 1000).toISOString()
    : "";
  return "Not sent: " + LETTER_REASONS[delivery.reason] + time;
}
