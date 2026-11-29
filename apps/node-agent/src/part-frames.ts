// Slices of one JSON message, each small enough that the part frame carrying it fits in maxBytes.
// One walk of the text: the escaped length of each code point decides the cut, so a multi-megabyte
// answer does not re-serialize a slice thousands of times on the event loop.

function jsonStringBytes(cp: number): number {
  if (cp === 0x22 || cp === 0x5c || cp === 0x08 || cp === 0x09 || cp === 0x0a || cp === 0x0c || cp === 0x0d) return 2;
  if (cp < 0x20 || (cp >= 0xd800 && cp <= 0xdfff)) return 6;
  if (cp < 0x80) return 1;
  if (cp < 0x800) return 2;
  if (cp < 0x10000) return 3;
  return 4;
}

function dataBudget(id: string, n: number, of: number, maxBytes: number): number {
  return maxBytes - Buffer.byteLength(JSON.stringify({ v: 1, t: "part", id, n, of, data: "" }));
}

// `of` is not known until the walk finishes, so the budget reserves five digits for it. The frames then
// fit with the real, smaller `of` as well.
export function partDataSlices(json: string, id: string, maxBytes: number): string[] {
  const slices: string[] = [];
  let at = 0;
  while (at < json.length) {
    const budget = dataBudget(id, slices.length, 99_999, maxBytes);
    let end = at;
    let used = 0;
    while (end < json.length) {
      const cp = json.codePointAt(end) ?? 0;
      const bytes = jsonStringBytes(cp);
      if (used + bytes > budget) break;
      used += bytes;
      end += cp > 0xffff ? 2 : 1;
    }
    if (end === at) {
      const cp = json.codePointAt(end) ?? 0;
      end += cp > 0xffff ? 2 : 1;
    }
    slices.push(json.slice(at, end));
    at = end;
  }
  return slices;
}
