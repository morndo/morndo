// Writes apps/mac/Morndo/Resources/Icons.xcassets from the design's icons: the symbols of the sprite in
// docs/design/cockpit/src/shell.html, then every file of docs/design/cockpit/icons/ whose name the sprite lacks. Each
// becomes a template vector image named icon-<id>. `icons.ts --check` exits 1 when the catalogue differs from a fresh one.
//
// The design draws icons in `currentColor`; the catalogue needs a real colour, and a template image is tinted by the
// view that shows it, so the stroke and fill are black here.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const shell = join(root, "docs/design/cockpit/src/shell.html");
const iconsDir = join(root, "docs/design/cockpit/icons");
const out = join(root, "apps/mac/Morndo/Resources/Icons.xcassets");

const BASE = 'fill="none" stroke="#000000" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"';
const black = (text: string): string => text.replaceAll("currentColor", "#000000");

function symbols(): Map<string, string> {
  const found = new Map<string, string>();
  const html = readFileSync(shell, "utf8");
  for (const match of html.matchAll(/<symbol id="([^"]+)" viewBox="([^"]+)">([\s\S]*?)<\/symbol>/g)) {
    const [, id, box, inner] = match;
    const [, , width, height] = box!.split(" ");
    found.set(id!, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}" width="${width}" height="${height}" ${BASE}>${black(inner!)}</svg>\n`);
  }
  for (const file of readdirSync(iconsDir).filter(name => name.endsWith(".svg") && name !== "sprite.svg").sort()) {
    const id = file.slice(0, -4);
    if (found.has(id)) continue;
    const svg = readFileSync(join(iconsDir, file), "utf8").trim();
    found.set(id, black(svg).replace(/ width="[^"]*"| height="[^"]*"/g, "").replace("<svg ", '<svg width="24" height="24" ') + "\n");
  }
  return found;
}

const contents = (id: string): string => `${JSON.stringify({
  images: [{ filename: `${id}.svg`, idiom: "universal" }],
  info: { author: "xcode", version: 1 },
  properties: { "preserves-vector-representation": true, "template-rendering-intent": "template" },
}, null, 2)}\n`;

function expected(): Map<string, string> {
  const files = new Map<string, string>();
  files.set("Contents.json", `${JSON.stringify({ info: { author: "xcode", version: 1 } }, null, 2)}\n`);
  for (const [id, svg] of symbols()) {
    files.set(`icon-${id}.imageset/Contents.json`, contents(`icon-${id}`));
    files.set(`icon-${id}.imageset/icon-${id}.svg`, svg);
  }
  return files;
}

const files = expected();
if (process.argv.includes("--check")) {
  const stale: string[] = [];
  for (const [path, text] of files) {
    const full = join(out, path);
    if (!existsSync(full) || readFileSync(full, "utf8") !== text) stale.push(path);
  }
  const have = existsSync(out) ? readdirSync(out).filter(name => name.endsWith(".imageset")) : [];
  for (const name of have) if (!files.has(`${name}/Contents.json`)) stale.push(name);
  if (stale.length) {
    console.error(`${out} is out of date (${stale.slice(0, 5).join(", ")}). Run node apps/mac/scripts/icons.ts`);
    process.exit(1);
  }
} else {
  rmSync(out, { recursive: true, force: true });
  for (const [path, text] of files) {
    mkdirSync(dirname(join(out, path)), { recursive: true });
    writeFileSync(join(out, path), text);
  }
}
