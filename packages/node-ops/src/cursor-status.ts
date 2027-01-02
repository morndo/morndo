export type CursorStatus = { status: "ok" | "missing" | "unknown"; email: string | null };

const NAMED_LOGIN = /^Logged in as[ \t]+([^\s@()]+@[^\s@()]+)(?=\s|$)/i;
const FALLBACK_LOGIN = /^Logged in \(unable to fetch user details\)$/i;
const LOGIN_BANNER = /^Login successful!$/i;
const API_KEY = /api[ \t_-]*key/i;
const SIGNED_OUT = /\b(?:not (?:logged|signed) in|(?:logged|signed) out|not authenticated|unauthenticated|expired)\b/i;
const LOGIN_REQUIRED = /\b(?:(?:log|sign)[ -]?in (?:again|required)|please (?:log|sign)[ -]?in|re-?authenticate|run [`'"]?agent login)\b/i;

function structuredLogin(text: string): boolean {
  const start = text.indexOf("{");
  if (start < 0) return false;
  try {
    const body = JSON.parse(text.slice(start)) as { authMethod?: unknown } | null;
    return body?.authMethod === "cursor.com";
  } catch {
    return false;
  }
}

export function parseCursorStatus(stdout: string, stderr = ""): CursorStatus {
  const output = `${stdout}\n${stderr}`;
  const lines = output.split(/\r?\n/).map(line => line.trim().replace(/^✓\s*/, "")).filter(Boolean);
  if (lines.some((line, index) => {
    // An unrecognized parenthesized headline is still an unknown status.
    if (index === 0 && /^Logged in \(/i.test(line)) return false;
    const message = line.replace(NAMED_LOGIN, "");
    return SIGNED_OUT.test(message) || LOGIN_REQUIRED.test(message);
  })) return { status: "missing", email: null };
  if (API_KEY.test(output)) return { status: "unknown", email: null };

  const [first = "", second = ""] = lines;
  if (lines.some(line => FALLBACK_LOGIN.test(line))) {
    const fallbackOnly = lines.length === 1 && FALLBACK_LOGIN.test(first);
    const afterBanner = lines.length === 2 && LOGIN_BANNER.test(first) && FALLBACK_LOGIN.test(second);
    return { status: fallbackOnly || afterBanner ? "ok" : "unknown", email: null };
  }

  const content = lines.filter(line => !/^WARNING:/i.test(line));
  const headline = content[LOGIN_BANNER.test(content[0] ?? "") ? 1 : 0] ?? "";
  const email = NAMED_LOGIN.exec(headline)?.[1];
  if (email) return { status: "ok", email };
  const structured = headline === "cursor.com" || [stdout, stderr].some(structuredLogin);
  return { status: structured ? "ok" : "unknown", email: null };
}
