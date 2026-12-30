import { randomUUID } from "node:crypto";
import { PICTURE_LIMIT, pictureHeader, PICTURE_TOTAL, type BriefBlock, type BriefPicture, type BriefSide, type FiledBrief, type PictureFile } from "@morndo/domain";
import { stripPictureMetadata } from "./uploads.ts";

export type PictureRow = { picture: BriefPicture; mime: string; bytes: Uint8Array };

export function preparePictures(input: FiledBrief<PictureFile>, files: unknown) {
  const rows: PictureRow[] = [];
  if (!files || typeof files !== "object" || Array.isArray(files)) throw new Error("supply the pictures named in Examples");
  const supplied = files as Record<string, unknown>;
  const remaining = new Set(Object.keys(supplied));
  let total = 0;
  function resolve({ file, caption, alt }: PictureFile): BriefPicture {
    const encoded = Object.hasOwn(supplied, file) && supplied[file];
    if (typeof encoded !== "string") throw new Error("send the picture named in this block");
    remaining.delete(file);
    if (encoded.length > Math.ceil(PICTURE_LIMIT / 3) * 4) throw new Error("keep each picture within 4 MiB");
    const raw = Buffer.from(encoded, "base64");
    if (raw.toString("base64") !== encoded) throw new Error("encode this picture in standard base64");
    total += raw.length;
    if (total > PICTURE_TOTAL) throw new Error("keep pictures within 8 MiB together");
    const { mime, width, height } = pictureHeader(raw);
    const bytes = stripPictureMetadata(raw, mime);
    const checked = pictureHeader(bytes);
    if (checked.width !== width || checked.height !== height || checked.mime !== mime) throw new Error("export a new still picture");
    const id = randomUUID() + (mime === "image/png" ? ".png" : ".jpg");
    const picture: BriefPicture = { kind: "picture", id, caption, alt, width, height };
    rows.push({ picture, mime, bytes });
    return picture;
  }
  function side(part: BriefSide<PictureFile>) {
    if (part.kind === "text") return part;
    const picture = resolve(part);
    return part.figure ? { ...picture, figure: part.figure } : picture;
  }
  const { blocks, ...fields } = input;
  const brief: FiledBrief = fields;
  if (blocks) brief.blocks = blocks.map((block, i): BriefBlock => {
    try {
      if (block.kind === "picture") return resolve(block);
      if (block.kind === "comparison") return { ...block, today: side(block.today), after: side(block.after) };
      return block;
    } catch (e) { throw new Error("blocks[" + i + "]: " + (e as Error).message); }
  });
  if (remaining.size) throw new Error("send only pictures named in Examples");
  return { brief, rows };
}
