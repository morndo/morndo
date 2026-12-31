// One redactor for every service's log lines (ADR-0008 A4; spec section 8: "logs go through the redacting logger"). The
// hub, the fleet service and the node agent each write their own logger around it, so a rule added here reaches all
// three: before, each kept a copy of the rules and they had drifted (an agent line kept "user@github", the hub's kept an
// escaped quote's tail). Pure: no node:*, so the home directory comes in as an argument.
export type Level = "debug" | "info" | "warn" | "error";
export const LEVEL_RANK: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
export const levelFrom = (v: string | undefined): Level => (v === "debug" || v === "info" || v === "warn" || v === "error" ? v : "info");

const MAX_CAUSES = 5;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// The hub has one thread and redacts every answer, frame and log line on it, so every rule here takes time in proportion
// to the text, never to its square: no pattern may be tried again from each character of a long run.
// JSON fields whose value is a secret or the principal's text, by name; the value may hold escaped quotes.
const SECRET_FIELDS = "secret|cookieSecret|token|code|sig|fleetSig|nonce|clientNonce|key|publicKey|fleetKey|text|data|bytes|body";

// API-key material (ADR-0018 §6.2). Prefixes checked 2026-10-10: Anthropic keys start with `sk-ant-`
// (https://platform.claude.com/docs/en/get-api-key, example `sk-ant-api03-…`); OpenRouter keys start with `sk-or-v1-`
// (https://openrouter.ai/docs/guides/features/guardrails/secret-formats). OpenAI and DeepSeek keys start with `sk-`
// (DeepSeek: a bearer token, https://api-docs.deepseek.com/; the prefix is the design's generic shape). OpenAI's
// authentication page (https://developers.openai.com/api/docs/api-reference/authentication, fetched 2026-10-10) says to
// send the key as a bearer and does not publish the prefix; `sk-` / `sk-proj-` is the shape the design names. An age
// identity starts with `AGE-SECRET-KEY-1` (https://github.com/FiloSottile/age). `_TOKEN=` and `_KEY=` assignments keep
// the name and blank the value. The patterns are compiled once. String.prototype.replace sets a global regexp's
// lastIndex to 0 before it matches (ECMA-262), so sharing them does not skip a later string.
// A hard wrap puts the rest of a token on the next line, indented. Join that tail only when the previous line ends
// inside an unfinished key (a bounded prefix plus key characters running to the end, still shorter than the shape's
// minimum). A finished key, or a line that merely contains "sk-", stays as it is, so the next line's words survive.
const KEY_SHAPES: readonly { prefix: string; min: number; body: RegExp }[] = [
  { prefix: "github_pat_", min: 20, body: /[A-Za-z0-9_]/ },
  { prefix: "AGE-SECRET-KEY-1", min: 8, body: /[A-Za-z0-9]/ },
  { prefix: "sk-or-v1-", min: 8, body: /[A-Za-z0-9_-]/ },
  { prefix: "sk-ant-", min: 8, body: /[A-Za-z0-9_-]/ },
  { prefix: "ghp_", min: 36, body: /[A-Za-z0-9]/ },
  { prefix: "AIza", min: 35, body: /[0-9A-Za-z_-]/ },
  { prefix: "sk-", min: 20, body: /[A-Za-z0-9_-]/ },
];

const ALNUM = /[A-Za-z0-9]/;

// The unfinished key this line ends in, if it does. A prefix can qualify only if its end reaches the trailing run of
// body characters. Find the first prefix before scanning that run, since no candidate ends before it does.
function unfinishedAtEnd(line: string): { body: RegExp } | null {
  // The longest prefix that runs to the end of the line wins, so `sk-ant-` is not also read as a short `sk-`.
  let best: { at: number; prefixLen: number; short: boolean; body: RegExp } | null = null;
  for (const shape of KEY_SHAPES) {
    const first = line.indexOf(shape.prefix);
    if (first < 0) continue;
    const end = first + shape.prefix.length;
    let tail = line.length;
    while (tail > end && shape.body.test(line[tail - 1] ?? "")) tail--;
    let at = line.indexOf(shape.prefix, tail - shape.prefix.length);
    while (at > 0 && ALNUM.test(line[at - 1] ?? "")) at = line.indexOf(shape.prefix, at + 1);
    if (at < 0) continue;
    if (best === null || at < best.at || (at === best.at && shape.prefix.length > best.prefixLen)) {
      best = { at, prefixLen: shape.prefix.length, short: line.length - (at + shape.prefix.length) < shape.min, body: shape.body };
    }
  }
  return best?.short ? { body: best.body } : null;
}

