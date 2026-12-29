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

function draw(steps: number) {
  const stride = 3 * width + 1;
  const pixels = Buffer.alloc(height * stride);
  function rect(x: number, y: number, w: number, h: number, colour: number[]) {
    for (let row = y; row < y + h; row++) pixels.fill(Buffer.from(colour), row * stride + 1 + x * 3, row * stride + 1 + (x + w) * 3);
  }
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
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}

const one = draw(1), two = draw(2);
export function pictureBytes(view: DecisionView, id?: string) {
  for (const block of view.blocks ?? []) {
    const parts = block.kind === "comparison" ? [block.today, block.after] : [block];
    for (const part of parts) {
      if (part.kind === "picture" && part.id === id) return id.endsWith("-today") ? two : one;
    }
  }
  return null;
}
