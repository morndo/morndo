const HEADINGS = ["Since the last brief", "Next"] as const;
const APP_LINK = /^morndo:\/\/(?:(?:dev|gtm)\/)?(?:lane|decision|topic)\/[a-z0-9][a-z0-9-]{0,199}$/;
const LINK = /\[([^\][\n]+)\]\(([^\s()]+)\)/g;

function allowedLink(link: string): boolean {
  if (APP_LINK.test(link)) return true;
  try {
    const url = new URL(link);
    return /^https:\/\//.test(link) && url.protocol === "https:" && !!url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}

export type BriefCopy = { lede: string; blocks: { heading: string; markdown: string }[] };
type Checked = { ok: true; copy: BriefCopy; warnings: string[] } | { ok: false; error: string };

export function checkBriefCopy(raw: string): Checked {
  if (Buffer.byteLength(raw) > 16_384) return { ok: false, error: "line 1: use at most 16 KiB of Markdown." };
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const warnings: string[] = [];
  const blocks: BriefCopy["blocks"] = [];
  const lede = lines[0]?.trim() ?? "";
  let words = 0, bullets = 0;
  const fail = (index: number, message: string): Checked => ({ ok: false, error: `line ${index + 1}: ${message}` });
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (!line && index > 0) continue;
    if (/^#/.test(line)) {
      const expected = HEADINGS[blocks.length];
      if (index === 0 || !expected || line !== `## ${expected}`) {
        return fail(index, "only the headings Since the last brief and Next, in that order.");
      }
      blocks.push({ heading: expected, markdown: "" });
      continue;
    }
    const control = Array.from(rawLine).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
    if (control || /[<>]/.test(line) || /!\[|\||`|^>|^\s{2,}\S|^[-*_]{3,}$/.test(rawLine)) {
      return fail(index, "use plain Markdown without HTML, pictures, tables, code or nested lists.");
    }
    const links = [...line.matchAll(LINK)];
    const visible = line.replace(LINK, "$1");
    const unlinked = line.replace(LINK, "");
    if (links.some(link => !allowedLink(link[2]!)) || /\]\s*\(|\]\s*\[|^\[[^\]]+\]:|(?:https?:\/\/|morndo:\/\/)/i.test(unlinked)) {
      return fail(index, "use a Markdown link to HTTPS or a lane, decision or topic in the app.");
    }
    const bullet = /^(?:[-*+] |\d+[.)] )/.exec(line)?.[0];
    words += visible.slice(bullet?.length ?? 0).trim().split(/\s+/).filter(Boolean).length;
    if (words > 200) return fail(index, "use at most 200 words.");
    if (index === 0) {
      if (bullet || !/[.!?]$/.test(visible) || /[.!?]\s+\p{Lu}/u.test(visible)) {
        return fail(index, "start with one sentence that says the result.");
      }
      continue;
    }
    const block = blocks.at(-1);
    if (!block) return fail(index, "put this under Since the last brief or Next.");
    if (bullet && ++bullets > 10) return fail(index, "use at most ten bullets.");
    if (bullet && links.length === 0) warnings.push(`line ${index + 1}: add a link if there is one.`);
    const previous = lines[index - 1]?.trim();
    block.markdown += (block.markdown ? (previous ? "\n" : "\n\n") : "") + line;
  }
  if (blocks.length !== HEADINGS.length || blocks.some(block => !block.markdown)) {
    return fail(lines.length - 1, "include text under Since the last brief and Next.");
  }
  return { ok: true, copy: { lede, blocks }, warnings };
}
