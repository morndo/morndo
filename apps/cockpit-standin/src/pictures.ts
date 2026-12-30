// Draw three small samples from rectangles. One RGB scanline starts with a zero (no filter).
import { crc32, deflateSync } from "node:zlib";
import type { DecisionView } from "@morndo/cockpit-api";

const glyphs = {
  O: ["111", "101", "101", "101", "111"],
  N: ["1001", "1101", "1011", "1001", "1001"],
  E: ["111", "100", "110", "100", "111"],
  T: ["111", "010", "010", "010", "010"],
  W: ["10001", "10001", "10101", "10101", "01010"],
  S: ["111", "100", "111", "001", "111"],
  P: ["111", "101", "111", "100", "100"],
};
const width = 560, height = 220;

function chunk(type: string, data: Buffer) {
  const part = Buffer.alloc(data.length + 12);
  part.writeUInt32BE(data.length);
  part.write(type, 4);
  data.copy(part, 8);
  part.writeUInt32BE(crc32(part.subarray(4, -4)), part.length - 4);
  return part;
}

type Rect = (x: number, y: number, width: number, height: number, colour: number[]) => void;

function raster(width: number, height: number, paint: (rect: Rect) => void) {
  const stride = 3 * width + 1;
  const pixels = Buffer.alloc(height * stride);
  paint((x, y, w, h, colour) => {
    const pixel = Buffer.from(colour);
    for (let row = y; row < y + h; row++) pixels.fill(pixel, row * stride + 1 + x * 3, row * stride + 1 + (x + w) * 3);
  });
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}

function draw(steps: number) {
  return raster(width, height, rect => {
    const ink = [30, 55, 62];
    rect(0, 0, width, height, [245, 242, 231]);
    rect(0, 0, width, 18, ink);
    let x = 36;
    for (const letter of steps === 1 ? "ONE STEP" : "TWO STEPS") {
      const rows = glyphs[letter as keyof typeof glyphs];
      rows?.forEach((row, i) => {
        for (let j = 0; j < row.length; j++) if (row[j] === "1") rect(x + 4 * j, 52 + 4 * i, 4, 4, ink);
      });
      x += 4 * ((rows?.[0]?.length ?? 2) + 1);
    }
    for (let i = 0; i < steps; i++) {
      const offset = 36 + i * 254;
      rect(offset, 106, steps === 1 ? 488 : 234, 78, i ? ink : [40, 116, 94]);
      rect(offset + 24, 136, 18, 18, [255, 255, 255]);
      rect(offset + 58, 140, 128, 10, [236, 249, 242]);
    }
  });
}

const one = draw(1), two = draw(2);
export const phoneSignupSize = { width: 312, height: 344 };

// Two fictional pages drawn from rectangles for the iPhone stand-in.
const pageGlyphs: Record<string, number[]> = {
  A: [14, 17, 17, 31, 17, 17, 17], C: [14, 17, 16, 16, 16, 17, 14],
  E: [31, 16, 16, 30, 16, 16, 31], G: [14, 17, 16, 23, 17, 17, 14],
  H: [17, 17, 17, 31, 17, 17, 17], I: [14, 4, 4, 4, 4, 4, 14],
  L: [16, 16, 16, 16, 16, 16, 31], M: [17, 27, 21, 21, 17, 17, 17],
  N: [17, 25, 21, 19, 17, 17, 17], O: [14, 17, 17, 17, 17, 17, 14],
  P: [30, 17, 17, 30, 16, 16, 16], R: [30, 17, 17, 30, 20, 18, 17],
  S: [15, 16, 16, 14, 1, 1, 30], T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14], W: [17, 17, 17, 21, 21, 21, 10],
  Y: [17, 17, 10, 4, 4, 4, 4], "€": [7, 8, 30, 8, 30, 8, 7],
  "2": [14, 17, 1, 2, 4, 8, 31], "9": [14, 17, 17, 15, 1, 1, 14],
};

function lettering(rect: Rect, words: string, x: number, y: number, size: number, colour: number[]) {
  for (const [index, letter] of Array.from(words).entries()) {
    pageGlyphs[letter]?.forEach((bits, row) => {
      for (let column = 0; column < 5; column++) {
        if (bits & (16 >> column)) rect(x + (index * 6 + column) * size, y + row * size, size, size, colour);
      }
    });
  }
}

function rounded(rect: Rect, x: number, y: number, w: number, h: number, radius: number, colour: number[]) {
  for (let row = 0; row < h; row++) {
    const corner = Math.max(0, radius - 1 - Math.min(row, h - row - 1));
    const inset = radius - Math.floor(Math.sqrt(radius ** 2 - corner ** 2));
    rect(x + inset, y + row, w - inset * 2, 1, colour);
  }
}

function signupPage(after: boolean) {
  return raster(phoneSignupSize.width, phoneSignupSize.height, rect => {
    const paper = [43, 43, 43], text = [236, 236, 236], field = [84, 84, 84], button = [196, 196, 196];
    rect(0, 0, 312, 344, paper);
    rounded(rect, 22, 23, 16, 16, 8, button);
    rounded(rect, 50, 29, 68, 6, 3, field);
    rounded(rect, 258, 29, 32, 6, 3, field);
    if (after) {
      lettering(rect, "ONE PLAN", 22, 62, 4, text);
      lettering(rect, "€29", 22, 103, 8, text);
      lettering(rect, "A MONTH", 174, 143, 2, button);
      for (const [index, length] of [247, 211, 229].entries()) rect(22, 197 + index * 24, length, 7, field);
    } else {
      lettering(rect, "CREATE YOUR", 22, 62, 4, text);
      lettering(rect, "ACCOUNT", 22, 98, 4, text);
      for (let row = 0; row < 3; row++) {
        const y = 145 + row * 46;
        rounded(rect, 22, y, 268, 29, 9, field);
        rounded(rect, 24, y + 2, 264, 25, 7, paper);
        rect(38, y + 11, row === 1 ? 128 : 92, 7, field);
      }
    }
    const label = after ? "START NOW" : "SIGN UP";
    rounded(rect, 22, 281, 268, 40, 20, button);
    lettering(rect, label, 156 - label.length * 9, 291, 3, [17, 17, 17]);
  });
}

const signupToday = signupPage(false), signupAfter = signupPage(true);

export function pictureBytes(view: DecisionView, id?: string) {
  for (const block of view.blocks ?? []) {
    const parts = block.kind === "comparison" ? [block.today, block.after] : [block];
    for (const part of parts) {
      if (part.kind !== "picture" || part.id !== id) continue;
      if (id === "phone-signup-today") return signupToday;
      if (id === "phone-signup-after") return signupAfter;
      return id.endsWith("-today") ? two : one;
    }
  }
  return null;
}
