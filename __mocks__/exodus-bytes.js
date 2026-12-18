// CJS mock for ESM-only @exodus/bytes subpaths loaded by @stellar/stellar-sdk in Jest
module.exports = {
  toBase32: () => "",
  fromBase32: () => new Uint8Array(),
  toHex: (arr) => Buffer.from(arr).toString("hex"),
  fromHex: (hex) => new Uint8Array(Buffer.from(hex, "hex")),
  toBase64: (arr) => Buffer.from(arr).toString("base64"),
  fromBase64: (b64) => new Uint8Array(Buffer.from(b64, "base64")),
  utf8toBytes: (str) => new Uint8Array(Buffer.from(str, "utf-8")),
  bytesToUtf8: (arr) => Buffer.from(arr).toString("utf-8"),
};
