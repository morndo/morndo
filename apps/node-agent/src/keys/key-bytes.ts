// The key's bytes inside the document a Mac seals (ADR-0052). JSON.parse would put the key in a string, and a string cannot
// be wiped. So the key's text is found and unescaped as bytes, and the rest of the document is parsed without it. What is
// read is what JSON.parse reads (key-bytes.test.ts compares the two); a document this cannot follow is not a transfer.
const [QUOTE, BACKSLASH, SLASH, COLON, COMMA] = [0x22, 0x5c, 0x2f, 0x3a, 0x2c];
const [OPEN, CLOSE, LIST, LIST_END] = [0x7b, 0x7d, 0x5b, 0x5d];
const U = 0x75;
const SPACES = new Set([0x20, 0x09, 0x0a, 0x0d]);
// \" \\ \/ \b \f \n \r \t, by the byte after the backslash.
const SHORT = new Map<number, number>([
  [QUOTE, QUOTE], [BACKSLASH, BACKSLASH], [SLASH, SLASH], [0x62, 0x08], [0x66, 0x0c], [0x6e, 0x0a], [0x72, 0x0d], [0x74, 0x09],
]);

// The closing quote of the string whose opening quote is at `at`, or -1.
function stringEnd(bytes: Uint8Array, at: number): number {
  for (let i = at + 1; i < bytes.length; i++) {
    if (bytes[i] === BACKSLASH) i++;
    else if (bytes[i] === QUOTE) return i;
  }
  return -1;
}

// The end (exclusive) of the value that starts at `at`, or -1. No string in it is read as text.
function valueEnd(bytes: Uint8Array, at: number): number {
  let depth = 0;
  for (let i = at; i < bytes.length; i++) {
    const byte = bytes[i]!;
    if (byte === QUOTE) {
      i = stringEnd(bytes, i);
      if (i < 0) return -1;
    } else if (byte === OPEN || byte === LIST) {
      depth++;
      continue;
    } else if (byte === CLOSE || byte === LIST_END) {
      if (depth === 0) return i;                    // the end of the document, right after a number or a word
      depth--;
    } else if (depth === 0) {
      if (byte === COMMA || SPACES.has(byte)) return i;
      continue;
    } else continue;
    if (depth === 0) return i + 1;
  }
  return -1;
}

// The four hex digits at `at`, or -1.
function hex(bytes: Uint8Array, at: number): number {
  let value = 0;
  for (let i = at; i < at + 4; i++) {
    const digit = "0123456789abcdef".indexOf(String.fromCharCode((bytes[i] ?? 0) | 0x20));
    if (digit < 0 || (bytes[i] ?? 0) < 0x30) return -1;
    value = value * 16 + digit;
  }
  return value;
}

// What a string's inside stands for, or null when JSON does not allow it or it is half of a surrogate pair.
function unescaped(body: Uint8Array): Buffer | null {
  const out = Buffer.alloc(body.length);            // no escape stands for more bytes than it takes
  const refused = (): null => { out.fill(0); return null; };
  let size = 0;
  for (let i = 0; i < body.length; i++) {
    const byte = body[i]!;
    if (byte < 0x20) return refused();
    if (byte !== BACKSLASH) { out[size++] = byte; continue; }
    const letter = body[++i] ?? 0;
    const short = SHORT.get(letter);
    if (short !== undefined) { out[size++] = short; continue; }
    let point = letter === U ? hex(body, i + 1) : -1;
    if (point < 0) return refused();
    i += 4;
    if (point >= 0xd800 && point <= 0xdfff) {
      const low = point <= 0xdbff && body[i + 1] === BACKSLASH && body[i + 2] === U ? hex(body, i + 3) : -1;
      if (low < 0xdc00 || low > 0xdfff) return refused();
      point = 0x10000 + ((point - 0xd800) << 10) + (low - 0xdc00);
      i += 6;
    }
    if (point < 0x80) out[size++] = point;
    else {
      const more = point < 0x800 ? 1 : point < 0x10000 ? 2 : 3;
      out[size++] = [0xc0, 0xe0, 0xf0][more - 1]! | (point >> (6 * more));
      for (let shift = more - 1; shift >= 0; shift--) out[size++] = 0x80 | ((point >> (6 * shift)) & 0x3f);
    }
  }
  const result = Buffer.from(out.subarray(0, size));
  out.fill(0);
  return result;
}

// The key, and the same document with the key's text taken out. The caller wipes both. The last member named "key" counts,
// as in JSON.parse. Structure is followed only as far as finding it takes: JSON.parse checks the rest of the document.
export function splitKey(plain: Buffer): { key: Buffer; rest: Buffer } | null {
  let i = 0;
  const skip = (): void => { while (i < plain.length && SPACES.has(plain[i]!)) i++; };
  skip();
  if (plain[i++] !== OPEN) return null;
  let text: [number, number] | null = null;
  for (;;) {
    skip();
    if (plain[i] === CLOSE) break;
    if (plain[i] === COMMA) { i++; continue; }
    if (plain[i] !== QUOTE) return null;
    const nameEnd = stringEnd(plain, i);
    if (nameEnd < 0) return null;
    let name: unknown;
    try { name = JSON.parse(plain.subarray(i, nameEnd + 1).toString("utf8")); }
    catch { return null; }
    i = nameEnd + 1;
    skip();
    if (plain[i++] !== COLON) return null;
    skip();
    const end = valueEnd(plain, i);
    if (end < 0) return null;
    if (name === "key") text = plain[i] === QUOTE ? [i + 1, end - 1] : null;
    i = end;
  }
  if (!text) return null;
  const key = unescaped(plain.subarray(...text));
  return key && { key, rest: Buffer.concat([plain.subarray(0, text[0]), plain.subarray(text[1])]) };
}
