import { createHmac, timingSafeEqual } from "crypto";

const SIGNATURE_HEADERS = ["x-signature", "x-hub-signature-256"];

/** Checks an HMAC-SHA256 hex signature (optionally "sha256=" prefixed) over the raw body. */
export function hasValidSignature(
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
  secret: string,
): boolean {
  const header = SIGNATURE_HEADERS.map((name) => headers[name]).find(
    (value): value is string => typeof value === "string",
  );
  const hex = header?.replace(/^sha256=/i, "");
  if (!hex || !/^[0-9a-f]{64}$/i.test(hex)) return false;

  const expected = createHmac("sha256", secret).update(rawBody).digest();
  return timingSafeEqual(Buffer.from(hex, "hex"), expected);
}
