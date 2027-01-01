/**
 * Meaning learned from the crawled text itself (distributional semantics): a word is described by the words
 * that appear around it, weighted by positive pointwise mutual information. No external model. Needs volume:
 * with little text the vectors are thin, so callers report how much evidence each result rests on.
 */
import { createHash } from "node:crypto";

export type Context = Array<[string, Array<[string, number]>]>;
export type Vector = Map<string, number>;
const STOP = new Set("that this with from have were been their there which would could about into than then them they will also more most such only other some what when where your ours very just over each both".split(" "));
const tokens = (t: string) => (t.toLowerCase().match(/\p{L}[\p{L}\p{M}'-]{3,}/gu) ?? []).filter((w) => !STOP.has(w));
const top = <K>(m: Map<K, number>, n: number) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n);

/** Neighbours (window of 4) of the 40 most frequent words of one page. */
export function contextOf(text: string): Context {
  const w = tokens(text).slice(0, 20_000);
  const count = new Map<string, number>();
  for (const x of w) count.set(x, (count.get(x) ?? 0) + 1);
  const near = new Map<string, Map<string, number>>(top(count, 40).filter((x) => x[1] > 1).map(([t]) => [t, new Map()]));
  w.forEach((x, i) => {
    const m = near.get(x);
    if (m) for (let j = Math.max(0, i - 4); j <= Math.min(w.length - 1, i + 4); j++) if (w[j] !== x) m.set(w[j], (m.get(w[j]) ?? 0) + 1);
  });
  return [...near].map(([t, m]) => [t, top(m, 10)]);
}

/** Hashes of substantial sentences: reuse is detected without storing the sentence. */
export function passagesOf(text: string): string[] {
  const out = new Set<string>();
  for (const s of text.split(/(?<=[.!?।。])\s+|\n+/)) {
    const norm = tokens(s).join(" ");
    if (norm.length >= 60 && out.size < 200) out.add(createHash("sha256").update(norm).digest("hex").slice(0, 16));
  }
  return [...out];
}

/** PPMI word vectors over a set of page contexts. */
export function vectors(contexts: Context[]): Map<string, Vector> {
  const pair = new Map<string, Vector>(), word = new Map<string, number>(), ctx = new Map<string, number>();
  let total = 0;
  for (const c of contexts) for (const [w, ns] of c) for (const [n, k] of ns) {
    const v = pair.get(w) ?? new Map<string, number>();
    v.set(n, (v.get(n) ?? 0) + k); pair.set(w, v);
    word.set(w, (word.get(w) ?? 0) + k); ctx.set(n, (ctx.get(n) ?? 0) + k); total += k;
  }
  for (const [w, v] of pair) for (const [n, k] of v) {
    // Add-one-half smoothing on the ratio keeps rare pairs from dominating.
    const pmi = Math.log2(((k + 0.5) * total) / (word.get(w)! * ctx.get(n)!));
    if (pmi > 0) v.set(n, pmi); else v.delete(n);
  }
  return pair;
}

export function cosine(a: Vector, b: Vector): number {
  let dot = 0, x = 0, y = 0;
  for (const [k, v] of a) { x += v * v; dot += v * (b.get(k) ?? 0); }
  for (const v of b.values()) y += v * v;
  return x && y ? Math.round((dot / Math.sqrt(x * y)) * 1e6) / 1e6 : 0;
}

/** How far each word's company changed between two periods. */
export function meaningShift(before: Context[], after: Context[], minNeighbours = 3) {
  const raw = (cs: Context[]) => {
    const m = new Map<string, Vector>();
    for (const c of cs) for (const [w, ns] of c) { const v = m.get(w) ?? new Map<string, number>(); for (const [n, k] of ns) v.set(n, (v.get(n) ?? 0) + k); m.set(w, v); }
    return m;
  };
  const a = raw(before), b = raw(after);
  return [...a].flatMap(([w, v]) => {
    const u = b.get(w);
    if (!u || v.size < minNeighbours || u.size < minNeighbours) return [];
    return [{ word: w, shift: Math.round((1 - cosine(v, u)) * 1000) / 1000, evidence: Math.min(v.size, u.size) }];
  }).sort((x, y) => y.shift - x.shift).slice(0, 30);
}

/** A page as the average company its words keep, so two pages can match without sharing words. */
export function conceptVector(words: string[], space: Map<string, Vector>): Vector {
  const out: Vector = new Map();
  for (const w of words) for (const [k, v] of space.get(w) ?? []) out.set(k, (out.get(k) ?? 0) + v);
  return out;
}

/** Common schema.org types and their parents. */
const PARENT: Record<string, string> = Object.fromEntries(`Organization:Thing Person:Thing Place:Thing Event:Thing Product:Thing CreativeWork:Thing Action:Thing Intangible:Thing
Corporation:Organization NGO:Organization EducationalOrganization:Organization GovernmentOrganization:Organization LocalBusiness:Organization CollegeOrUniversity:EducationalOrganization
Article:CreativeWork NewsArticle:Article BlogPosting:Article ScholarlyArticle:Article TechArticle:Article Report:Article WebPage:CreativeWork WebSite:CreativeWork Dataset:CreativeWork
Book:CreativeWork SoftwareApplication:CreativeWork SoftwareSourceCode:CreativeWork MediaObject:CreativeWork ImageObject:MediaObject VideoObject:MediaObject AudioObject:MediaObject DataDownload:MediaObject
Review:CreativeWork HowTo:CreativeWork FAQPage:WebPage CollectionPage:WebPage AboutPage:WebPage DataCatalog:CreativeWork Course:CreativeWork Recipe:HowTo
BusinessEvent:Event EducationEvent:Event AdministrativeArea:Place Country:AdministrativeArea City:AdministrativeArea Offer:Intangible Service:Intangible JobPosting:Intangible BreadcrumbList:Intangible ItemList:Intangible`
  .split(/\s+/).map((p) => p.split(":")));

export function mapTypes(types: string[]) {
  return types.map((t) => {
    const name = t.replace(/^.*[/#]/, "");
    if (name !== "Thing" && !Object.hasOwn(PARENT, name)) return { type: name, mapped: false, chain: [name] };
    const chain = [name];
    while (Object.hasOwn(PARENT, chain.at(-1)!)) chain.push(PARENT[chain.at(-1)!]);
    return { type: name, mapped: true, chain };
  });
}
