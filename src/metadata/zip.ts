import { inflateIsolated, type InflateOptions } from "./inflate-worker.js";
import { inflateRawSync } from "node:zlib";

export interface ZipEntryInfo {
  name: string;
  method: number;
  /** General-purpose bit flag (bit 0 = encrypted, bit 6 = strong encryption). */
  flags: number;
  encrypted: boolean;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

/** Read the central directory of a zip buffer (no inflation). Throws on malformed input. */
export function listZipEntries(buf: Buffer, maxEntries = 5000): ZipEntryInfo[] {
  const minEocd = Math.max(0, buf.length - 65_557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("zip: end of central directory not found (truncated?)");
  const count = buf.readUInt16LE(eocd + 10);
  if (count === 0xffff || buf.readUInt32LE(eocd + 16) === 0xffffffff) throw new Error("zip: ZIP64 archives are not supported");
  let p = buf.readUInt32LE(eocd + 16);
  const entries: ZipEntryInfo[] = [];
  for (let i = 0; i < Math.min(count, maxEntries); i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error("zip: bad central directory entry");
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const flags = buf.readUInt16LE(p + 8);
    entries.push({
      flags,
      encrypted: (flags & 0x1) !== 0 || (flags & 0x40) !== 0,
      method: buf.readUInt16LE(p + 10),
      compressedSize: buf.readUInt32LE(p + 20),
      uncompressedSize: buf.readUInt32LE(p + 24),
      localOffset: buf.readUInt32LE(p + 42),
      name: buf.subarray(p + 46, p + 46 + nameLen).toString("utf8"),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Validate and locate compressed bytes without following paths or links. */
function zipEntryData(buf: Buffer, entry: ZipEntryInfo): Buffer {
  const p = entry.localOffset;
  if (!Number.isSafeInteger(p) || p < 0 || p + 30 > buf.length || buf.readUInt32LE(p) !== 0x04034b50) throw new Error("zip: bad local header");
  const start = p + 30 + buf.readUInt16LE(p + 26) + buf.readUInt16LE(p + 28);
  if (start > buf.length || entry.compressedSize > buf.length - start) throw new Error("zip: truncated entry");
  if (entry.encrypted) throw new Error("zip: entry is encrypted (no credentials)");
  return buf.subarray(start, start + entry.compressedSize);
}

/** Inflate one entry with a hard output cap (zlib maxOutputLength). */
export function readZipEntry(buf: Buffer, entry: ZipEntryInfo, maxBytes: number): Buffer {
  const data = zipEntryData(buf, entry);
  if (entry.method === 0) return data.subarray(0, maxBytes);
  if (entry.method !== 8) throw new Error(`zip: unsupported method ${entry.method}`);
  return inflateRawSync(data, { maxOutputLength: maxBytes });
}

/** Archive crawler path: hard worker deadline for compressed entries. */
export async function readZipEntryIsolated(buf: Buffer, entry: ZipEntryInfo, maxBytes: number, opts: InflateOptions): Promise<Buffer> {
  const data = zipEntryData(buf, entry);
  if (entry.method === 0) return data.subarray(0, maxBytes);
  if (entry.method !== 8) throw new Error(`zip: unsupported method ${entry.method}`);
  return inflateIsolated("deflate_raw", data, maxBytes, opts);
}
