import { timingSafeEqual } from "node:crypto";

/** Whether two digests are the same, in constant time: buffers of equal length go to `timingSafeEqual`, unequal lengths differ. */
export function sameDigest(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}
