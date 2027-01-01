import type { PatternStat } from "./types.js";

export const VALUE_SCORE_VERSION = "value-shadow-v1";
const DAY_MS = 86_400_000;
const MAX_CATEGORIES = 41;
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
const nonnegative = (v: number | undefined) => typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0;
const round = (v: number) => Math.round(v * 1000) / 1000;

export interface ValueSignals {
  samples: number;
  confidence: number;
  /** Age of the pattern measurement, NOT freshness of any resulting resource. */
  measurementAgeDays: number | null;
  indexRateProxy: number;
  failureRate: number;
  observedCategoriesPerFetch: number;
  fieldsPerFetch: number;
  wallMsPerFetch: number;
  /** Available evidence is not enough to estimate these dimensions. */
  uniqueVerifiedFactsPerFetch: null;
  evidenceQuality: null;
  retrievalBytes: null;
  cpuMs: null;
  peakMemoryBytes: null;
  monetaryCost: null;
}

export function valueSignals(stat: PatternStat | undefined, now: number): ValueSignals {
  const samples = Math.floor(nonnegative(stat?.fetched));
  const parsed = stat?.lastAt ? Date.parse(stat.lastAt) : NaN;
  const measurementAgeDays = Number.isFinite(parsed) && Number.isFinite(now) ? Math.max(0, now - parsed) / DAY_MS : null;
  // Recency damps confidence in cumulative statistics; it is not a rolling window.
  const recency = measurementAgeDays === null ? 0.5 : Math.pow(0.5, measurementAgeDays / 30);
  const confidence = samples / (samples + 8) * recency;
  const blend = (observed: number, prior: number) => observed * confidence + prior * (1 - confidence);
  const average = (sum: number | undefined, cap: number) => samples ? clamp(nonnegative(sum) / samples, 0, cap) : 0;
  return {
    samples, confidence, measurementAgeDays,
    indexRateProxy: blend(average(stat?.indexed, 1), 0.5),
    failureRate: blend(average(stat?.failed, 1), 0.25),
    observedCategoriesPerFetch: blend(average(stat?.catsSum, MAX_CATEGORIES), 10),
    fieldsPerFetch: blend(average(stat?.fieldsSum, 10_000), 20),
    wallMsPerFetch: blend(average(stat?.msSum, 300_000) || 1000, 1000),
    uniqueVerifiedFactsPerFetch: null, evidenceQuality: null, retrievalBytes: null,
    cpuMs: null, peakMemoryBytes: null, monetaryCost: null,
  };
}

export function shadowValueAdjustment(stat: PatternStat | undefined, now: number): { delta: number; signals: ValueSignals } {
  const signals = valueSignals(stat, now);
  // Only measured proxies are scored. Never count categories, fields or indexing as unique verified facts.
  const categoryCoverage = signals.observedCategoriesPerFetch / MAX_CATEGORIES;
  const fieldYield = Math.min(1, Math.log1p(signals.fieldsPerFetch) / Math.log1p(200));
  const yieldProxy = 0.60 * categoryCoverage + 0.20 * fieldYield + 0.20 * signals.indexRateProxy;
  const wallCost = Math.sqrt(clamp(signals.wallMsPerFetch / 1000, 0.25, 16));
  const value = 20 * (yieldProxy - 0.25) / wallCost;
  const failurePenalty = 15 * clamp((signals.failureRate - 0.35) / 0.65, 0, 1);
  // Sparse/stale patterns get a bounded exploration allowance rather than permanent suppression.
  const exploration = 2 + 6 * (1 - signals.confidence);
  const delta = Math.round(clamp(value - failurePenalty + exploration, -25, 20) * 10) / 10;
  return { delta, signals };
}

export interface ShadowCandidate {
  baseline: number;
  alternative: number;
  signals: ValueSignals;
}

/** Aggregate-only comparison, no URLs or raw evidence; candidate inputs are not modified. */
export function shadowComparison(candidates: readonly ShadowCandidate[], k = 10) {
  const valid = candidates.filter(c => Number.isFinite(c.baseline) && Number.isFinite(c.alternative));
  const count = Math.min(50, valid.length, Math.max(0, Math.floor(Number.isFinite(k) ? k : 10)));
  const ranked = (key: "baseline" | "alternative") => valid.map((c, i) => ({ ...c, i })).sort((a, b) => b[key] - a[key] || a.i - b.i).slice(0, count);
  const baseline = ranked("baseline"), alternative = ranked("alternative");
  const positions = new Set(baseline.map(c => c.i));
  const summary = (items: typeof baseline) => {
    const sum = (select: (c: ShadowCandidate) => number) => items.reduce((total, c) => total + select(c), 0);
    const ms = sum(c => c.signals.wallMsPerFetch);
    const cats = sum(c => c.signals.observedCategoriesPerFetch);
    return { predictedObservedCategories: round(cats), predictedWallMs: Math.round(ms), predictedCategoriesPerSecond: round(ms ? 1000 * cats / ms : 0), sparse: items.filter(c => c.signals.samples < 5).length };
  };
  return {
    version: VALUE_SCORE_VERSION, candidates: valid.length, topK: count,
    overlap: alternative.filter(c => positions.has(c.i)).length,
    baseline: summary(baseline), alternative: summary(alternative),
    verifiedFactYield: null,
  };
}
