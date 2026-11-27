// Writes apps/mac/Morndo/Generated/Tokens.swift from the first :root block of docs/design/cockpit/src/shell.html: the
// design's colours, type scale, line heights, space, radii, control sizes, shadows and motion, so the app and the
// mockups share one source. `tokens.ts --check` exits 1 when the file differs from a fresh generation.
// `--source <html>` and `--out <file>` read and write other files (the tests use them).

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const argument = (name: string): string | undefined => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const sourcePath = argument("--source") ?? join(root, "docs/design/cockpit/src/shell.html");
const outPath = argument("--out") ?? join(root, "apps/mac/Morndo/Generated/Tokens.swift");
const header = "// Generated from docs/design/cockpit/src/shell.html by apps/mac/scripts/tokens.ts. Do not edit.\n";

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

/** The declarations of the first `:root{...}` block, in order. */
function declarations(html: string): [string, string][] {
  const start = html.indexOf(":root{");
  if (start < 0) fail("no :root block in the source");
  const end = html.indexOf("\n}", start);
  const block = html.slice(start + ":root{".length, html.indexOf("}", end < 0 ? start : start));
  const text = (end >= 0 ? html.slice(start + ":root{".length, end) : block).replace(/\/\*[\s\S]*?\*\//g, "");
  const found: [string, string][] = [];
  for (const part of splitDeclarations(text)) {
    const colon = part.indexOf(":");
    if (colon < 0 || !part.trim().startsWith("--")) continue;
    found.push([part.slice(0, colon).trim().slice(2), part.slice(colon + 1).trim()]);
  }
  return found;
}

/** Splits on semicolons that are not inside parentheses or quotes. */
function splitDeclarations(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let current = "";
  for (const char of text) {
    if (quote) { if (char === quote) quote = ""; current += char; continue; }
    if (char === '"' || char === "'") { quote = char; current += char; continue; }
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === ";" && depth === 0) { parts.push(current); current = ""; continue; }
    current += char;
  }
  if (current.trim()) parts.push(current);
  return parts;
}

const camel = (name: string): string => name.replace(/-([a-z0-9])/g, (_match, char: string) => char.toUpperCase());

const isColour = (value: string): boolean => /^#[0-9a-fA-F]{3,8}$/.test(value) || /^rgba?\(/.test(value);
const number = (value: number): string => (Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(6))));

function colour(value: string): string {
  const hex = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(value);
  if (hex) {
    const digits = hex[1]!.length === 3 ? hex[1]!.split("").map(char => char + char).join("") : hex[1]!;
    return `RGBA(hex: 0x${digits.toUpperCase()})`;
  }
  const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(value);
  if (rgba) return `RGBA(red: ${number(Number(rgba[1]))}, green: ${number(Number(rgba[2]))}, blue: ${number(Number(rgba[3]))}, alpha: ${number(rgba[4] === undefined ? 1 : Number(rgba[4]))})`;
  return fail(`not a colour: ${value}`);
}

function shadow(value: string): string {
  const layers = splitTop(value).map(layer => {
    const match = /^(-?[\d.]+)(?:px)?\s+(-?[\d.]+)(?:px)?\s+(-?[\d.]+)(?:px)?\s+(rgba?\([^)]*\))$/.exec(layer.trim());
    if (!match) return fail(`not a shadow: ${layer}`);
    return `ShadowLayer(x: ${number(Number(match![1]))}, y: ${number(Number(match![2]))}, blur: ${number(Number(match![3]))}, color: ${colour(match![4]!)})`;
  });
  return `[${layers.join(", ")}]`;
}

/** Splits on commas outside parentheses. */
function splitTop(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of value) {
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === "," && depth === 0) { parts.push(current); current = ""; continue; }
    current += char;
  }
  parts.push(current);
  return parts;
}

