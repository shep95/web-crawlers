import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { changeRate, corpusViews, observedDecay, ownPassiveDns } from "../src/metaintel/corpus-views.js";
import { contextOf, cosine, mapTypes, meaningShift, passagesOf, vectors, conceptVector } from "../src/metaintel/semantics.js";
import { observe } from "../src/metaintel/features.js";
import { sqliteLedger } from "../src/metaintel/ledger.js";
import { BINDINGS } from "../src/metaintel/bindings.js";
import { playwrightRenderer } from "../src/corpus/render.js";

const DAY = 86_400_000;

describe("learned meaning", () => {
  it("sees a word change company", () => {
    const old = contextOf("apple orchard harvest fruit. apple orchard harvest fruit. apple orchard harvest fruit.");
    const now = contextOf("apple phone chip software. apple phone chip software. apple phone chip software.");
    expect(meaningShift([old], [now]).find((x) => x.word === "apple")!.shift).toBe(1);
    expect(meaningShift([old], [old])[0].shift).toBe(0);
  });
  it("matches words used the same way", () => {
    const text = (w: string) => contextOf(`${w} drives road engine wheels. ${w} drives road engine wheels. banana yellow fruit sweet. banana yellow fruit sweet.`);
    const space = vectors([text("automobile"), text("motorcar")]);
    expect(cosine(conceptVector(["automobile"], space), conceptVector(["motorcar"], space))).toBeGreaterThan(cosine(conceptVector(["automobile"], space), conceptVector(["banana"], space)));
  });
  it("maps schema types to parents and marks unknown ones", () => {
    expect(mapTypes(["NewsArticle", "Zzz"])).toEqual([{ type: "NewsArticle", mapped: true, chain: ["NewsArticle", "Article", "CreativeWork", "Thing"] }, { type: "Zzz", mapped: false, chain: ["Zzz"] }]);
  });
});

describe("cross-page measurements", () => {
  it("corrects change rate upward and measures decay", () => {
    const p = ["a", "b", "c", "d", "d"].map((value, i) => ({ at: i * DAY, value }));
    const r = changeRate(p)!;
    expect(r.correctedPerDay).toBeGreaterThan(r.naivePerDay);
    expect(observedDecay(p)[0]).toMatchObject({ maxAgeDays: 1, checked: 4, matchRate: 0.25 });
  });
  it("finds reuse, a stale copy after a correction, inheritance and passive dns", async () => {
    const ledger = sqliteLedger(":memory:");
    const wrong = "The northern valley received four hundred centimetres of snowfall during the January storm.";
    const fixed = "The northern valley received forty centimetres of snowfall during the January storm period.";
    const page = (url: string, at: number, text: string, extra = {}) => observe(url, { fields: [{ field: "license", value: "CC0" }] as never, contentHash: `${at}${url}`, httpStatus: 200, ...extra }, Buffer.from("x"), text, at, "93.184.216.34");
    await ledger.record(page("https://a.com/n", 1, wrong));
    await ledger.record(page("https://b.org/copy", 2, wrong, { relationships: [{ type: "derived_from", target: "https://a.com/n" }] }));
    await ledger.record(page("https://a.com/n", 3, `${fixed}\nCorrection: figure amended.`));
    const v = await corpusViews(ledger);
    expect(v.resistance[0]).toMatchObject({ corrected: "https://a.com/n", stillCarriedBy: ["https://b.org/copy"] });
    expect(v.inheritance[0]).toMatchObject({ child: "https://b.org/copy", retained: ["license"] });
    expect(passagesOf(wrong)).toHaveLength(1);
    expect((await ownPassiveDns(ledger, "a.com"))[0]).toMatchObject({ address: "93.184.216.34", firstSeen: 1, lastSeen: 3, count: 2 });
  });
  it("binds all 84 roots", () => expect(BINDINGS).toHaveLength(84));
});

describe("browser accessibility tree", () => {
  it("reads roles and names from a real browser", async () => {
    const server = createServer((_q, r) => r.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><button id=b></button><script>document.getElementById("b").setAttribute("aria-label","Send")</script>'));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const renderer = playwrightRenderer({ urlPolicy: () => ({ ok: true }) });
    let nodes: Array<{ role: string; name: string }> = [];
    await renderer.render(`http://127.0.0.1:${(server.address() as { port: number }).port}/`, { onAccessibility: (n) => (nodes = n) });
    await renderer.close();
    server.close();
    expect(nodes).toContainEqual({ role: "button", name: "Send" });
  }, 60_000);
});
