// A long paste, as the agent CLI writes it: `<pasted_content id="x">`, the text, `</pasted_content id="x">`. The hub's own
// typing is a bracketed paste (tmux.ts), so a long message from the app arrives like this.
const PASTED = /^<pasted_content id="([^"\n]+)">\n([\s\S]*)\n<\/pasted_content id="\1">$/;
// The prompt without its wrapper, when one wrapper with matching ids is the whole prompt; anything else as written.
export const unwrapPastedPrompt = (text: string) => PASTED.exec(text)?.[2]?.trim() ?? text;
// The manager's inbox (ADR-0010) types a line that carries no id of its own with a short visible one at the end of its
// first line (" ⟨m:7f3a9c⟩"), so it can tell its line in the transcript from a look-alike. The conversation shows the
// line as it was written, so its echo matches the Command that sent it (S8).
const INBOX_MARK = / ⟨m:([0-9a-f]{32}|[0-9a-f]{6})⟩(?=\n|$)/;
export function markManagerSend(text: string, receipt: string | undefined): string {
  if (!receipt) return text;
  const line = text.indexOf("\n");
  const end = line < 0 ? text.length : line;
  return text.slice(0, end) + ` ⟨m:${receipt}⟩` + text.slice(end);
}
export const managerEchoId = (body: string) => INBOX_MARK.exec(unwrapPastedPrompt(body.trim()))?.[1] ?? null;
export const stripManagerMark = (text: string) => text.replace(/ ?⟨m:[0-9a-f]{32}⟩/g, "").replace(INBOX_MARK, "");
