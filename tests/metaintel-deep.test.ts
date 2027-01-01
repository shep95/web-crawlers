import { describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { brotliCompressSync } from "node:zlib";
import { parseFont, parseLockfile } from "../src/metaintel/artifacts.js";
import { accessibilityTree, diffPdfRevisions, parseIptc } from "../src/metaintel/formats2.js";
import { verifyArtifact, verifyInclusion, verifySet } from "../src/metaintel/verify.js";
import { createCollector } from "../src/metaintel/collector.js";
import { sqliteLedger, PER_KEY } from "../src/metaintel/ledger.js";
import { patterns, report } from "../src/metaintel/patterns.js";

const sha = (...p: Buffer[]) => createHash("sha256").update(Buffer.concat(p)).digest();

describe("formats", () => {
  it("reads yarn and pnpm locks", () => {
    expect(parseLockfile("yarn.lock", 'a@^1:\n  version "1.2.0"\n  dependencies:\n    b "^2"\n')).toMatchObject({ packages: ["a@1.2.0"], edges: 1 });
    expect(parseLockfile("pnpm-lock.yaml", "lockfileVersion: '9.0'\nsnapshots:\n  a@1.0.0:\n    dependencies:\n      b: 2.0.0\n")).toMatchObject({ packages: ["a@1.0.0"], edges: 1 });
  });
  it("reads a WOFF2 name table", () => {
    const text = Buffer.from("Two", "utf16le").swap16();
    const table = Buffer.alloc(18 + text.length);
    table.writeUInt16BE(1, 2); table.writeUInt16BE(18, 4); table.writeUInt16BE(3, 6); table.writeUInt16BE(1, 12); table.writeUInt16BE(text.length, 14); text.copy(table, 18);
    const packed = brotliCompressSync(table);
    const head = Buffer.alloc(48);
    head.write("wOF2"); head.writeUInt16BE(1, 12); head.writeUInt32BE(packed.length, 20);
    expect(parseFont(Buffer.concat([head, Buffer.from([5, table.length]), packed]))).toMatchObject({ format: "woff2", family: "Two" });
  });
  it("diffs PDF revisions, reads IPTC and builds an accessibility tree", () => {
    const a = "1 0 obj\nx\nendobj\n%%EOF", b = "\n1 0 obj\ny\nendobj\n2 0 obj\nendobj\n%%EOF";
    expect(diffPdfRevisions(Buffer.from(a + b), [a.length, a.length + b.length])[1]).toEqual({ revision: 2, added: 1, changed: ["1"] });
    const iptc = Buffer.concat([Buffer.from("Photoshop 3.0\x008BIM\x04\x04\0\0\0\0\0\x0a", "latin1"), Buffer.from([0x1c, 2, 105, 0, 2]), Buffer.from("hi")]);
    expect(parseIptc(iptc)).toEqual({ headline: ["hi"] });
    expect(accessibilityTree("<nav><a href=/>Home</a></nav><button></button>")).toMatchObject({ unnamed: 1 });
  });
});

describe("transparency log checks", () => {
  it("verifies inclusion for every leaf and rejects a wrong root", () => {
    const leaves = ["a", "b", "c", "d", "e"].map((x) => Buffer.from(x));
    const hash = (l: Buffer[]): Buffer => { if (l.length === 1) return sha(Buffer.from([0]), l[0]); let k = 1; while (k * 2 < l.length) k *= 2; return sha(Buffer.from([1]), hash(l.slice(0, k)), hash(l.slice(k))); };
    const path = (m: number, l: Buffer[]): Buffer[] => { if (l.length === 1) return []; let k = 1; while (k * 2 < l.length) k *= 2; return m < k ? [...path(m, l.slice(0, k)), hash(l.slice(k))] : [...path(m - k, l.slice(k)), hash(l.slice(0, k))]; };
    leaves.forEach((l, i) => {
      const proof = { logIndex: i, treeSize: leaves.length, rootHash: hash(leaves).toString("hex"), hashes: path(i, leaves).map((h) => h.toString("hex")) };
      expect(verifyInclusion(l.toString("base64"), proof)).toBe(true);
      expect(verifyInclusion(l.toString("base64"), { ...proof, rootHash: "00" })).toBe(false);
    });
  });
  it("verifies the log timestamp and an artifact signature", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const e = { body: "Ym9keQ==", integratedTime: 5, logID: "id", logIndex: 1 };
    const set = sign("sha256", Buffer.from(JSON.stringify(e)), privateKey).toString("base64");
    expect(verifySet(e, set, pem)).toBe(true);
    expect(verifySet({ ...e, integratedTime: 6 }, set, pem)).toBe(false);
    const artifact = Buffer.from("release");
    const body = Buffer.from(JSON.stringify({ kind: "hashedrekord", spec: { data: { hash: { value: sha(artifact).toString("hex") } }, signature: { content: sign("sha256", artifact, privateKey).toString("base64"), publicKey: { content: Buffer.from(pem).toString("base64") } } } })).toString("base64");
    expect(verifyArtifact(body, artifact)).toEqual({ digestMatches: true, signatureValid: true });
    expect(verifyArtifact(body, Buffer.from("other"))).toEqual({ digestMatches: false, signatureValid: false });
  });
});

