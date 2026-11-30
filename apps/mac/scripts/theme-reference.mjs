// Writes MorndoTests/ThemeReference.swift: what Chrome draws for the mock-up's workspace-colour formulas
// (docs/design/cockpit/src/shell.html, `:root[data-theme]`), read back from a canvas, for moss and iris at strength 0,
// 55 and 100, and for each hue's swatch and preview. The Swift derivation (Design/ThemeColors.swift) is tested against it.
// usage: node apps/mac/scripts/theme-reference.mjs   (needs `playwright` and its Chromium; PLAYWRIGHT=<path to its index.mjs> if it is not installed here)
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT ?? "playwright");
const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const shell = readFileSync(join(root, "docs/design/cockpit/src/shell.html"), "utf8").split("\n");
const start = shell.findIndex((line, i) => line === ":root[data-theme]{" && shell[i + 1].includes("--cf"));
if (start < 0) throw new Error("the theme block of shell.html moved");
const css = shell.slice(start, start + 12).join("\n");
const hues = { ember: 48, sand: 85, moss: 150, tide: 200, sky: 250, iris: 295, rose: 5 };
const names = ["frame", "tile", "tile-on", "row-hover", "row-on", "bg", "surface", "raised", "field", "line", "line-2", "line-soft", "edge", "edge-2", "accent", "sun", "ink", "ink-hover", "ink-fg"];

const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ viewport: { width: 400, height: 300 } })).newPage();
await page.setContent(`<style>${css}</style><body></body>`);
const themes = {};
for (const theme of ["moss", "iris"]) for (const k of [0, 0.55, 1]) {
  themes[`${theme}@${Math.round(k * 100)}`] = await page.evaluate(([theme, h, k, names]) => {
    const html = document.documentElement;
    html.dataset.theme = theme;
    html.style.setProperty("--h", h);
    html.style.setProperty("--k", k);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { colorSpace: "srgb", willReadFrequently: true });
    const read = color => { context.clearRect(0, 0, 1, 1); context.fillStyle = "#000"; context.fillStyle = color; context.fillRect(0, 0, 1, 1); return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3); };
    const out = {};
    const el = document.createElement("div");
    document.body.append(el);
    for (const name of names) { el.style.background = `var(--${name})`; out[name] = read(getComputedStyle(el).backgroundColor); }
    // The frame's gradient stops, as --frame-bg writes them.
    const cf = 0.018 + 0.045 * k;
    out["frame-bg-0"] = read(`oklch(.262 ${cf * 1.2} ${h})`);
    out["frame-bg-1"] = read(`oklch(.228 ${cf} ${h + 14})`);
    el.remove();
    return out;
  }, [theme, hues[theme], k, names]);
}
const fixed = {};
for (const [theme, h] of Object.entries(hues)) fixed[theme] = await page.evaluate(h => {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { colorSpace: "srgb", willReadFrequently: true });
  const read = color => { context.clearRect(0, 0, 1, 1); context.fillStyle = color; context.fillRect(0, 0, 1, 1); return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3); };
  return { swatch0: read(`oklch(.87 .12 ${h})`), swatch1: read(`oklch(.44 .09 ${h})`), pv0: read(`oklch(.27 .06 ${h})`), pv1: read(`oklch(.225 .05 ${h + 14})`),
           pvIn: read(`oklch(.17 .022 ${h})`), pvAccent: read(`oklch(.87 .13 ${h})`), pvLine: read(`oklch(.42 .05 ${h})`) };
}, h);
await browser.close();

let out = `// What Chrome draws for the mock-up's theme formulas (docs/design/cockpit/src/shell.html, \`:root[data-theme]\`): each colour read
// back from a canvas (\`fillStyle = oklch(...)\`, \`getImageData\`) with the hue and \`--k\` set as the page sets them. They are
// numbers, not names or text. Regenerate with \`node apps/mac/scripts/theme-reference.mjs\` (headless Chromium).

enum ThemeReference {
    /// Moss (hue 150) and Iris (295) at strength 0, 55 and 100: the token, then red, green and blue as 0 to 255.
    static let tokens: [String: [String: [Int]]] = [\n`;
for (const [key, tokens] of Object.entries(themes)) {
  out += `        "${key}": [\n`;
  for (const [name, rgb] of Object.entries(tokens)) out += `            "${name}": [${rgb.join(", ")}],\n`;
  out += "        ],\n";
}
out += "    ]\n\n    /// The swatch and the preview colours of each hue (they do not depend on the strength).\n    static let fixed: [String: [String: [Int]]] = [\n";
for (const [theme, colors] of Object.entries(fixed)) out += `        "${theme}": [${Object.entries(colors).map(([name, rgb]) => `"${name}": [${rgb.join(", ")}]`).join(", ")}],\n`;
out += "    ]\n}\n";
writeFileSync(join(root, "apps/mac/MorndoTests/ThemeReference.swift"), out);
console.log("wrote ThemeReference.swift");
