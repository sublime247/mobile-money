import { timingSafeEqual } from "crypto";

/**
 * Constant-time string comparison for signatures and digests.
 *
 * Lengths are compared in bytes, not UTF-16 code units: a header such as
 * "é" x 64 has the same `.length` as a hex SHA-256 digest but twice the bytes,
 * which would make `timingSafeEqual` throw a RangeError.
 */
export function safeCompare(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
