import { Readable } from "node:stream";
import { gzipSync, deflateSync, brotliCompressSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readBoundedBody } from "../src/net/bounded-body.js";
const stream = (buffer: Buffer, chunkSize = 1024) => Readable.from((function* () {
  for (let i = 0; i < buffer.length; i += chunkSize) yield buffer.subarray(i, i + chunkSize);
})(), { objectMode: false });

describe("independent wire and decoded byte caps", () => {
  it("preserves exact-sized bodies without truncation", async () => {
    const input = Buffer.alloc(4096, 65);
    const read = await readBoundedBody(stream(input), undefined, 4096, 4096);
    expect(read.body).toEqual(input);
    expect(read.truncated).toBe(false);
    expect(read.encodedAcceptedBytes).toBe(4096);
  });
  it("stops an identity response before forwarding bytes beyond the encoded cap", async () => {
    const input = Buffer.alloc(100_000, 65);
    const read = await readBoundedBody(stream(input), undefined, 3000, 100_000);
    expect(read.body).toEqual(input.subarray(0, 3000));
    expect(read.encodedAcceptedBytes).toBe(3000);
    expect(read.encodedTruncated).toBe(true);
    expect(read.decodedTruncated).toBe(false);
  });
  it("independently stops decompressed output for gzip, deflate and Brotli", async () => {
    const input = Buffer.alloc(2_000_000, 65);
    for (const [encoding, compress] of [["gzip", gzipSync], ["deflate", deflateSync], ["br", brotliCompressSync]] as const) {
      const encoded = compress(input);
      const read = await readBoundedBody(stream(encoded), encoding, encoded.length + 1, 10_000);
      expect(read.body).toEqual(input.subarray(0, 10_000));
      expect(read.decodedTruncated).toBe(true);
      expect(read.encodedAcceptedBytes).toBeLessThanOrEqual(encoded.length + 1);
    }
  });
  it("marks a compressed stream truncated when the wire cap omits its trailer", async () => {
    const input = randomBytes(100_000);
    const encoded = gzipSync(input);
    const read = await readBoundedBody(stream(encoded), "gzip", 20_000, 200_000);
    expect(read.encodedAcceptedBytes).toBe(20_000);
    expect(read.encodedTruncated).toBe(true);
    expect(read.truncated).toBe(true);
    expect(read.body.length).toBeGreaterThan(0);
    expect(read.body).toEqual(input.subarray(0, read.body.length));
  });
  it("cleans up on source errors and rejects invalid caps", async () => {
    await expect(readBoundedBody(stream(Buffer.alloc(1)), undefined, -1, 10)).rejects.toThrow(RangeError);
    const raw = Readable.from((async function* () { yield Buffer.from("a"); throw new Error("source failed"); })());
    await expect(readBoundedBody(raw, undefined, 100, 100)).rejects.toThrow(/source failed/);
    expect(raw.destroyed).toBe(true);
  });
});
