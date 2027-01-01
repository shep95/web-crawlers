import { gzipSync, deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { inflateIsolated, inflateWorkerStats } from "../src/metadata/inflate-worker.js";
import { readZipEntryIsolated, type ZipEntryInfo } from "../src/metadata/zip.js";

describe("isolated capped decompression", () => {
  it("preserves exact gzip and raw-deflate output without detaching the input", async () => {
    const original = Buffer.from("worker fixture ".repeat(1000));
    for (const [kind, compress] of [["gzip", gzipSync], ["deflate_raw", deflateRawSync]] as const) {
      const encoded = compress(original);
      const before = Buffer.from(encoded);
      expect(await inflateIsolated(kind, encoded, original.length, { timeoutMs: 3000 })).toEqual(original);
      expect(encoded).toEqual(before);
    }
    expect(inflateWorkerStats().active).toBe(0);
    expect(inflateWorkerStats().reservedBytes).toBe(0);
  });
  it("rejects output beyond cap and corrupt input, releasing capacity", async () => {
    const encoded = gzipSync(Buffer.alloc(1_000_000, 65));
    await expect(inflateIsolated("gzip", encoded, 1000, { timeoutMs: 3000 })).rejects.toMatchObject({ code: "ERR_BUFFER_TOO_LARGE" });
    await expect(inflateIsolated("gzip", Buffer.from("not gzip"), 1000, { timeoutMs: 3000 })).rejects.toBeInstanceOf(Error);
    expect(inflateWorkerStats().active).toBe(0);
    expect(inflateWorkerStats().reservedBytes).toBe(0);
  });
  it("terminates on deadline/abort and never admits more than two concurrent jobs", async () => {
    const encoded = gzipSync(Buffer.alloc(100_000, 65));
    await expect(inflateIsolated("gzip", encoded, 100_000, { timeoutMs: 1 })).rejects.toMatchObject({ code: "ERR_INFLATE_TIMEOUT" });
    const controller = new AbortController();
    const cancelled = inflateIsolated("gzip", encoded, 100_000, { timeoutMs: 3000, signal: controller.signal });
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ code: "ABORT_ERR" });
    const jobs = [inflateIsolated("gzip", encoded, 100_000, { timeoutMs: 3000 }), inflateIsolated("gzip", encoded, 100_000, { timeoutMs: 3000 })];
    expect(inflateWorkerStats().active).toBe(2);
    await expect(inflateIsolated("gzip", encoded, 100_000, { timeoutMs: 3000 })).rejects.toMatchObject({ code: "ERR_INFLATE_WORKER_BUSY" });
    await Promise.all(jobs);
    expect(inflateWorkerStats().active).toBe(0);
    expect(inflateWorkerStats().reservedBytes).toBe(0);
  });
});

it("isolates ZIP deflate and rejects a truncated compressed entry before worker allocation", async () => {
  const original = Buffer.from("contained fixture".repeat(100));
  const compressed = deflateRawSync(original);
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50);
  const entry: ZipEntryInfo = { name: "fixture.txt", method: 8, flags: 0, encrypted: false, compressedSize: compressed.length, uncompressedSize: original.length, localOffset: 0 };
  const zip = Buffer.concat([header, compressed]);
  expect(await readZipEntryIsolated(zip, entry, original.length, { timeoutMs: 3000 })).toEqual(original);
  await expect(readZipEntryIsolated(zip.subarray(0, zip.length - 1), entry, original.length, { timeoutMs: 3000 })).rejects.toThrow(/truncated entry/);
});
