/** Cross-page measurements: asymmetry, lineage, reuse, correction lag, concept echoes, passive DNS, decay. */
import { getDomain } from "tldts";
import * as A from "./analysis.js";
import * as S from "./semantics.js";
import type { Ledger, Row } from "./ledger.js";

const parse = <T>(v: string | undefined, fallback: T): T => { try { return v ? (JSON.parse(v) as T) : fallback; } catch { return fallback; } };
const site = (u: string) => { try { return getDomain(new URL(u).hostname) ?? u; } catch { return u; } };
type Terms = Array<[string, number]>;
const bag = (t: Terms) => t.flatMap(([w, n]) => Array<string>(Math.min(n, 50)).fill(w));
const round = (n: number) => Math.round(n * 1000) / 1000;
const bySubject = (rows: Row[]) => new Map(rows.map((r) => [r.subject, r]));

/** Decay relative to the source: after a given age, how often does an old value still match what the source says? */
export function observedDecay(points: A.Obs[]) {
  const p = [...points].sort((a, b) => a.at - b.at);
  const bands = [1, 7, 30, 90, 365, Infinity].map((days) => ({ maxAgeDays: Number.isFinite(days) ? days : null, checked: 0, stillMatching: 0 }));
  for (let i = 0; i < p.length; i++) for (let j = i + 1; j < p.length; j++) {
    const age = (p[j].at - p[i].at) / 86_400_000;
    const b = bands.find((x) => x.maxAgeDays === null || age <= x.maxAgeDays)!;
    b.checked++; b.stillMatching += +(p[i].value === p[j].value);
  }
  return bands.filter((b) => b.checked).map((b) => ({ maxAgeDays: b.maxAgeDays, checked: b.checked, matchRate: round(b.stillMatching / b.checked) }));
}

/** Change rate corrected for looking unevenly and missing changes between looks (Cho and Garcia-Molina). */
export function changeRate(points: A.Obs[]) {
  const p = [...points].sort((a, b) => a.at - b.at);
  const n = p.length - 1;
  if (n < 3) return null;
  const seen = p.slice(1).filter((x, i) => x.value !== p[i].value).length;
  const meanGapDays = (p[n].at - p[0].at) / n / 86_400_000;
  if (meanGapDays <= 0) return null;
  return { looks: n + 1, changesSeen: seen, naivePerDay: round(seen / n / meanGapDays), correctedPerDay: round(-Math.log((n - seen + 0.5) / (n + 0.5)) / meanGapDays), assumes: "changes arrive at random (Poisson)" };
}

/** Passive DNS built from this system's own lookups and connections. */
export async function ownPassiveDns(ledger: Ledger, host: string) {
  const series = await ledger.series(`host:${host.toLowerCase()}`);
  return [...series].filter(([k]) => k.startsWith("ip:")).map(([k, p]) => ({ name: host.toLowerCase(), address: k.slice(3), firstSeen: p[0].at, lastSeen: p.at(-1)!.at, count: p.length }));
}

