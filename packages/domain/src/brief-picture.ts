export const PICTURE_LIMIT = 4 * 1024 * 1024;
export const PICTURE_TOTAL = 2 * PICTURE_LIMIT;

export function pictureHeader(bytes: Uint8Array) {
  if (bytes.length > PICTURE_LIMIT) throw new Error("keep each picture within 4 MiB");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const damaged = new Error("supply a complete PNG or JPEG");
  const dimensions = (width: number, height: number, mime: "image/png" | "image/jpeg") => {
    if (!width || !height || width > 8192 || height > 8192 || width * height > 16_000_000) {
      throw new Error("keep each side within 1 to 8192 and the picture within 16 million pixels");
    }
    return { width, height, mime };
  };
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => bytes[i] === v)) {
    let data = false;
    for (let at = 8; at + 12 <= bytes.length;) {
      const length = view.getUint32(at);
      const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
      if (at === 8 && (type !== "IHDR" || length !== 13)) throw damaged;
      if (type === "acTL") throw new Error("use a still PNG instead of an animated one");
      if (type === "IDAT" && length) data = true;
      at += length + 12;
      if (type === "IEND" && !length && data && at === bytes.length) {
        return dimensions(view.getUint32(16), view.getUint32(20), "image/png");
      }
    }
    throw damaged;
  }
  if (bytes[0] !== 255 || bytes[1] !== 216) throw new Error("use PNG or JPEG");
  let frame;
  let scan = false;
  for (let at = 2; at + 1 < bytes.length;) {
    if (bytes[at++] !== 255) {
      if (!scan) throw damaged;
      continue;
    }
    const marker = bytes[at++]!;
    if (scan && (marker === 0 || (marker >= 208 && marker <= 215))) continue;
    if (marker === 217 && scan && frame && at === bytes.length) return frame;
    if (at + 2 > bytes.length) throw damaged;
    const length = view.getUint16(at);
    if (length < 2 || at + length > bytes.length) throw damaged;
    if ([192, 193, 194].includes(marker)) {
      if (frame || length < 11 || length !== 8 + bytes[at + 7]! * 3) throw damaged;
      frame = dimensions(view.getUint16(at + 5), view.getUint16(at + 3), "image/jpeg");
    } else if (marker === 218) {
      if (!frame || length < 8 || length !== 6 + bytes[at + 2]! * 2 || at + length + 2 >= bytes.length) throw damaged;
      scan = true;
    } else if (scan && marker !== 196 && marker !== 219 && marker !== 221) {
      throw damaged;
    }
    at += length;
  }
  throw damaged;
}
