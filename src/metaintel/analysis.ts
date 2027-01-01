/**
 * Derived measurements over observation histories (intelligence levels 3-8).
 * Pure and deterministic: randomised nulls use a fixed seed. Nothing here is a fact about the world;
 * every pattern is a candidate until it survives an out-of-sample test.
 */
export interface Obs { at: number; value: string }
export interface Series { key: string; points: Obs[] }

const round = (n: number) => Math.round(n * 1e6) / 1e6;
const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
export const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return !s.length ? 0 : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const sorted = (p: Obs[]) => [...p].sort((a, b) => a.at - b.at);
const intervals = (t: number[]) => t.slice(1).map((x, i) => x - t[i]);
function rng(seed = 1) { return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

/** Shannon entropy in bits, with the Miller-Madow small-sample correction. */
export function entropy(values: string[]) {
  const c = new Map<string, number>();
  for (const v of values) c.set(v, (c.get(v) ?? 0) + 1);
  const n = values.length;
  let h = 0;
  for (const k of c.values()) h -= (k / n) * Math.log2(k / n);
  return { n, distinct: c.size, bits: round(h), correctedBits: n ? round(h + (c.size - 1) / (2 * n * Math.LN2)) : 0 };
}

/** Level 3: value transitions, update intervals, robust drift of the latest gap, absence since last seen. */
export function changes(points: Obs[], now: number) {
  const p = sorted(points);
  const transitions = p.slice(1).flatMap((x, i) => (x.value !== p[i].value ? [{ at: x.at, from: p[i].value, to: x.value }] : []));
  const gaps = intervals(p.map((x) => x.at));
  const typical = median(gaps);
  const mad = median(gaps.map((g) => Math.abs(g - typical)));
  const last = p.at(-1);
  const absentFor = last ? Math.max(0, now - last.at) : 0;
  return {
    observations: p.length, transitions, medianIntervalMs: typical,
    /** Robust z-score of the most recent gap; null when the gaps never vary. */
    latestIntervalDrift: gaps.length >= 3 && mad > 0 ? round((0.6745 * (gaps.at(-1)! - typical)) / mad) : null,
    absentForMs: absentFor, overdue: gaps.length >= 3 && absentFor > typical + 3 * Math.max(mad, typical * 0.1),
    lastValue: last?.value ?? null,
  };
}

/** Kaplan-Meier survival of values: how long one lasts before being replaced. The current value is censored. */
export function survival(points: Obs[], now: number) {
  const p = sorted(points);
  const spans: Array<{ t: number; ended: boolean }> = [];
  let start = p[0];
  for (const x of p.slice(1)) if (x.value !== start.value) { spans.push({ t: x.at - start.at, ended: true }); start = x; }
  if (start) spans.push({ t: Math.max(0, now - start.at), ended: false });
  let s = 1, halfLifeMs: number | null = null;
  const curve: Array<{ t: number; survival: number }> = [];
  for (const t of [...new Set(spans.filter((x) => x.ended).map((x) => x.t))].sort((a, b) => a - b)) {
    const atRisk = spans.filter((x) => x.t >= t).length;
    s *= 1 - spans.filter((x) => x.ended && x.t === t).length / atRisk;
    curve.push({ t, survival: round(s) });
    if (halfLifeMs === null && s <= 0.5) halfLifeMs = t;
  }
  return { spans: spans.length, ended: spans.filter((x) => x.ended).length, curve, halfLifeMs };
}

/** Level 5: one change point in the update intervals, with a permutation p-value. */
export function changePoint(points: Obs[], trials = 500) {
  const gaps = intervals(sorted(points).map((x) => x.at));
  if (gaps.length < 8) return null;
  const stat = (a: number[]) => {
    const m = mean(a); let sum = 0, best = 0, at = 0;
    for (let i = 0; i < a.length - 1; i++) { sum += a[i] - m; if (Math.abs(sum) > best) { best = Math.abs(sum); at = i + 1; } }
    return { best, at };
  };
  const seen = stat(gaps), r = rng(7), a = [...gaps];
  let beat = 0;
  for (let t = 0; t < trials; t++) {
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    if (stat(a).best >= seen.best) beat++;
  }
  return { afterInterval: seen.at, before: mean(gaps.slice(0, seen.at)), after: mean(gaps.slice(seen.at)), pValue: round((beat + 1) / (trials + 1)) };
}

const transitionTimes = (p: Obs[]) => sorted(p).flatMap((x, i, a) => (i && x.value !== a[i - 1].value ? [x.at] : []));

/**
 * Do changes in B follow changes in A within `windowMs` more often than chance?
 * Null model: B circularly shifted, which keeps B's own rhythm and breaks its alignment with A.
 */
export function coincidence(a: Obs[], b: Obs[], windowMs: number, trials = 500) {
  const ta = transitionTimes(a), tb = transitionTimes(b);
  if (ta.length < 3 || tb.length < 3) return null;
  const all = [...a, ...b].map((x) => x.at), lo = Math.min(...all), span = Math.max(...all) - lo + 1;
  // `other` is ascending: binary-search the first event at or after t.
  const hits = (other: number[]) => ta.filter((t) => {
    let l = 0, r = other.length;
    while (l < r) { const m = (l + r) >> 1; if (other[m] < t) l = m + 1; else r = m; }
    return l < other.length && other[l] - t <= windowMs;
  }).length;
  const seen = hits(tb), r = rng(11);
  let beat = 0, total = 0;
  for (let i = 0; i < trials; i++) {
    const shift = r() * span;
    const h = hits(tb.map((u) => lo + ((u - lo + shift) % span)).sort((x, y) => x - y));
    total += h; if (h >= seen) beat++;
  }
  return { events: ta.length, followed: seen, expected: round(total / trials), pValue: round((beat + 1) / (trials + 1)) };
}

/** Benjamini-Hochberg: which p-values survive testing many pairs at once. */
export function falseDiscovery(p: number[], q = 0.05): boolean[] {
  const order = p.map((v, i) => [v, i] as const).sort((x, y) => x[0] - y[0]);
  let cut = -1;
  order.forEach(([v], k) => { if (v <= (q * (k + 1)) / p.length) cut = k; });
  const keep = new Set(order.slice(0, cut + 1).map((x) => x[1]));
  return p.map((_, i) => keep.has(i));
}

/**
 * Level 7: predict each later value from earlier ones only and score it.
 * Models: "unchanged" (repeat the last value) and "transition" (most common successor so far).
 */
export function backtest(points: Obs[]) {
  const v = sorted(points).map((x) => x.value);
  const next = new Map<string, Map<string, number>>();
  let unchanged = 0, transition = 0, tested = 0;
  for (let i = 1; i < v.length; i++) {
    if (i >= v.length / 2) {
      const seen = [...(next.get(v[i - 1]) ?? [])].sort((a, b) => b[1] - a[1])[0]?.[0] ?? v[i - 1];
      tested++; unchanged += +(v[i] === v[i - 1]); transition += +(v[i] === seen);
    }
    const m = next.get(v[i - 1]) ?? new Map<string, number>();
    m.set(v[i], (m.get(v[i]) ?? 0) + 1); next.set(v[i - 1], m);
  }
  return tested < 4 ? null : { tested, unchangedAccuracy: round(unchanged / tested), transitionAccuracy: round(transition / tested) };
}

export const brier = (f: Array<{ probability: number; happened: boolean }>) => (f.length ? round(mean(f.map((x) => (x.probability - +x.happened) ** 2))) : null);

export function jensenShannon(a: string[], b: string[]) {
  const freq = (x: string[]) => x.reduce((m, w) => m.set(w, (m.get(w) ?? 0) + 1 / x.length), new Map<string, number>());
  const p = freq(a), q = freq(b);
  let d = 0;
  for (const k of new Set([...p.keys(), ...q.keys()])) {
    const x = p.get(k) ?? 0, y = q.get(k) ?? 0, m = (x + y) / 2;
    if (x) d += (x / 2) * Math.log2(x / m);
    if (y) d += (y / 2) * Math.log2(y / m);
  }
  return round(d);
}

export function jaccard(a: string[], b: string[]) {
  const x = new Set(a), y = new Set(b), both = [...x].filter((v) => y.has(v)).length;
  const union = x.size + y.size - both;
  return union ? round(both / union) : 0;
}

/** PageRank over a public reference graph ("informational gravity"). Popularity, not truth. */
export function pageRank(edges: Array<[string, string]>, damping = 0.85, rounds = 40) {
  const nodes = [...new Set(edges.flat())], n = nodes.length;
  const out = new Map(nodes.map((k) => [k, edges.filter((e) => e[0] === k).map((e) => e[1])]));
  let rank = new Map(nodes.map((k) => [k, 1 / n]));
  for (let i = 0; i < rounds; i++) {
    const dangling = nodes.filter((k) => !out.get(k)!.length).reduce((s, k) => s + rank.get(k)!, 0);
    const next = new Map(nodes.map((k) => [k, (1 - damping + damping * dangling) / n]));
    for (const [from, tos] of out) for (const to of tos) next.set(to, next.get(to)! + (damping * rank.get(from)!) / tos.length);
    rank = next;
  }
  return [...rank].map(([id, score]) => ({ id, score: round(score) })).sort((a, b) => b.score - a.score);
}

/** Expected fields that are not there. Absence of an observation is not evidence of absence. */
export const negativeSpace = (expected: string[], seen: string[]) => expected.filter((k) => !seen.includes(k));

/** Contradiction: sources that disagree on one key at the latest observation of each. */
export function contradictions(claims: Array<{ key: string; source: string; value: string }>) {
  const byKey = new Map<string, Map<string, string[]>>();
  for (const c of claims) {
    const m = byKey.get(c.key) ?? new Map<string, string[]>();
    m.set(c.value, [...new Set([...(m.get(c.value) ?? []), c.source])]); byKey.set(c.key, m);
  }
  return [...byKey].filter(([, m]) => m.size > 1).map(([key, m]) => ({ key, values: [...m].map(([value, sources]) => ({ value, sources })) }));
}

/** Runs levels 3-8 over a set of series. */
export function analyze(series: Series[], opts: { now: number; windowMs?: number }) {
  const measured = series.filter((s) => s.points.length >= 2).map((s) => ({
    key: s.key,
    change: changes(s.points, opts.now),
    survival: survival(s.points, opts.now),
    entropy: entropy(s.points.map((p) => p.value)),
    changePoint: changePoint(s.points),
    backtest: backtest(s.points),
  }));
  const windowMs = opts.windowMs ?? 86_400_000;
  // Enough shuffles that a real link can still clear the false-discovery bar when many pairs are tested.
  const trials = Math.min(5000, Math.max(500, 40 * series.length * (series.length - 1)));
  const tested = series.flatMap((a) => series.flatMap((b) => {
    if (a === b) return [];
    const r = coincidence(a.points, b.points, windowMs, trials);
    return r ? [{ leader: a.key, follower: b.key, windowMs, ...r }] : [];
  }));
  const survives = falseDiscovery(tested.map((t) => t.pValue));
  return {
    series: measured,
    relationships: tested.filter((_, i) => survives[i]).map((t) => ({
      ...t, status: "hypothesis" as const,
      alternatives: ["both follow a shared schedule or upstream dependency", "one crawl observed both late", "chance that survived the 5% false-discovery rate"],
      wouldDisprove: "the follow rate falls to the expected rate on observations collected after this run",
    })),
    pairsTested: tested.length,
  };
}