function unwrapKeyLines(text: string): string {
  if (!text.includes("\n")) return text;
  const lines = text.split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const prev = out.at(-1);
    // The lookahead keeps a long indent before a `\r` from being tried again at every length.
    const rest = /^[ \t]+(?![ \t])(.+)$/.exec(line)?.[1];
    if (prev !== undefined && rest) {
      const open = unfinishedAtEnd(prev);
      if (open) {
        let n = 0;
        while (n < rest.length && open.body.test(rest[n] ?? "")) n++;
        if (n > 0) {
          out[out.length - 1] = prev + rest.slice(0, n);
          if (n < rest.length) out.push(rest.slice(n));
          continue;
        }
      }
    }
    out.push(line);
  }
  return out.join("\n");
}

const KEY_MATERIAL: readonly (readonly [RegExp, string])[] = [
  [/(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{8,}/g, "[redacted]"],
  [/(?<![A-Za-z0-9])sk-or-v1-[A-Za-z0-9_-]{8,}/g, "[redacted]"],
  [/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/g, "[redacted]"],
  [/(?<![A-Za-z0-9])AGE-SECRET-KEY-1[A-Za-z0-9]{8,}/g, "[redacted]"],
  // GitHub token prefixes (https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/about-authentication-to-github, fetched 2026-10-10): classic `ghp_`, fine-grained `github_pat_`.
  [/(?<![A-Za-z0-9])ghp_[A-Za-z0-9]{36,}/g, "[redacted]"],
  [/(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}/g, "[redacted]"],
  // Google API keys start with `AIza` and 35 more characters (https://cloud.google.com/docs/authentication/api-keys, example fetched 2026-10-10).
  [/(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35,}/g, "[redacted]"],
];

// An uppercase env name (`DB_PASSWORD`, `FOO_KEY`, `MY_SECRET`) or, in any case, a name whose segments include one of
// api/access/auth/secret/private/client/password/credential and one of key/token/secret (`api_token`, not `primary_key`
// or `page_token`). The value runs to whitespace, or to the closing quote when it is quoted.
const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:TOKEN|KEY|SECRET|PASSWORD)$/;
const NAME_A = new Set(["api", "access", "auth", "secret", "private", "client", "password", "credential"]);
const NAME_B = new Set(["key", "token", "secret"]);
// An assignment is a name, then `:` or `=`, then a value. A name is segments of letters and digits joined by single `_` or
// `-`, it starts with a letter that follows no letter or digit, and it may stand in double quotes. Nothing that can follow
// a name is a name character, so a name always ends where its run of name characters ends: the runs are walked once each.
const NAME_RUN = /[A-Za-z0-9_-]+/g;
const AFTER_NAME = /(\s*[:=]\s*)("(?:[^"\\\n]|\\.)*"|'[^'\n]*'|\S+)/y;
const LETTER = /[A-Za-z]/;
const SEPARATOR = /[_-]/;

// Where the name that ends at `end` starts, in the run that starts at `start`; -1 when the run ends in no name.
function nameStart(text: string, start: number, end: number): number {
  if (!ALNUM.test(text[end - 1] ?? "")) return -1;
  // A name holds no two separators in a row, so it starts after the run's last such pair.
  let from = start;
  for (let i = end - 2; i >= start; i--) {
    if (SEPARATOR.test(text[i] ?? "") && SEPARATOR.test(text[i + 1] ?? "")) { from = i + 2; break; }
  }
  for (let at = from; at < end; at++) {
    if (LETTER.test(text[at] ?? "") && !ALNUM.test(text[at - 1] ?? "")) return at;
  }
  return -1;
}

