// Shared kernel: identifiers and small helpers only. No I/O, no clock of its own: callers pass `now` (ms since epoch).

export type EndpointId = string & { readonly __brand: "EndpointId" };
export type PairingTokenId = string & { readonly __brand: "PairingTokenId" };
export type SessionId = string & { readonly __brand: "SessionId" };
export type WorkerId = string & { readonly __brand: "WorkerId" };

export const endpointId = (s: string) => s as EndpointId;
export const pairingTokenId = (s: string) => s as PairingTokenId;
export const sessionId = (s: string) => s as SessionId;
export const workerId = (s: string) => s as WorkerId;

export type Ok<T> = { ok: true; value: T };
export type Err<E> = { ok: false; error: E };
export type Result<T, E> = Ok<T> | Err<E>;
export const ok = <T>(value: T): Ok<T> => ({ ok: true, value });
export const err = <E>(error: E): Err<E> => ({ ok: false, error });

// The default of every switch over a union (ADR-0008, A3; design reference: Signal-Desktop's missingCaseError). Only
// `never` fits, so a union member the switch forgets is a compile error; data the types ruled out (a newer peer, a
// bad cast) throws with the value instead of passing silently.
export function unreachable(x: never): never {
  let shown: string;
  try { shown = JSON.stringify(x) ?? String(x); } catch { shown = String(x); }
  throw new TypeError(`Unhandled case: ${shown}`);
}

// The first `n` UTF-16 units of `text`, never ending inside a character: a cut that would split a surrogate pair (an
// emoji, say) ends one unit earlier (validated review finding #8 of PR #11).
export function cutText(text: string, n: number): string {
  if (n >= text.length) return text;
  const end = n > 0 && /[\uD800-\uDBFF]/.test(text.charAt(n - 1)) ? n - 1 : n;
  return text.slice(0, Math.max(0, end));
}

// Keep the words of inline links, emphasis and code for plain-text previews.
export function stripInlineMarkdown(text: string, { trimLeadingMarkers = false } = {}): string {
  const fences = [...text.matchAll(/`+/g)];
  const closing = new Map<number, number>();
  const nextByLength = new Map<number, number>();
  // Index the next matching run once so unmatched fences never rescan the remaining text.
  for (let i = fences.length - 1; i >= 0; i--) {
    const fence = fences[i]!;
    let before = fence.index;
    while (text[before - 1] === "\\") before--;
    const length = fence[0].length;
    const next = nextByLength.get(length - (fence.index - before) % 2);
    if (next !== undefined) closing.set(i, next);
    nextByLength.set(length, i);
  }

  const tokens: string[] = [];
  const code: string[] = [];
  // Double literal NULs so they remain distinct from the numbered placeholders.
  const escapeNuls = (literal: string) => literal.replaceAll("\0", "\0\0");
  let from = 0;
  for (let i = 0; i < fences.length; i++) {
    const next = closing.get(i);
    if (next === undefined) continue;
    const opener = fences[i]!;
    const closer = fences[next]!;
    const contentStart = opener.index + opener[0].length;
    const openingStart = contentStart - closer[0].length;
    tokens.push(escapeNuls(text.slice(from, openingStart)), `\0${code.length}\0`);
    code.push(text.slice(contentStart, closer.index));
    from = closer.index + closer[0].length;
    i = next;
  }
  tokens.push(escapeNuls(text.slice(from)));

  // Apply the preview rules while code is opaque, including when a link or emphasis wraps it.
  const plain = tokens.join("")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(^|[^\w\\])(\*{1,3}|_{1,3})([^\s*_].*?[^\s*_]|[^\s*_])\2(?=$|[^\w])/g, "$1$3");
  return (trimLeadingMarkers ? plain.replace(/^[`*_]+/, "") : plain)
    .replace(/\0(\d*)\0/g, (_, index: string) => index === "" ? "\0" : code[Number(index)]!);
}
