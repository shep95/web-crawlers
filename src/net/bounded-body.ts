import { Readable, type Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

const noop = () => undefined;

export function validateBodyLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`invalid ${name}`);
  return value;
}

function decoderFor(encoding?: string): Transform | null {
  switch ((encoding ?? "").trim().toLowerCase()) {
    case "gzip":
    case "x-gzip": return createGunzip();
    case "deflate": return createInflate();
    case "br": return createBrotliDecompress();
    default: return null;
  }
}

export interface BoundedBody {
  body: Buffer;
  /** Bytes received from the body iterator, including a possible final overshooting chunk. */
  encodedBytes: number;
  /** Bytes actually passed to the decoder (never greater than the encoded cap). */
  encodedAcceptedBytes: number;
  encodedTruncated: boolean;
  decodedTruncated: boolean;
  truncated: boolean;
}

/** Bound encoded input before the streaming decoder, then independently bound decoded output. */
export async function readBoundedBody(raw: Readable, encoding: string | undefined, maxEncodedBytes: number, maxDecodedBytes: number): Promise<BoundedBody> {
  validateBodyLimit(maxEncodedBytes, "encoded byte cap");
  validateBodyLimit(maxDecodedBytes, "decoded byte cap");
  let encodedBytes = 0;
  let encodedAcceptedBytes = 0;
  let encodedTruncated = false;
  let decodedTruncated = false;
  let size = 0;
  const chunks: Buffer[] = [];
  raw.on("error", noop);

  async function* limitedWire() {
    for await (const value of raw) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      encodedBytes += chunk.length;
      const remaining = maxEncodedBytes - encodedAcceptedBytes;
      if (chunk.length > remaining) {
        encodedTruncated = true;
        encodedAcceptedBytes += remaining;
        if (remaining) yield chunk.subarray(0, remaining);
        return;
      }
      encodedAcceptedBytes += chunk.length;
      yield chunk;
    }
  }

  const wire = Readable.from(limitedWire(), { objectMode: false, highWaterMark: 16 * 1024 });
  wire.on("error", noop);
  const decoder = decoderFor(encoding);
  if (decoder) {
    decoder.on("error", noop);
    wire.on("error", err => decoder.destroy(err));
  }
  const source = decoder ? wire.pipe(decoder) : wire;
  try {
    for await (const value of source) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      const remaining = maxDecodedBytes - size;
      if (chunk.length > remaining) {
        if (remaining) chunks.push(chunk.subarray(0, remaining));
        size += remaining;
        decodedTruncated = true;
        break;
      }
      chunks.push(chunk);
      size += chunk.length;
    }
  } catch (err) {
    // Deliberately cutting a compressed stream may omit its trailer. Keep the
    // decoded prefix and mark it incomplete. Preserve the legacy empty-body
    // outcome for a corrupt, otherwise uncapped compressed stream.
    if (!(err as NodeJS.ErrnoException).code?.startsWith("Z_")) throw err;
    if (!encodedTruncated) {
      chunks.length = 0;
      size = 0;
    }
  } finally {
    // All stream legs must stop, including when the decoder reaches its cap
    // before the wire iterator finishes. Error listeners cover deliberate aborts.
    source.destroy();
    wire.destroy();
    raw.destroy();
  }
  return { body: Buffer.concat(chunks, size), encodedBytes, encodedAcceptedBytes, encodedTruncated, decodedTruncated, truncated: encodedTruncated || decodedTruncated };
}