// Every assignment in the text, from left to right, its value consumed whether or not it is replaced. `replace` answers
// null to leave one as it is.
function replaceAssignments(text: string, replace: (quote: string, name: string, separator: string, value: string) => string | null): string {
  const out: string[] = [];
  let copied = 0;    // how much of the text is in `out`
  let consumed = 0;  // where the last assignment ended
  let from = 0;
  for (;;) {
    NAME_RUN.lastIndex = from;
    const run = NAME_RUN.exec(text);
    if (!run) break;
    const end = NAME_RUN.lastIndex;
    from = end;
    // A quote after the name means the name is quoted: then the whole run is the name, between two quotes, the first one
    // not inside the last assignment and not after a letter or digit.
    const quoted = text[end] === '"';
    const at = nameStart(text, run.index, end);
    if (at < 0) continue;
    if (quoted && (at !== run.index || text[at - 1] !== '"' || at - 1 < consumed || ALNUM.test(text[at - 2] ?? ""))) continue;
    AFTER_NAME.lastIndex = quoted ? end + 1 : end;
    const rest = AFTER_NAME.exec(text);
    if (!rest) continue;
    from = consumed = AFTER_NAME.lastIndex;
    const replacement = replace(quoted ? '"' : "", text.slice(at, end), rest[1] ?? "", rest[2] ?? "");
    if (replacement === null) continue;
    out.push(text.slice(copied, quoted ? at - 1 : at), replacement);
    copied = from;
  }
  return copied === 0 ? text : out.join("") + text.slice(copied);
}

function secretAssignment(name: string): boolean {
  if (ENV_NAME.test(name)) return true;
  const segs = name.toLowerCase().split(/[_-]/);
  return segs.some(s => NAME_A.has(s)) && segs.some(s => NAME_B.has(s));
}

function redactAssignments(text: string): string {
  return replaceAssignments(text, (quote, name) => {
    if (!secretAssignment(name)) return null;
    return quote === '"' ? `"${name}":"[redacted]"` : `${name}=[redacted]`;
  });
}

// Key shapes only. Transcript and screen views use this: the log redactor also blanks emails and home paths, which the
// principal is reading on purpose in those views.
export function redactKeyMaterial(text: string): string {
  let out = unwrapKeyLines(text);
  for (const [pattern, replacement] of KEY_MATERIAL) out = out.replace(pattern, replacement);
  return redactAssignments(out);
}

// An approval view's redaction (hub relay round 09, N4: the approver sees what will run): only literal key material is
// hidden. The key shapes go, as above. An assignment to a secret-named variable has its value hidden only while that
// value is a plain literal, with nothing in it that runs: no whitespace, `$`, backtick, parentheses, `|`, `;`, `&`,
// `<` or `>` (an unquoted value is the whole word, and one with a quote in it is part of something larger). A value
// with anything that runs is shown whole. Nothing else is rewritten: no line is joined, and the name, the separator and
// the quotes stay.
const RUNS = /[\s$`()|;&<>]/;
export function redactLiteralKeyMaterial(text: string): string {
  let out = text;
  for (const [pattern, replacement] of KEY_MATERIAL) out = out.replace(pattern, replacement);
  return replaceAssignments(out, (quote, name, separator, value) => {
    if (!secretAssignment(name)) return null;
    const quoted = value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0];
    const inner = quoted ? value.slice(1, -1) : value;
    if (inner.length === 0 || inner === "[redacted]" || RUNS.test(inner) || (!quoted && /["'`]/.test(inner))) return null;
    const blanked = quoted ? `${value[0]}[redacted]${value[0]}` : "[redacted]";
    return `${quote}${name}${quote}${separator}${blanked}`;
  });
}

// What `/\b(?:[A-Za-z0-9-]+\.)+ts\.net\b/gi` matches in one run of letters, digits, `-` and `.`: that pattern tried every
// label of a long run as a start. `at` is where the run stands in `text`, for the word boundaries (`_` is a word
// character). A name holds no `..`, so each stretch between two such dots has at most one: from its first boundary to its
// last `ts.net`.
function tailnetHosts(run: string, at: number, text: string): string {
  if (!run.toLowerCase().includes(".ts.net")) return run;
  const word = (i: number) => /\w/.test(text[i] ?? "");
  let base = at;
  return run.split(/(?<=\.)(?=\.)/).map(stretch => {
    const start = base;
    base += stretch.length;
    const lower = stretch.toLowerCase();
    let dot = lower.lastIndexOf(".ts.net");
    while (dot > 0 && word(start + dot + ".ts.net".length)) dot = lower.lastIndexOf(".ts.net", dot - 1);
    for (let p = 0; p < dot; p++) {
      if (stretch[p] !== "." && word(start + p - 1) !== word(start + p)) {
        return `${stretch.slice(0, p)}[tailnet-host]${stretch.slice(dot + ".ts.net".length)}`;
      }
    }
    return stretch;
  }).join("");
}

