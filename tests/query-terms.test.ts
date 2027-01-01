import { describe, expect, it } from "vitest";
import { pgTsQuery, questionTerms } from "../src/corpus/query-terms.js";

describe("Unicode-preserving corpus query terms", () => {
  const cases: Array<[string, string[]]> = [
    ["हिमालय में बर्फबारी", ["हिमालय", "में", "बर्फबारी"]],
    ["भारत में वर्षा", ["भारत", "में", "वर्षा"]],
    ["বাংলায় আবহাওয়া", ["বাংলায়", "আবহাওয়া"]],
    ["العَرَبِيَّة الطقس", ["العَرَبِيَّة", "الطقس"]],
    ["தமிழ் மழை", ["தமிழ்", "மழை"]],
    ["café météo", ["café", "météo"]],
    ["cafe\u0301 me\u0301te\u0301o", ["café", "météo"]],
    ["東京都の気温", ["東京都の気温"]],
    ["天气 雨", ["天气", "雨"]],
    ["한국 날씨", ["한국", "날씨"]],
    ["Find datasets about northern India", ["datasets", "northern", "india"]],
    ["CAFE-21 v2.0 cafe-21", ["cafe-21", "v2.0"]],
  ];
  for (const [query, expected] of cases) {
    it(`preserves canonical terms: ${query}`, () => {
      expect(questionTerms(query)).toEqual(expected);
    });
  }
  it("retains marks when generating the safe prefix query", () => {
    expect(pgTsQuery(["हिमालय", "में", "बर्फबारी"])).toBe("हिमालय:* | में:* | बर्फबारी:*");
    expect(pgTsQuery(["cafe\u0301", "العَرَبِيَّة"])).toBe("café:* | العَرَبِيَّة:*");
  });
  it("does not accept operator syntax or standalone marks as terms", () => {
    expect(pgTsQuery(["!*", "hello' | !", "\u0301", "world"])).toBe("hello:* | world:*");
    expect(questionTerms("\u0301 !!! hello hello")).toEqual(["hello"]);
  });
  it("bounds terms and deduplicates canonical equivalents", () => {
    expect(questionTerms("cafe\u0301 café")).toEqual(["café"]);
    expect(questionTerms(Array.from({length: 20}, (_, i) => "term" + i).join(" "))).toHaveLength(12);
  });
});
