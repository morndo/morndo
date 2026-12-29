const HEADINGS = ["Since the last brief", "Next"] as const;
const APP_LINK = /^morndo:\/\/(?:(?:dev|gtm)\/)?(?:lane|decision|topic)\/[a-z0-9][a-z0-9-]{0,199}$/;
// Labels stop at either bracket. A destination cannot cross another link's opening parenthesis.
const LINK = /\[([^\][\n]+)\]\(([^\s()]+)\)/g;
// A candidate tag ends at the first angle bracket, so failed candidates cannot overlap.
const HTML = /<[A-Za-z/!?][^<>]*>/g;
const BARE_ADDRESS = /(?:https?:\/\/|morndo:\/\/)[^\s]*/gi;
const controlCharacter = (char: string) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127;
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

// CommonMark closes a span with the next full run of the same length. Outside a span
// an escape takes the first backtick out of its run; inside, the full run still counts.
function withoutCode(line: string): string {
  const runs: { start: number; end: number; escaped: boolean }[] = [];
  let slashes = 0;
  for (let i = 0; i < line.length;) {
    const char = line[i++];
    if (char === "`") {
      const start = i - 1;
      while (line[i] === "`") i++;
      runs.push({ start, end: i, escaped: slashes % 2 !== 0 });
    }
    slashes = char === "\\" ? slashes + 1 : 0;
  }
  const next = new Map<number, number>();
  const closes: (number | undefined)[] = new Array(runs.length);
  for (let i = runs.length - 1; i >= 0; i--) {
    const { start, end, escaped } = runs[i]!;
    closes[i] = next.get(end - start - Number(escaped));
    next.set(end - start, i);
  }
  const parts: string[] = [];
  let copied = 0;
  for (let i = 0; i < runs.length; i++) {
    const close = closes[i];
    if (close === undefined) continue;
    const run = runs[i]!;
    parts.push(line.slice(copied, run.start + Number(run.escaped)), " ");
    copied = runs[close]!.end;
    i = close;
  }
  return parts.length === 0 ? line : parts.join("") + line.slice(copied);
}

/** Quote a fact title as a single safe Markdown label, even if it originally contained markup. */
export function briefFactLine(title: string, link: string): string {
  const clean = Array.from(title, char => controlCharacter(char) ? " " : char).join("")
    .replace(/[\][\\|`]/g, " ").replace(BARE_ADDRESS, " ").replace(HTML, " ")
    .trim().split(/\s+/);
  const words = clean.length > 48 ? [...clean.slice(0, 36), "…", ...clean.slice(-12)] : clean;
  const chars = Array.from(words.join(" "));
  const label = (chars.length > 512 ? chars.slice(0, 360).join("") + " … " + chars.slice(-120).join("") : chars.join(""))
    .replace(HTML, " ").trim() || "Work item";
  return /^[^\s()<>|`]+$/.test(link) && allowedLink(link) ? `- [${label}](${link})` : `- ${label}`;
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
    const plain = withoutCode(line);
    const control = Array.from(rawLine).some(controlCharacter);
    if (control || plain.search(HTML) !== -1 || /!\[|\||^>|^[-*_]{3,}$/.test(plain) || /^(?:`{3,}|~{3,})/.test(line) || (indent && bullet)) {
      return fail(index, "use plain Markdown without HTML, pictures, tables, quotes, code fences or nested bullets.");
    }
    const links = [...plain.matchAll(LINK)];
    const visible = line.replace(LINK, "$1");
    const unlinked = plain.replace(LINK, "");
    if (links.some(link => !allowedLink(link[2]!)) || /\]\s*[([]|^\[[^\]]+\]:/.test(unlinked) || unlinked.search(BARE_ADDRESS) !== -1) {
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