// A string is a replacement as String.prototype.replace reads it; a function gets the match and what replace passes it.
type Replacement = string | ((match: string, ...rest: any[]) => string);

// Emails and logins like user@github. A run with no domain behind it is matched and kept, so it is not tried again from
// each of its characters.
const EMAIL = /[\w.%+-]+(@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?/g;
const TAILNET_HOST = /[A-Za-z0-9.-]+/g;

export const REDACTIONS: readonly (readonly [RegExp, Replacement])[] = [
  [/(__Host-morndo=)[^;\s"',]*/g, "$1[redacted]"],                                       // the session cookie's value
  [/\b(Bearer\s+)[\w.~+/=-]+/gi, "$1[redacted]"],                                         // bearer tokens
  [/([#?&]t=)[^&#\s"']+/g, "$1[redacted]"],                                              // pairing secrets: /pair#t=..., ?t=...
  [/((?:%23|%3F|%26)t%3D)(?:(?!%26)[^&\s"'])+/gi, "$1[redacted]"],                        // the same, URL-encoded
  [/(morndo-join:\d+:)[A-Za-z0-9_-]+/g, "$1[redacted]"],                                  // a join string carries a code
  // A key file's contents. With no END after a BEGIN there is none after a later BEGIN either, so the second branch takes
  // the rest of the text, unchanged, instead of looking for an END again from every BEGIN.
  [/-----BEGIN [A-Z ]+-----(?:[\s\S]*?(-----END [A-Z ]+-----)|[\s\S]*)/g,
    (match: string, end: string | undefined) => (end === undefined ? match : "[pem redacted]")],
  [new RegExp(`("(?:${SECRET_FIELDS})"\\s*:\\s*")(?:[^"\\\\]|\\\\.)*(")`, "g"), "$1[redacted]$2"],
  [EMAIL, (run: string, domain: string | undefined) => (domain === undefined ? run : "[email]")],
  [TAILNET_HOST, tailnetHosts],                                                           // MagicDNS names
  [/(?<![\d.])100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}(?!\d)/g, "[tailnet-ip]"],   // 100.64.0.0/10
  [/\bfd7a:115c:a1e0(?::[0-9a-f]{0,4})*/gi, "[tailnet-ip]"],                              // fd7a:115c:a1e0::/48
];

// Every redaction, then the home directory written as "~" (never when the home is "/", which would eat every path).
export function redactText(text: string, home: string): string {
  let out = redactKeyMaterial(text);
  for (const [pattern, replacement] of REDACTIONS) {
    if (pattern === EMAIL && !out.includes("@")) continue;
    if (pattern === TAILNET_HOST && !/\.ts\.net/i.test(out)) continue;
    out = typeof replacement === "string" ? out.replace(pattern, replacement) : out.replace(pattern, replacement);
  }
  if (home && home !== "/") out = out.replace(new RegExp(`${escape(home.replace(/\/+$/, ""))}(?=$|[^\\w-])`, "g"), "~");
  return out;
}

// An error for the log: its stack (name, message, frames), then each cause in turn, up to a cap and never twice; never
// any other field, so a response body an error carries stays out. Anything else is named by its shape, never its values.
export function toLogFormat(value: unknown): string {
  const one = (x: unknown): string => {
    if (x instanceof Error) return x.stack ?? `${x.name}: ${x.message}`;
    if (typeof x === "string") return x;
    if (Array.isArray(x)) return `[array of ${x.length}]`;
    if (x !== null && typeof x === "object") return `[object with keys: ${Object.keys(x).join(", ")}]`;
    return String(x);
  };
  const seen = new Set<unknown>([value]);
  let out = one(value);
  let cause = value instanceof Error ? value.cause : undefined;
  for (let depth = 0; cause !== undefined && depth < MAX_CAUSES && !seen.has(cause); depth++) {
    out += `\nCaused by: ${one(cause)}`;
    seen.add(cause);
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return out;
}

// Fixed key shapes, for refusing content before storage without rewriting it.
export function holdsKeyShape(text: string): boolean {
  const matches = (value: string) => KEY_MATERIAL.some(([pattern]) => value.search(pattern) >= 0);
  if (matches(text)) return true;
  const unwrapped = unwrapKeyLines(text);
  return unwrapped !== text && matches(unwrapped);
}
