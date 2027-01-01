/** Measurements that run on the history by themselves: one subject (report) or across subjects (patterns). */
import { getDomain } from "tldts";
import * as A from "./analysis.js";
import type { Ledger, Row } from "./ledger.js";
import { changeRate, corpusViews, observedDecay } from "./corpus-views.js";
import { mapTypes, meaningShift, type Context } from "./semantics.js";

const parse = <T>(v: string | undefined, fallback: T): T => { try { return v ? (JSON.parse(v) as T) : fallback; } catch { return fallback; } };
const bag = (v: string): string[] => parse<Array<[string, number]>>(v, []).flatMap(([w, n]) => Array<string>(Math.min(n, 50)).fill(w));
const words = (v: string) => parse<Array<[string, number]>>(v, []).map((x) => x[0]);

/** Reconstruction: what the next or unobserved state probably is, from this value's own past successors. */
export function candidates(points: A.Obs[]) {
  const v = [...points].sort((a, b) => a.at - b.at).map((p) => p.value);
  const last = v.at(-1);
  const next = v.slice(1).filter((_, i) => v[i] === last);
  const pool = next.length ? next : last === undefined ? [] : [last];
  const n = new Map<string, number>();
  for (const x of pool) n.set(x, (n.get(x) ?? 0) + 1);
  const test = A.backtest(points);
  return { candidates: [...n].map(([value, k]) => ({ value: value.slice(0, 200), probability: Math.round((k / pool.length) * 1000) / 1000 })).sort((a, b) => b.probability - a.probability).slice(0, 5), support: pool.length, error: test ? 1 - test.transitionAccuracy : null };
}

export async function report(ledger: Ledger, subject: string, now: number) {
  const series = await ledger.series(subject);
  if (!series.size) return null;
  const tracked = [...series].filter(([k]) => !["terms", "context", "passages", "lineage", "structure", "links", "dependencies"].includes(k)).map(([key, points]) => ({ key, points }));
  const terms = series.get("terms") ?? [];
  const drift = terms.slice(1).map((p, i) => ({ at: p.at, divergence: A.jensenShannon(bag(terms[i].value), bag(p.value)) }));
  const contexts = (series.get("context") ?? []).map((p) => parse<Context>(p.value, []));
  const types = parse<string[]>(series.get("structuredDataTypes")?.at(-1)?.value, []);
  const status = series.get("httpStatus") ?? [];
  const gone = status.findIndex((p, i) => Number(p.value) >= 400 && status.slice(i).every((q) => Number(q.value) >= 400));
  const corrections = (series.get("corrections") ?? []).flatMap((p, i, a) => (i && Number(p.value) > Number(a[i - 1].value) ? [{ at: p.at, delayMs: p.at - a[i - 1].at }] : []));
  return {
    subject,
    ...A.analyze(tracked.slice(0, 6), { now }),
    allSeries: tracked.map(({ key, points }) => ({ key, change: A.changes(points, now), reconstruction: candidates(points) })),
    meaningDrift: drift,
    vocabulary: terms.length > 1 ? { added: words(terms.at(-1)!.value).filter((w) => !words(terms[0].value).includes(w)).slice(0, 30), lost: words(terms[0].value).filter((w) => !words(terms.at(-1)!.value).includes(w)).slice(0, 30) } : null,
    disappearance: gone >= 0 ? { since: status[gone].at, lastSeenAvailable: status[gone - 1]?.at ?? null, alternatives: ["moved", "temporary outage", "access restricted", "removed"] } : null,
    corrections,
    /** Words whose surrounding words changed between the first and the latest look. */
    meaningShift: contexts.length > 1 ? meaningShift([contexts[0]], [contexts.at(-1)!]) : [],
    ontology: mapTypes(Array.isArray(types) ? types : []),
    decay: Object.fromEntries(tracked.filter((s) => s.key !== "httpStatus" && s.points.length > 1).map((s) => [s.key, observedDecay(s.points)])),
    changeRate: changeRate(series.get("contentHash") ?? []),
    /** Observation bias: how uneven the looks were. Large spread means change timing is unreliable. */
    sampling: { looks: status.length, medianGapMs: A.changes(status, now).medianIntervalMs, longestGapMs: Math.max(0, ...status.slice(1).map((p, i) => p.at - status[i].at)) },
  };
}

