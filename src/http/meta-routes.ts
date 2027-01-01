import type { FastifyInstance } from "fastify";
import { z } from "zod";
import * as A from "../metaintel/analysis.js";
import { BINDINGS } from "../metaintel/bindings.js";
import { children, materialisedCount, node, roots, MAX_DEPTH } from "../metaintel/catalog.js";
import { query, rekor, SOURCES, liveHttp, type Http } from "../metaintel/sources.js";
import { decay, patterns, report } from "../metaintel/patterns.js";
import type { Ledger } from "../metaintel/ledger.js";
import { ownPassiveDns } from "../metaintel/corpus-views.js";
import type { Corpus } from "../corpus/types.js";

const Id = z.coerce.number().int().positive();
const Str = z.string().max(500);
const Points = z.array(z.object({ at: z.number().finite(), value: Str })).max(500);
const Analyze = z.object({ series: z.array(z.object({ key: Str, points: Points })).min(1).max(6), windowMs: z.number().positive().optional() });
const Words = z.array(Str).max(5000);
const Compute = z.discriminatedUnion("op", [
  z.object({ op: z.literal("negativeSpace"), expected: Words, seen: Words }),
  z.object({ op: z.literal("contradictions"), claims: z.array(z.object({ key: Str, source: Str, value: Str })).max(2000) }),
  z.object({ op: z.literal("jaccard"), a: Words, b: Words }),
  z.object({ op: z.literal("jensenShannon"), a: Words.min(1), b: Words.min(1) }),
  z.object({ op: z.literal("pageRank"), edges: z.array(z.tuple([Str, Str])).min(1).max(2000) }),
  z.object({ op: z.literal("decay"), checks: z.array(z.object({ ageDays: z.number().min(0), accurate: z.boolean() })).max(5000) }),
  z.object({ op: z.literal("brier"), forecasts: z.array(z.object({ probability: z.number().min(0).max(1), happened: z.boolean() })).max(5000) }),
]);

function compute(c: z.infer<typeof Compute>) {
  switch (c.op) {
    case "negativeSpace": return A.negativeSpace(c.expected, c.seen);
    case "contradictions": return A.contradictions(c.claims);
    case "jaccard": return A.jaccard(c.a, c.b);
    case "jensenShannon": return A.jensenShannon(c.a, c.b);
    case "pageRank": return A.pageRank(c.edges as Array<[string, string]>);
    case "decay": return decay(c.checks);
    case "brier": return A.brier(c.forecasts);
  }
}

