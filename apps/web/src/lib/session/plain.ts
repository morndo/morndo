// What a screen would not show, written out the way the hub writes a question list (session-asks.ts `said`):
// controls other than a line break and a tab become spaces, and a direction override, a zero-width character,
// a line separator or a default-ignorable character is written as \u{…}. Match emoji presentation selectors and
// joined pictographs together. The web build also targets browsers without Unicode sets (`v` regexes).
const PICTOGRAPH = String.raw`(?=\p{Emoji})\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?`;
const UNSEEN = new RegExp(
  String.raw`${PICTOGRAPH}(?:\u200D${PICTOGRAPH})+|\p{Emoji}\uFE0F|([\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029])`,
  "gu",
);
const visible = (s: string) => s.replace(UNSEEN, (match: string, hidden: string | undefined) =>
  hidden ? `\\u{${(hidden.codePointAt(0) ?? 0).toString(16).toUpperCase()}}` : match);

function uncoloured(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 0x1b && s[i + 1] === "[") {
      let j = i + 2;
      while (j < s.length && /[0-9;?]/.test(s[j] ?? "")) j++;
      while (j < s.length && /[ -/]/.test(s[j] ?? "")) j++;
      if (j < s.length && /[@-~]/.test(s[j] ?? "")) { i = j; continue; }
    }
    out += s[i] ?? "";
  }
  return out;
}

export const plain = (s: string) => visible(uncoloured(s).replace(/\p{Cc}/gu, " ")).replace(/\s+/g, " ").trim();

// Who settled a request, in the lane's words (the Mac lane's note for the same event).
export function resolutionNote(by: string | null | undefined, resolution: string): string {
  if (resolution === "cancelled") return "Request cancelled.";
  if (resolution === "withdrawn") return "Request withdrawn.";
  if (!by) return "Request answered.";
  // Every relay operation runs as the one principal, and on the web that principal is the person reading.
  if (by.toLowerCase() === "owner") return "Answered by you.";
  const name = plain(by.split("-").filter(part => part.length > 0).map(part => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()).join(" "));
  return `Answered by ${name}.`;
}
