const HEADINGS = ["Since the last brief", "Next"] as const;
const APP_LINK = /^morndo:\/\/(?:(?:dev|gtm)\/)?(?:lane|decision|topic)\/[a-z0-9][a-z0-9-]{0,199}$/;
const LINK = /\[([^\][\n]+)\]\(([^\s()]+)\)/g;
const CODE_SPAN = /(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g;
const HTML = /<!--|<(?:\/?[a-z][\w:-]*(?:\s+[^<>]*)?\s*\/?|![^<>]*|\?[^<>]*)>/i;
const BULLET = /^(?:[-*+] |\d+[.)] )/;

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
  let activeBullet: { line: number; linked: boolean } | undefined;
  const finishBullet = () => {
    if (activeBullet && !activeBullet.linked) warnings.push(`line ${activeBullet.line}: add a link if there is one.`);
    activeBullet = undefined;
  };
  const fail = (index: number, message: string): Checked => ({ ok: false, error: `line ${index + 1}: ${message}` });
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (!line && index > 0) { finishBullet(); continue; }
    if (/^#{1,6}(?:\s|$)/.test(line)) {
      finishBullet();
      const expected = HEADINGS[blocks.length];
      if (index === 0 || !expected || line !== `## ${expected}`) {
        return fail(index, "only the headings Since the last brief and Next, in that order.");
      }
      blocks.push({ heading: expected, markdown: "" });
      continue;
    }
    const bullet = BULLET.exec(line)?.[0];
    const indent = /^ {2,}/.test(rawLine);
    const continuation = indent && !bullet && activeBullet !== undefined;
    if (!continuation) finishBullet();
    const plain = line.replace(CODE_SPAN, " ");
    const control = Array.from(rawLine).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
    if (control || HTML.test(plain) || /!\[|\||^>|^[-*_]{3,}$/.test(plain) || /^(?:`{3,}|~{3,})/.test(line) || (indent && bullet)) {
      return fail(index, "use plain Markdown without HTML, pictures, tables, quotes, code fences or nested bullets.");
    }
    const links = [...plain.matchAll(LINK)];
    const visible = line.replace(LINK, "$1");
    const unlinked = plain.replace(LINK, "");
    if (links.some(link => !allowedLink(link[2]!)) || /\]\s*\(|\]\s*\[|^\[[^\]]+\]:|(?:https?:\/\/|morndo:\/\/)/i.test(unlinked)) {
      return fail(index, "use a Markdown link to HTTPS or a lane, decision or topic in the app.");
    }
    const count = visible.slice(bullet?.length ?? 0).trim().split(/\s+/).filter(Boolean).length;
    words += count;
    if (index === 0) {
      if (!line || bullet || count > 40) return fail(index, "start with a result in one line of at most 40 words.");
      continue;
    }
    if (words > 200) return fail(index, "use at most 200 words.");
    const block = blocks.at(-1);
    if (!block) return fail(index, "put this under Since the last brief or Next.");
    if (bullet) {
      if (++bullets > 10) return fail(index, "use at most ten bullets.");
      activeBullet = { line: index + 1, linked: links.length > 0 };
    } else if (activeBullet && links.length) {
      activeBullet.linked = true;
    }
    const previous = lines[index - 1]?.trim();
    block.markdown += (block.markdown ? (previous ? "\n" : "\n\n") : "") + (continuation ? "  " : "") + line;
  }
  finishBullet();
  if (blocks.length !== HEADINGS.length || blocks.some(block => !block.markdown)) {
    return fail(lines.length - 1, "include text under Since the last brief and Next.");
  }
  return { ok: true, copy: { lede, blocks }, warnings };
}