export function generate(html: string): string {
  const entries = declarations(html);
  const values = new Map(entries);
  const resolve = (value: string, seen: string[] = []): string => {
    const reference = /^var\(--([a-z0-9-]+)\)$/.exec(value);
    if (!reference) return value;
    const name = reference[1]!;
    if (seen.includes(name)) return fail(`--${name} refers to itself`);
    const target = values.get(name);
    if (target === undefined) return fail(`--${name} is not defined (used by ${seen.at(-1) ?? "a token"})`);
    return resolve(target, [...seen, name]);
  };

  const groups: Record<string, string[]> = { Color: [], FontSize: [], LineHeight: [], Space: [], Radius: [], Size: [], Shadow: [], Duration: [], Easing: [], Family: [] };
  for (const [name, raw] of entries) {
    const swift = camel(name);
    const reference = /^var\(--([a-z0-9-]+)\)$/.exec(raw);
    const value = resolve(raw);
    if (name === "serif" || name === "sans" || name === "mono") {
      const first = /^"([^"]+)"|^([A-Za-z-]+)/.exec(value);
      groups.Family!.push(`        static let ${swift} = ${JSON.stringify(first?.[1] ?? first?.[2] ?? fail(`--${name}: no family`))}`);
    } else if (isColour(value)) {
      groups.Color!.push(reference && isColour(resolve(raw)) ? `        static let ${swift} = ${camel(reference[1]!)}` : `        static let ${swift} = ${colour(value)}`);
    } else if (name.startsWith("fs-")) groups.FontSize!.push(`        static let ${swift}: Double = ${number(parseFloat(value))}`);
    else if (name.startsWith("lh-")) groups.LineHeight!.push(`        static let ${swift}: Double = ${number(parseFloat(value))}`);
    else if (name.startsWith("sp-")) groups.Space!.push(`        static let ${swift}: Double = ${number(parseFloat(value))}`);
    else if (name.startsWith("r-")) groups.Radius!.push(`        static let ${swift}: Double = ${number(parseFloat(value))}`);
    else if (name.startsWith("h-") || name.startsWith("w-")) groups.Size!.push(`        static let ${swift}: Double = ${number(parseFloat(value))}`);
    else if (name.startsWith("sh-")) groups.Shadow!.push(`        static let ${swift} = ${shadow(value)}`);
    else if (name.startsWith("t-")) groups.Duration!.push(`        static let ${swift}: Double = ${number(value.endsWith("ms") ? parseFloat(value) / 1000 : parseFloat(value))}`);
    else if (name.startsWith("ease")) {
      const curve = /^cubic-bezier\(([^)]+)\)$/.exec(value);
      if (!curve) fail(`--${name}: not a cubic-bezier: ${value}`);
      groups.Easing!.push(`        static let ${swift} = CubicBezier(${curve![1]!.split(",").map(item => number(Number(item.trim()))).join(", ")})`);
    } else fail(`--${name}: a token this generator does not place (${value})`);
  }

  const body = Object.entries(groups)
    .filter(([, lines]) => lines.length)
    .map(([group, lines]) => `    enum ${group} {\n${lines.join("\n")}\n    }`)
    .join("\n\n");
  return `${header}
/// A colour as the design states it: 0 to 255 for red, green and blue, 0 to 1 for alpha.
struct RGBA: Hashable, Sendable {
    var red: Double
    var green: Double
    var blue: Double
    var alpha: Double

    init(red: Double, green: Double, blue: Double, alpha: Double = 1) {
        self.red = red
        self.green = green
        self.blue = blue
        self.alpha = alpha
    }

    init(hex: UInt32) {
        self.init(red: Double((hex >> 16) & 0xFF), green: Double((hex >> 8) & 0xFF), blue: Double(hex & 0xFF))
    }
}

/// One layer of a shadow.
struct ShadowLayer: Hashable, Sendable {
    var x: Double
    var y: Double
    var blur: Double
    var color: RGBA
}

/// A cubic Bezier easing curve, as CSS writes it.
struct CubicBezier: Hashable, Sendable {
    var x1: Double
    var y1: Double
    var x2: Double
    var y2: Double

    init(_ x1: Double, _ y1: Double, _ x2: Double, _ y2: Double) {
        self.x1 = x1
        self.y1 = y1
        self.x2 = x2
        self.y2 = y2
    }
}

/// The design's tokens (docs/design/cockpit/README.md, "Design tokens"). Lengths are in points; the mockups' pixels.
enum Tokens {
${body}
}
`;
}

const fresh = generate(readFileSync(sourcePath, "utf8"));
if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(outPath, "utf8");
  } catch {
    current = "";
  }
  if (current !== fresh) {
    console.error(`${outPath} is out of date. Run node apps/mac/scripts/tokens.ts`);
    process.exit(1);
  }
} else {
  writeFileSync(outPath, fresh);
}
