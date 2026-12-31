import type { IncomingMessage } from "node:http";
import { holdsKeyShape, PAGE_HTML_MAX, PAGE_SLUG } from "@morndo/protocol";

// A byte of HTML can occupy up to six bytes in a JSON escape. Leave room for the title, slug and envelope.
const WIRE_MAX = 6 * PAGE_HTML_MAX + 4096;
const TITLE_LENGTH = /^.{1,120}$/u;
// Skip data URLs with an explicit media type. Stop at HTML and CSS delimiters so the rest of the
// document is still checked, even if an embedded asset's payload happens to match a key shape.
const DATA_URL = /(?<![\w-])data:[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}(?:;[^\s"'<>():,]*)?,[^\s"'<>)]*/gi;
const LINE_BREAK = /[\r\n\v\f\u0085\u2028\u2029]/u;
type Input = { slug: string; title: string; html: string };
type Error = { error: "bad_request" | "bad_slug" | "bad_title" | "page_too_large" | "page_key_shape" | "send JSON"; status: number; close?: true };

export async function pageInput(req: IncomingMessage): Promise<Input | Error> {
  const type = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") return { error: "send JSON", status: 415, close: true };
  const raw = Number(req.headers["content-length"]) > WIRE_MAX ? null : await readBounded(req);
  if (!raw) return { error: "page_too_large", status: 413, close: true };

  let data: unknown;
  try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); }
  catch { return { error: "bad_request", status: 400 }; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "bad_request", status: 400 };
  const { slug, title, html } = data as Record<string, unknown>;
  if (typeof slug !== "string" || !PAGE_SLUG.test(slug)) return { error: "bad_slug", status: 400 };
  if (typeof title !== "string" || !title.trim() || !TITLE_LENGTH.test(title) || LINE_BREAK.test(title) || !title.isWellFormed()) {
    return { error: "bad_title", status: 400 };
  }
  if (typeof html !== "string" || !html.isWellFormed()) return { error: "bad_request", status: 400 };
  if (Buffer.byteLength(html) > PAGE_HTML_MAX) return { error: "page_too_large", status: 413 };
  if (holdsKeyShape(title) || holdsKeyShape(html.replace(DATA_URL, " "))) return { error: "page_key_shape", status: 400 };
  return { slug, title, html };
}

function readBounded(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > WIRE_MAX) {
        chunks.length = 0;
        req.pause();
        // Leave the socket open long enough to send the 413, then close it with the response.
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.once("end", () => resolve(Buffer.concat(chunks)));
    req.once("error", reject);
  });
}
