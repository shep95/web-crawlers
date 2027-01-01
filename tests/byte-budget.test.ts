import { describe, expect, it } from "vitest";
import { ByteBudget, positiveInteger } from "../src/corpus/byte-budget.js";

describe("pre-fetch byte reservations", () => {
  it("never exceeds process budget across independent callers", () => {
    const b = new ByteBudget(100);
    const a = b.reserveUpTo(8, 30);
    expect(a.length).toBe(3);
    expect(b.stats).toEqual({ limitBytes: 100, reservedBytes: 90, availableBytes: 10 });
    expect(b.tryReserve(11)).toBe(null);
    const remainder = b.tryReserve(10)!;
    expect(b.stats.reservedBytes).toBe(100);
    a[0]();
    a[0](); // idempotent cleanup
    expect(b.stats.reservedBytes).toBe(70);
    remainder();
    a.slice(1).forEach((release) => release());
    expect(b.stats.reservedBytes).toBe(0);
  });
  it("does not partially reserve an oversized job", () => {
    const b = new ByteBudget(10);
    expect(b.reserveUpTo(10, 11)).toEqual([]);
    expect(b.stats.availableBytes).toBe(10);
    expect(b.reserveUpTo(0, 1)).toEqual([]);
  });
  it("rejects invalid capacities, requests and config", () => {
    for (const n of [0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => new ByteBudget(n)).toThrow(RangeError);
      expect(() => new ByteBudget(10).tryReserve(n)).toThrow(RangeError);
    }
    expect(() => new ByteBudget(10).reserveUpTo(-1, 1)).toThrow(RangeError);
    expect(() => positiveInteger("", 10, "test")).toThrow(RangeError);
    expect(() => positiveInteger("NaN", 10, "test")).toThrow(RangeError);
    expect(positiveInteger(undefined, 10, "test")).toBe(10);
    expect(positiveInteger("20", 10, "test")).toBe(20);
  });
});