export function registerMetaRoutes(app: FastifyInstance, deps: { store: Corpus; ledger: Ledger; http?: Http; now?: () => number }) {
  const now = deps.now ?? Date.now;
  // Outbound lookups share one process-wide budget so the service cannot be used to hammer a database.
  let windowStart = 0, used = 0;

  app.get("/api/v2/meta/catalog", async () => ({ roots: roots(), templateNodes: materialisedCount(), maxDepth: MAX_DEPTH, bindings: BINDINGS }));
  app.get<{ Params: { id: string } }>("/api/v2/meta/catalog/:id", async (req, reply) => {
    const n = node(req.params.id);
    if (!n) return reply.code(404).send({ error: "UNKNOWN_NODE" });
    return { node: n, binding: BINDINGS.find((b) => b.root === n.root), children: children(n.id) };
  });

  app.get("/api/v2/meta/sources", async () => Object.entries(SOURCES).map(([name, s]) => ({ name, input: s.input, roots: s.roots })));
  const overBudget = () => { if (now() - windowStart > 60_000) { windowStart = now(); used = 0; } return ++used > 30; };
  app.get<{ Params: { name: string }; Querystring: { q?: string } }>("/api/v2/meta/sources/:name", async (req, reply) => {
    if (overBudget()) return reply.code(429).send({ error: "RATE_LIMITED" });
    const r = await query(req.params.name, String(req.query.q ?? ""), deps.http ?? liveHttp);
    return r.ok ? r : reply.code(r.error === "UNKNOWN_SOURCE" ? 404 : r.error === "INVALID_INPUT" ? 400 : 502).send(r);
  });

  /** Signature check of a Rekor entry against an artifact you upload (base64, up to ~700 KB). */
  app.post("/api/v2/meta/verify/rekor", async (req, reply) => {
    const b = z.object({ logIndex: z.string().regex(/^\d{1,12}$/), artifactBase64: z.string().max(1_000_000) }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "INVALID_INPUT" });
    if (overBudget()) return reply.code(429).send({ error: "RATE_LIMITED" });
    try { return await rekor(b.data.logIndex, deps.http ?? liveHttp, Buffer.from(b.data.artifactBase64, "base64")); }
    catch { return reply.code(502).send({ error: "SOURCE_UNAVAILABLE" }); }
  });

  app.get<{ Querystring: { name?: string } }>("/api/v2/meta/passive-dns", async (req) => ({ source: "this system's own lookups and connections", records: await ownPassiveDns(deps.ledger, String(req.query.name ?? "").slice(0, 253)) }));
  app.get<{ Querystring: { subject?: string } }>("/api/v2/meta/report", async (req, reply) => {
    const r = await report(deps.ledger, String(req.query.subject ?? "").slice(0, 2000), now());
    return r ?? reply.code(404).send({ error: "NO_HISTORY" });
  });
  // The cross-subject pass is pairwise, so it is computed at most once a minute.
  let cached: { at: number; value: ReturnType<typeof patterns> } | null = null;
  app.get("/api/v2/meta/patterns", async () => {
    if (!cached || now() - cached.at > 60_000) cached = { at: now(), value: patterns(deps.ledger, now()) };
    return cached.value;
  });

  app.post("/api/v2/meta/analyze", async (req, reply) => {
    const body = Analyze.safeParse(req.body);
    return body.success ? A.analyze(body.data.series, { now: now(), windowMs: body.data.windowMs }) : reply.code(400).send({ error: "INVALID_SERIES" });
  });
  app.post("/api/v2/meta/compute", async (req, reply) => {
    const body = Compute.safeParse(req.body);
    return body.success ? { op: body.data.op, result: compute(body.data) } : reply.code(400).send({ error: "INVALID_INPUT" });
  });

  /** Levels 3-7 over the snapshot history the crawler already keeps for one resource. */
  app.get<{ Params: { id: string } }>("/api/v2/meta/resources/:id/analysis", async (req, reply) => {
    const id = Id.safeParse(req.params.id);
    const snapshots = id.success ? await deps.store.snapshots(id.data) : [];
    if (!snapshots.length) return reply.code(404).send({ error: "NO_HISTORY" });
    const series = new Map<string, A.Obs[]>();
    const push = (key: string, at: number, value: string) => series.set(key, [...(series.get(key) ?? []), { at, value }]);
    const TRACKED = new Set(["entityTag", "contentSecurityPolicy", "linkRelations", "title", "version", "license", "sha256", "pdfRevisions", "lockfile", "sbom"]);
    for (const s of snapshots.slice(0, 50)) {
      const at = Date.parse(s.fetched_at);
      if (s.content_hash) push("contentHash", at, s.content_hash);
      const seen = new Set<string>();
      for (const f of await deps.store.observationsFor(s.id)) {
        if (!TRACKED.has(f.field) || seen.has(f.field) || f.masked) continue;
        seen.add(f.field);
        push(f.field, at, JSON.stringify(f.value));
      }
    }
    const note = snapshots.length < 2 ? "only one snapshot is retained; set SNAPSHOTS_PER_RESOURCE above 1 to measure change over time" : undefined;
    return { resourceId: id.data, snapshots: snapshots.length, note, ...A.analyze([...series].map(([key, points]) => ({ key, points })), { now: now() }) };
  });
}