describe("history", () => {
  const page = (extra: string) => Buffer.from(`<!doctype html><html><body><div><p>x</p><ul><li><a href="https://other.org/a">l</a></li></ul><script src="https://cdn.net/x.js"></script></div>${extra}</body></html>`);
  const visit = (observe: ReturnType<typeof createCollector>, url: string, at: number, status = 200, hash = "h1") =>
    observe({ url, at, text: at > 1 ? "snow snow ice ice" : "rain rain wind wind", record: { fields: [], contentHash: hash, httpStatus: status } as never, response: { status, body: page(""), headers: {} } as never });

  it("fills from crawls and measures by itself", async () => {
    const ledger = sqliteLedger(":memory:");
    const observe = createCollector(ledger, { lookups: false });
    await visit(observe, "https://a.com/", 1); await visit(observe, "https://a.com/", 2); await visit(observe, "https://a.com/", 3, 404);
    await visit(observe, "https://b.com/", 4);
    const r = (await report(ledger, "https://a.com/", 10))!;
    expect(r.disappearance).toMatchObject({ since: 3, lastSeenAvailable: 2 });
    expect(r.meaningDrift[0].divergence).toBe(1);
    const p = await patterns(ledger, 10);
    expect(p.sharedDependencies[0]).toMatchObject({ dependency: "cdn.net", sites: 2 });
    expect(p.templateFamilies[0]).toHaveLength(2);
    expect(p.propagation[0].order.map((o) => o.subject)).toEqual(["https://a.com/", "https://b.com/"]);
  });
  it("caps history per key", async () => {
    const ledger = sqliteLedger(":memory:");
    await ledger.record(Array.from({ length: PER_KEY + 5 }, (_, at) => ({ subject: "s", key: "k", at, value: "v" })));
    expect((await ledger.series("s")).get("k")).toHaveLength(PER_KEY);
  });
  it("follows only same-origin, robots-allowed references", async () => {
    const ledger = sqliteLedger(":memory:"), seen: string[] = [];
    const observe = createCollector(ledger, { lookups: true, http: { json: async () => { throw new Error("offline"); }, text: async () => "" }, allowed: async () => true, fetch: async (u) => { seen.push(u); return { status: 200, body: Buffer.from("icon"), headers: {} } as never; } });
    const body = Buffer.from('<!doctype html><link rel="icon" href="/i.png"><link rel="manifest" href="https://evil.net/m.json">');
    await observe({ url: "https://a.com/", at: 1, text: "", record: { fields: [], contentHash: "h", httpStatus: 200 } as never, response: { status: 200, body, headers: {} } as never });
    await observe.idle();
    expect(seen).toEqual(["https://a.com/i.png"]);
    expect((await ledger.series("https://a.com/")).has("faviconHash")).toBe(true);
  });
});