/** Groups of subjects whose latest feature sets overlap at or above `min` (single linkage). */
function families(rows: Row[], min: number, features: (v: string) => string[]) {
  const sets = rows.slice(0, 300).map((r) => ({ subject: r.subject, f: features(r.value) })).filter((s) => s.f.length > 2);
  const parent = sets.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < sets.length; i++) for (let j = i + 1; j < sets.length; j++) if (A.jaccard(sets[i].f, sets[j].f) >= min) parent[find(i)] = find(j);
  const out = new Map<number, string[]>();
  sets.forEach((s, i) => out.set(find(i), [...(out.get(find(i)) ?? []), s.subject]));
  return [...out.values()].filter((g) => g.length > 1).slice(0, 50);
}

export async function patterns(ledger: Ledger, now: number) {
  const [structure, deps, links, terms, hashes, icons] = await Promise.all(["structure", "dependencies", "links", "terms", "contentHash", "faviconHash"].map((k) => ledger.latest(k, 500)));
  const site = (u: string) => { try { return getDomain(new URL(u).hostname) ?? u; } catch { return u; } };
  const edges = [...new Set(links.flatMap((r) => parse<string[]>(r.value, []).map((to) => `${site(r.subject)} ${to}`)))].slice(0, 4000).map((e) => e.split(" ") as [string, string]);
  const shared = new Map<string, Set<string>>();
  for (const r of deps) for (const d of parse<string[]>(r.value, [])) shared.set(d, (shared.get(d) ?? new Set()).add(site(r.subject)));
  const sites = new Set(deps.map((r) => site(r.subject))).size;
  const same = (rows: Row[]) => { const m = new Map<string, string[]>(); for (const r of rows) m.set(r.value, [...(m.get(r.value) ?? []), r.subject]); return [...m].filter(([, s]) => s.length > 1).map(([value, subjects]) => ({ value, subjects: subjects.slice(0, 50) })).slice(0, 50); };
  // Propagation: identical content hash first seen on several subjects, in order of first sighting.
  const propagation = [];
  for (const group of same(hashes).slice(0, 20)) {
    const first = [];
    for (const s of group.subjects) { const p = (await ledger.series(s)).get("contentHash")?.find((x) => x.value === group.value); if (p) first.push({ subject: s, at: p.at }); }
    first.sort((a, b) => a.at - b.at);
    const span = first.length > 1 ? first.at(-1)!.at - first[0].at : 0;
    propagation.push({ contentHash: group.value, order: first, copiesPerDay: span ? Math.round(((first.length - 1) / (span / 86_400_000)) * 1000) / 1000 : null, note: "order of first crawl, which is not order of publication" });
  }
  return {
    generatedAt: new Date(now).toISOString(),
    subjects: new Set([...structure, ...terms, ...hashes].map((r) => r.subject)).size,
    templateFamilies: families(structure, 0.6, (v) => parse<string[]>(v, [])),
    similarText: families(terms, 0.5, words),
    sharedDependencies: [...shared].map(([dependency, s]) => ({ dependency, sites: s.size, shareOfSites: Math.round((s.size / sites) * 1000) / 1000 })).filter((x) => x.sites > 1).sort((a, b) => b.sites - a.sites).slice(0, 50),
    referenceCentrality: edges.length ? A.pageRank(edges).slice(0, 50) : [],
    faviconClusters: same(icons),
    propagation,
    ...(await corpusViews(ledger)),
    sampleComposition: Object.entries([...new Set(hashes.map((r) => r.subject))].reduce<Record<string, number>>((m, u) => ((m[site(u)] = (m[site(u)] ?? 0) + 1), m), {})).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([name, n]) => ({ site: name, share: Math.round((n / hashes.length) * 1000) / 1000 })),
  };
}

/** Data decay from checks you supply: share still accurate by age band. */
export function decay(checks: Array<{ ageDays: number; accurate: boolean }>) {
  return [1, 7, 30, 90, 365, Infinity].map((max, i, a) => {
    const in_ = checks.filter((c) => c.ageDays <= max && c.ageDays > (a[i - 1] ?? -1));
    return { maxAgeDays: Number.isFinite(max) ? max : null, checked: in_.length, accurate: in_.length ? Math.round((in_.filter((c) => c.accurate).length / in_.length) * 1000) / 1000 : null };
  });
}
