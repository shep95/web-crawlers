import { describe, expect, it } from "vitest";
import { shadowComparison, shadowValueAdjustment, valueSignals } from "../src/corpus/value-score.js";
import type { PatternStat } from "../src/corpus/types.js";
const now = Date.parse("2026-12-31T00:00:00Z");
const fixture = (patch: Partial<PatternStat> = {}): PatternStat => ({
  key: "fixture.test/items/{n}", host: "fixture.test", fetched: 100, indexed: 80, failed: 5,
  fieldsSum: 12000, catsSum: 2800, msSum: 100000, lastAt: new Date(now).toISOString(), ...patch,
});
describe("shadow value-per-cost scheduling", () => {
  it("uses bounded confidence and exploration for sparse observations", () => {
    const unseen = shadowValueAdjustment(undefined, now);
    expect(unseen.signals.samples).toBe(0);
    expect(unseen.signals.confidence).toBe(0);
    expect(unseen.delta).toBeGreaterThan(0);
    expect(unseen.signals.uniqueVerifiedFactsPerFetch).toBeNull();
    expect(unseen.signals.retrievalBytes).toBeNull();
  });
  it("uses existing coverage and wall time proxies without asserting evidence quality", () => {
    const fast = shadowValueAdjustment(fixture(), now);
    const slow = shadowValueAdjustment(fixture({ msSum: 3000000 }), now);
    const failing = shadowValueAdjustment(fixture({ indexed: 0, failed: 100, catsSum: 0, fieldsSum: 0 }), now);
    expect(fast.delta).toBeGreaterThan(slow.delta);
    expect(fast.delta).toBeGreaterThan(failing.delta);
    expect(fast.signals.evidenceQuality).toBeNull();
  });
  it("damps stale measurement confidence, and keeps malformed counters bounded", () => {
    const fresh = valueSignals(fixture(), now);
    const stale = valueSignals(fixture({ lastAt: "2025-12-31T00:00:00Z" }), now);
    expect(stale.confidence).toBeLessThan(fresh.confidence);
    const result = shadowValueAdjustment(fixture({ fetched: Infinity, indexed: NaN, msSum: -5 }), now);
    expect(Number.isFinite(result.delta)).toBe(true);
    expect(result.delta).toBeLessThanOrEqual(20);
    expect(result.delta).toBeGreaterThanOrEqual(-25);
  });
  it("compares top-k without changing actual priorities or reporting verified facts", () => {
    const a = shadowValueAdjustment(fixture(), now), b = shadowValueAdjustment(fixture({ msSum: 3000000 }), now);
    const candidates = [{baseline: 10, alternative: 9, signals: b.signals}, {baseline: 9, alternative: 10, signals: a.signals}];
    const before = JSON.stringify(candidates);
    const result = shadowComparison(candidates, 1);
    expect(result.overlap).toBe(0);
    expect(result.alternative.predictedCategoriesPerSecond).toBeGreaterThan(result.baseline.predictedCategoriesPerSecond);
    expect(result.verifiedFactYield).toBeNull();
    expect(JSON.stringify(candidates)).toBe(before);
  });
});