export async function corpusViews(ledger: Ledger) {
  const [terms, contexts, passages, lineage, titles, licences, versions, corrections] = await Promise.all(["terms", "context", "passages", "lineage", "title", "license", "version", "corrections"].map((k) => ledger.latest(k, 400)));
  const termsOf = bySubject(terms);
  const words = (u: string) => parse<Terms>(termsOf.get(u)?.value, []);

  // Information asymmetry: sites on the same subject, and what one covers that the other does not.
  const sites = new Map<string, Map<string, number>>();
  for (const r of terms) { const m = sites.get(site(r.subject)) ?? new Map<string, number>(); for (const [w, n] of parse<Terms>(r.value, [])) m.set(w, (m.get(w) ?? 0) + n); sites.set(site(r.subject), m); }
  const names = [...sites.keys()].slice(0, 60);
  const asymmetry = names.flatMap((a, i) => names.slice(i + 1).flatMap((b) => {
    const x = sites.get(a)!, y = sites.get(b)!, overlap = A.jaccard([...x.keys()], [...y.keys()]);
    if (overlap < 0.15) return [];
    const only = (p: Map<string, number>, q: Map<string, number>) => [...p].filter(([w]) => !q.has(w)).sort((m, n) => n[1] - m[1]).slice(0, 10).map(([w]) => w);
    return [{ a, b, overlap, divergence: A.jensenShannon(bag([...x]), bag([...y])), onlyA: only(x, y), onlyB: only(y, x) }];
  })).sort((m, n) => n.divergence - m.divergence).slice(0, 30);

  // Metadata inheritance: along declared lineage, which attributes survived.
  const attrs = [["title", bySubject(titles)], ["license", bySubject(licences)], ["version", bySubject(versions)]] as const;
  const inheritance = lineage.flatMap((r) => parse<Array<{ type: string; target: string }>>(r.value, []).flatMap((l) => {
    const both = attrs.filter(([, m]) => m.has(r.subject) && m.has(l.target));
    return both.length ? [{ child: r.subject, parent: l.target, relation: l.type, retained: both.filter(([, m]) => m.get(r.subject)!.value === m.get(l.target)!.value).map(([k]) => k), changed: both.filter(([, m]) => m.get(r.subject)!.value !== m.get(l.target)!.value).map(([k]) => k) }] : [];
  })).slice(0, 100);

  // Contextual displacement: the same passage on different sites, and how different the surroundings are.
  const holders = new Map<string, string[]>();
  for (const r of passages) for (const h of parse<string[]>(r.value, [])) holders.set(h, [...(holders.get(h) ?? []), r.subject]);
  const reuse = new Map<string, { a: string; b: string; passages: number }>();
  for (const subjects of holders.values()) for (let i = 0; i < Math.min(subjects.length, 10); i++) for (let j = i + 1; j < Math.min(subjects.length, 10); j++) {
    const [a, b] = [subjects[i], subjects[j]].sort();
    if (site(a) === site(b)) continue;
    const e = reuse.get(`${a} ${b}`) ?? { a, b, passages: 0 }; e.passages++; reuse.set(`${a} ${b}`, e);
  }
  const displacement = [...reuse.values()].slice(0, 100).map((e) => ({ ...e, contextDivergence: words(e.a).length && words(e.b).length ? A.jensenShannon(bag(words(e.a)), bag(words(e.b))) : null })).sort((x, y) => y.passages - x.passages);

  // Informational resistance: a labelled correction removed a passage; who still carries it, and for how long.
  const resistance = [];
  for (const r of corrections.filter((c) => Number(c.value) > 0).slice(0, 50)) {
    const history = (await ledger.series(r.subject));
    const counts = history.get("corrections") ?? [], texts = history.get("passages") ?? [];
    const at = counts.find((p, i) => i && Number(p.value) > Number(counts[i - 1].value))?.at;
    const before = texts.filter((p) => at !== undefined && p.at < at).at(-1), after = texts.find((p) => p.at === at);
    if (!before || !after) continue;
    const kept = new Set(parse<string[]>(after.value, []));
    const removed = parse<string[]>(before.value, []).filter((h) => !kept.has(h));
    const stale = [...new Set(removed.flatMap((h) => holders.get(h) ?? []))].filter((s) => s !== r.subject);
    resistance.push({ corrected: r.subject, at: at!, removedPassages: removed.length, stillCarriedBy: stale.slice(0, 50), asOf: Math.max(0, ...passages.filter((p) => stale.includes(p.subject)).map((p) => p.at)) || null });
  }

  // Semantic echoes: pages whose concepts match although their words mostly do not.
  const pages = contexts.slice(0, 200);
  const space = S.vectors(pages.map((r) => parse<S.Context>(r.value, [])));
  const concept = pages.map((r) => ({ subject: r.subject, words: words(r.subject).map((x) => x[0]), v: S.conceptVector(words(r.subject).slice(0, 40).map((x) => x[0]), space) })).filter((p) => p.v.size >= 10);
  const echoes = concept.flatMap((a, i) => concept.slice(i + 1).flatMap((b) => {
    const overlap = A.jaccard(a.words, b.words);
    if (overlap >= 0.3 || site(a.subject) === site(b.subject)) return [];
    const similarity = S.cosine(a.v, b.v);
    return similarity >= 0.6 ? [{ a: a.subject, b: b.subject, conceptSimilarity: similarity, wordOverlap: overlap }] : [];
  })).sort((x, y) => y.conceptSimilarity - x.conceptSimilarity).slice(0, 30);

  return { asymmetry, inheritance, displacement, resistance, echoes, conceptEvidence: { pages: concept.length, words: space.size } };
}
