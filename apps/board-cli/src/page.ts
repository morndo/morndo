import type { DefaultTreeAdapterTypes } from "parse5";

export const pageLink = (slug: string) => `morndo://page/${slug}`;

export function pageRefusal(error: unknown): string | undefined {
  switch (error) {
    case "bad_request": return "send one UTF-8 HTML document";
    case "bad_slug": return "use a slug of 1 to 64 lowercase letters, digits or hyphens, starting with a letter or digit";
    case "bad_title": return "give the page a one-line title of 1 to 120 characters";
    case "not_yours": return "that page belongs to another lane";
    case "not_allowed": return "this token isn't allowed to use pages";
    case "page_not_found": return "no such page";
    case "too_many_pages": return "the hub holds at most 100 pages, so remove a page before adding another";
    case "page_key_shape": return "this page holds something that looks like a key; take it out";
    case "page_too_large": return "the page can hold at most 4 MiB of UTF-8 HTML";
    case "updating": return "the hub is applying an update, try again in a moment";
    case "no such route": return "This hub has no pages yet";
    default: return undefined;
  }
}

const inert = new Set(["head", "script", "style", "template", "noscript", "canvas", "iframe", "object", "embed", "frame",
  "defs", "title", "desc", "symbol", "clipPath", "mask", "pattern", "marker"]);
const drawing = new Set(["path", "rect", "circle", "ellipse", "line", "polygon", "polyline", "use"]);
const dataUrl = (value: string) => /^data:/i.test(value.trim());
const blocked = (value: string) => Boolean(value.trim()) && !dataUrl(value) && !value.trimStart().startsWith("#");

function srcset(value: string): string[] {
  const sources: string[] = [];
  // A URL in srcset can contain commas, including the comma in a data URL. Skip the descriptor separately.
  const word = /[\s,]*([^\s]+)/gy;
  for (let match = word.exec(value); match; match = word.exec(value)) {
    const url = match[1]!;
    sources.push(url.replace(/,+$/, ""));
    if (url.endsWith(",")) continue;
    const comma = value.indexOf(",", word.lastIndex);
    if (comma < 0) break;
    word.lastIndex = comma + 1;
  }
  return sources;
}

function cssAssets(css: string): { styles: boolean; pictures: boolean; embeddedPicture: boolean } {
  const references = /@import\s+(?:"([^"]*)"|'([^']*)')|(@import\s+)?url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]+))\s*\)/gi;
  let styles = false, pictures = false, embeddedPicture = false;
  for (const [, quoted, single, imported, url, singleUrl, bareUrl] of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(references)) {
    const value = quoted ?? single ?? url ?? singleUrl ?? bareUrl ?? "";
    if (quoted !== undefined || single !== undefined || imported !== undefined) styles ||= blocked(value);
    else {
      pictures ||= blocked(value);
      embeddedPicture ||= /^data:image\//i.test(value.trim());
    }
  }
  return { styles, pictures, embeddedPicture };
}

// Inspect the HTML the way a browser groups it. No resources are opened. These hints do not enforce the app's isolation.
export async function inspectPage(html: string): Promise<{ hasContent: boolean; hasScript: boolean; notes: string[] }> {
  const { defaultTreeAdapter: tree, parse } = await import("parse5");
  let hasContent = false;
  let scripts = false, handlers = false, pictures = false, styles = false, forms = false;
  const stack: { node: DefaultTreeAdapterTypes.Node; visible: boolean }[] = [
    // The closed view hides noscript, so keep its markup out of the scan.
    { node: parse(html, { scriptingEnabled: true }), visible: true },
  ];
  for (let entry = stack.pop(); entry; entry = stack.pop()) {
    const { node, visible } = entry;
    if (tree.isTextNode(node) && visible && /[^\s\u200B-\u200D\uFEFF]/u.test(node.value)) hasContent = true;
    if (!tree.isElementNode(node)) {
      if ("childNodes" in node) for (const child of node.childNodes) stack.push({ node: child, visible });
      continue;
    }

    const { tagName: tag, attrs, parentNode } = node;
    const attribute = (name: string) => attrs.find(attr => attr.name === name)?.value ?? "";
    scripts ||= tag === "script";
    forms ||= tag === "form";
    handlers ||= attrs.some(attr => /^on[a-z]/i.test(attr.name));
    const parent = parentNode && tree.isElementNode(parentNode) ? parentNode.tagName : "";
    const images = tag === "img" ? [attribute("src"), ...srcset(attribute("srcset"))]
      : tag === "source" && parent === "picture" ? srcset(attribute("srcset"))
      : tag === "image" ? [attribute("href")] : tag === "video" ? [attribute("poster")] : [];
    pictures ||= images.some(blocked);
    styles ||= tag === "link" && /(?:^|\s)stylesheet(?:\s|$)/i.test(attribute("rel")) && blocked(attribute("href"));
    const shown = visible && !inert.has(tag) && !attrs.some(attr => attr.name === "hidden");
    const css = tag === "style" ? node.childNodes.map(child => tree.isTextNode(child) ? child.value : "").join("") : attribute("style");
    if (css) {
      const assets = cssAssets(css);
      pictures ||= assets.pictures;
      styles ||= assets.styles;
      hasContent ||= assets.embeddedPicture && (tag === "style" || shown);
    }
    if (shown) {
      const media = tag === "video" || tag === "audio" || (tag === "source" && (parent === "video" || parent === "audio"));
      const svg = node.namespaceURI === "http://www.w3.org/2000/svg";
      hasContent ||= images.some(dataUrl) || (media && dataUrl(attribute("src")))
        || (svg && drawing.has(tag) && (tag !== "use" || attribute("href").startsWith("#")));
    }
    for (const child of node.childNodes) stack.push({ node: child, visible: shown });
  }
  const notes: string[] = [];
  if (scripts) notes.push("Scripts do not run in the page view.");
  if (handlers) notes.push("Event handlers such as onclick do not run in the page view.");
  if (pictures) notes.push("Network and local pictures do not load in the page view. Embed pictures as data: URLs.");
  if (styles) notes.push("Network and local styles do not load in the page view. Put styles in the HTML.");
  if (forms) notes.push("Forms cannot submit in the page view.");
  if (!hasContent && !scripts) notes.push("This page looks empty.");
  return { hasContent, hasScript: scripts, notes };
}
