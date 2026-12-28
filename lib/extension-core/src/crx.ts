// CRX2 / CRX3 container parsing.
//
// CRX is a small binary header followed by a regular ZIP archive:
//   CRX2: "Cr24" | u32le version=2 | u32le pubkeyLen | u32le sigLen | pubkey | sig | zip...
//   CRX3: "Cr24" | u32le version=3 | u32le headerLen | protobuf header | zip...
// The old patcher in artifacts/app/src/lib/extensions.ts used the wrong
// offsets (13/16 + headerLen) and never actually worked on real CRX files.

export interface CrxInfo {
  version: 2 | 3;
  zipOffset: number;
  /** Raw header bytes, kept for diagnostics only. */
  headerLength: number;
}

// Bytes "C" (0x43) "r" (0x72) "2" (0x32) "4" (0x34) read as a little-endian u32.
const CRX_MAGIC = 0x34327243;

export function readCrxInfo(bytes: Uint8Array): CrxInfo {
  if (bytes.length < 12) throw new Error("File is too small to be a CRX archive.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== CRX_MAGIC) throw new Error("Not a CRX file (missing Cr24 magic).");
  const version = view.getUint32(4, true);
  if (version === 2) {
    if (bytes.length < 16) throw new Error("Truncated CRX2 header.");
    const keyLen = view.getUint32(8, true);
    const sigLen = view.getUint32(12, true);
    const zipOffset = 16 + keyLen + sigLen;
    if (zipOffset >= bytes.length) throw new Error("CRX2 header lengths exceed the file size.");
    return { version: 2, zipOffset, headerLength: 16 + keyLen + sigLen };
  }
  if (version === 3) {
    const headerLen = view.getUint32(8, true);
    const zipOffset = 12 + headerLen;
    if (zipOffset >= bytes.length) throw new Error("CRX3 header length exceeds the file size.");
    return { version: 3, zipOffset, headerLength: 12 + headerLen };
  }
  throw new Error(`Unsupported CRX version ${version}.`);
}

export function isCrx(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x43 && // C
    bytes[1] === 0x72 && // r
    bytes[2] === 0x32 && // 2
    bytes[3] === 0x34 // 4
  );
}

export function isZip(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 && // P
    bytes[1] === 0x4b && // K
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08)
  );
}

/**
 * Strip the CRX header and return the embedded ZIP payload as a view on the
 * same buffer (no copy). Throws a descriptive error for malformed files.
 */
export function crxToZip(bytes: Uint8Array): { zip: Uint8Array; version: 2 | 3 } {
  const info = readCrxInfo(bytes);
  const zip = bytes.subarray(info.zipOffset);
  if (!isZip(zip)) {
    throw new Error("CRX payload is not a ZIP archive.");
  }
  return { zip, version: info.version };
}
