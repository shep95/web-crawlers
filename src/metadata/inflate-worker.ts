import { Worker } from "node:worker_threads";

export type InflateKind = "gzip" | "deflate_raw";
export interface InflateOptions { timeoutMs: number; signal?: AbortSignal }

const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { gunzipSync, inflateRawSync } = require("node:zlib");
try {
  const input = Buffer.from(workerData.bytes.buffer, workerData.bytes.byteOffset, workerData.bytes.byteLength);
  const fn = workerData.kind === "gzip" ? gunzipSync : inflateRawSync;
  const decoded = fn(input, { maxOutputLength: workerData.cap });
  const output = Uint8Array.from(decoded);
  parentPort.postMessage({ ok: true, output }, [output.buffer]);
} catch (err) {
  parentPort.postMessage({ ok: false, code: err.code, message: String(err.message || err).slice(0, 300) });
}
`;

// Input transfer copy plus decoded output and its transferable copy. Native zlib
// allocations are separate; this is an admission estimate, not a process RSS cap.
const MAX_ACTIVE = 2;
const MAX_RESERVED_BYTES = 192 * 1024 * 1024;
let active = 0, reserved = 0;

function error(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export function inflateWorkerStats() { return { active, reservedBytes: reserved, maxActive: MAX_ACTIVE, maxReservedBytes: MAX_RESERVED_BYTES }; }

/** Never waits in an unbounded worker queue. Terminates timed-out or aborted work before releasing its reservation. */
export async function inflateIsolated(kind: InflateKind, input: Buffer, cap: number, opts: InflateOptions): Promise<Buffer> {
  if (!Number.isSafeInteger(cap) || cap <= 0 || !Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) throw new RangeError("invalid inflate limits");
  if (opts.signal?.aborted) throw error("ABORT_ERR", "inflate cancelled");
  const need = input.length + 2 * cap;
  if (active >= MAX_ACTIVE || need > MAX_RESERVED_BYTES - reserved) throw error("ERR_INFLATE_WORKER_BUSY", "inflate worker capacity unavailable");
  const started = performance.now();
  active++;
  reserved += need;
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  try {
    const bytes = Uint8Array.from(input);
    worker = new Worker(WORKER_SOURCE, { eval: true, execArgv: [], workerData: { kind, bytes, cap }, transferList: [bytes.buffer],
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8 } });
    const w = worker;
    return await new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error, output?: Buffer) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(output!);
      };
      w.once("message", (message: { ok?: boolean; output?: Uint8Array; code?: string; message?: string }) => {
        if (!message?.ok) return finish(error(message?.code ?? "ERR_INFLATE_WORKER", message?.message ?? "inflate failed"));
        const out = message.output;
        if (!(out instanceof Uint8Array) || out.byteLength > cap) return finish(error("ERR_INFLATE_WORKER", "invalid inflate worker reply"));
        finish(undefined, Buffer.from(out.buffer, out.byteOffset, out.byteLength));
      });
      w.once("error", err => finish(err));
      w.once("exit", code => finish(error("ERR_INFLATE_WORKER_EXIT", `inflate worker exited without result (${code})`)));
      cancel = () => finish(error("ABORT_ERR", "inflate cancelled"));
      opts.signal?.addEventListener("abort", cancel, { once: true });
      if (opts.signal?.aborted) cancel();
      timer = setTimeout(() => finish(error("ERR_INFLATE_TIMEOUT", "inflate worker deadline exceeded")), Math.max(0, opts.timeoutMs - (performance.now() - started)));
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (cancel) opts.signal?.removeEventListener("abort", cancel);
    // Do not free capacity until the worker is actually gone.
    if (worker) await worker.terminate().catch(() => undefined);
    active--;
    reserved -= need;
  }
}
