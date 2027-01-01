import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { deflateSync } from "node:zlib";
import * as A from "../src/metaintel/analysis.js";
import { parseArtifacts, parseFont, parsePdfRevisions, parseCsp } from "../src/metaintel/artifacts.js";
import { BINDINGS } from "../src/metaintel/bindings.js";
import { children, materialisedCount, node, roots } from "../src/metaintel/catalog.js";
import { query, SOURCES, type Http } from "../src/metaintel/sources.js";
import { registerMetaRoutes } from "../src/http/meta-routes.js";
import { sqliteLedger } from "../src/metaintel/ledger.js";

const series = (values: string[], step = 1000) => values.map((value, i) => ({ at: i * step, value }));

describe("catalog", () => {
  it("matches the attached list's counts and generates deeper levels without cycles", () => {
    expect(roots()).toHaveLength(84);
    expect(materialisedCount()).toBe(7392);
    expect(node("84.3.7.3")?.label).toBe("retention of out-of-sample evaluation");
    expect(children("1.1.1.1")).toHaveLength(8);
    expect(node("1.1.1.1.2.6")?.depth).toBe(6);
    expect(node("1.1.1.1.2.2")).toBeNull();
    expect(node("85")).toBeNull();
  });
  it("declares exactly one binding per root, pointing at sources that exist", () => {
    expect(BINDINGS.map((b) => b.root)).toEqual(Array.from({ length: 84 }, (_, i) => i + 1));
    for (const b of BINDINGS) for (const m of b.runs.matchAll(/source:(\w+)/g)) expect(SOURCES[m[1]]).toBeDefined();
  });
});

describe("parsers", () => {
  it("reads headers and drops per-response nonces from CSP", () => {
    const out = parseArtifacts({ etag: 'W/"a1"', "server-timing": "db;dur=12.5, cache", link: '<https://x.org/a?token=s>; rel="next"' }, Buffer.alloc(0), "https://x.org/");
    expect(out.map((o) => o.root)).toEqual([5, 9, 10]);
    expect(JSON.stringify(out)).not.toContain("token=");
    expect(parseCsp("script-src 'nonce-abc' https://a.com").fingerprint).toBe(parseCsp("script-src 'nonce-zzz' https://a.com").fingerprint);
  });
  it("counts PDF revisions", () => {
    expect(parsePdfRevisions(Buffer.from("%PDF-1.7\n%%EOF\nmore\n%%EOF\n"))?.revisions).toBe(2);
  });
  it("reads a WOFF name table and survives garbage", () => {
    const text = Buffer.from("Test", "utf16le").swap16();
    const table = Buffer.alloc(18 + text.length);
    table.writeUInt16BE(1, 2); table.writeUInt16BE(18, 4); table.writeUInt16BE(3, 6); table.writeUInt16BE(1, 12); table.writeUInt16BE(text.length, 14); text.copy(table, 18);
    const packed = deflateSync(table);
    const use = packed.length < table.length ? packed : table;
    const head = Buffer.alloc(64);
    head.write("wOFF"); head.writeUInt16BE(1, 12); head.write("name", 44); head.writeUInt32BE(64, 48); head.writeUInt32BE(use.length, 52); head.writeUInt32BE(table.length, 56);
    expect(parseFont(Buffer.concat([head, use]))?.family).toBe("Test");
    expect(parseFont(Buffer.from("wOFFxx"))).toBeNull();
  });
  it("parses lockfiles and SBOMs", () => {
    const lock = JSON.stringify({ packages: { "": {}, "node_modules/a": { version: "1.0.0", dependencies: { b: "^1" } } } });
    expect(parseArtifacts({}, Buffer.from(lock), "https://x.org/package-lock.json")[0].value.packages).toEqual(["a@1.0.0"]);
    const sbom = JSON.stringify({ bomFormat: "CycloneDX", specVersion: "1.5", components: [{ name: "z", version: "2" }] });
    expect(parseArtifacts({}, Buffer.from(sbom), "https://x.org/bom.json")[0].root).toBe(18);
  });
});

describe("analysis", () => {
  it("measures survival with the current value censored", () => {
    const s = A.survival(series(["a", "b", "c", "c"]), 10_000);
    expect(s).toMatchObject({ ended: 2, halfLifeMs: 1000 });
  });
  it("finds a follower that trails its leader, and not an unrelated one", () => {
    const at = [3000, 17000, 31000, 52000, 80000, 97000];
    const steps = (times: number[]) => [{ at: 0, value: "0" }, ...times.map((t, i) => ({ at: t, value: String(i + 1) })), { at: 100000, value: String(times.length) }];
    const r = A.analyze([{ key: "a", points: steps(at) }, { key: "b", points: steps(at.map((t) => t + 100)) }], { now: 100000, windowMs: 200 });
    expect(r.relationships.some((x) => x.leader === "a" && x.follower === "b" && x.status === "hypothesis")).toBe(true);
    expect(A.coincidence(steps(at), steps([9000, 25000, 44000]), 200)!.pValue).toBeGreaterThan(0.5);
  });
  it("handles entropy, divergence, contradictions and false discovery", () => {
    expect(A.entropy(["a", "b"]).bits).toBe(1);
    expect(A.jensenShannon(["a"], ["b"])).toBe(1);
    expect(A.contradictions([{ key: "k", source: "s1", value: "1" }, { key: "k", source: "s2", value: "2" }])).toHaveLength(1);
    expect(A.falseDiscovery([0.001, 0.9])).toEqual([true, false]);
  });
});

describe("sources and routes", () => {
  const http: Http = { json: async () => ({ entities: { Q1: { claims: { P31: [{ mainsnak: { datavalue: { value: { id: "Q5" } } } }] } } } }), text: async () => "" };
  it("rejects bad input before any request and refuses person records", async () => {
    expect(await query("certificates", "localhost", http)).toMatchObject({ error: "INVALID_INPUT" });
    expect(await query("__proto__", "x", http)).toMatchObject({ error: "UNKNOWN_SOURCE" });
    expect(await query("wikidata", "Q1", http)).toMatchObject({ data: { refused: expect.any(String) } });
  });
  it("analyses stored snapshot history", async () => {
    const app = Fastify();
    const store = { snapshots: async () => [2, 1].map((id) => ({ id, fetched_at: new Date(id * 1000).toISOString(), content_hash: `h${id}` })), observationsFor: async () => [] };
    registerMetaRoutes(app, { store: store as never, ledger: sqliteLedger(":memory:"), now: () => 5000 });
    const r = await app.inject("/api/v2/meta/resources/1/analysis");
    expect(r.json().series[0]).toMatchObject({ key: "contentHash", change: { observations: 2 } });
    expect((await app.inject({ method: "POST", url: "/api/v2/meta/compute", payload: { op: "nope" } })).statusCode).toBe(400);
  });
});
