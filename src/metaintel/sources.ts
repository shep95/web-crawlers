/**
 * Public metadata databases, keyless. One bounded GET per query through the guarded fetcher.
 * Inputs are infrastructure, artifact and publication identifiers; there is no person lookup.
 */
import { safeFetchJson, safeFetchText } from "../net/safe-fetch.js";
import { verifyArtifact, verifyInclusion, verifySet } from "./verify.js";

export interface Http { json(url: string): Promise<any>; text(url: string, headers?: Record<string, string>): Promise<string> }
export const liveHttp: Http = {
  json: (u) => safeFetchJson(u, { timeoutMs: 15_000 }),
  text: (u, headers) => safeFetchText(u, { timeoutMs: 15_000, maxBytes: 2 * 1024 * 1024, headers }),
};

const DOMAIN = /^(?=.{3,253}$)([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const e = encodeURIComponent;
interface Source { roots: number[]; input: string; check: RegExp; run(q: string, h: Http): Promise<unknown> }

const dnsTxt = async (name: string, h: Http) => {
  const r = await h.json(`https://dns.google/resolve?name=${e(name)}&type=TXT`);
  return ((r.Answer ?? []) as Array<{ data: string }>).map((a) => a.data.replace(/^"|"$/g, "").replace(/"\s*"/g, ""));
};
const withoutMail = (v: string) => v.replace(/mailto:[^;,\s]+/gi, "mailto:[redacted]");

/** One log entry with its evidence checked locally. `artifact` enables signature verification. */
export async function rekor(logIndex: string, h: Http, artifact?: Buffer) {
  const [entries, key] = await Promise.all([h.json(`https://rekor.sigstore.dev/api/v1/log/entries?logIndex=${logIndex}`), h.text("https://rekor.sigstore.dev/api/v1/log/publicKey")]);
  return Object.entries<any>(entries).map(([uuid, v]) => ({
    uuid, logIndex: v.logIndex, integratedTime: v.integratedTime,
    inclusionVerified: v.verification?.inclusionProof ? verifyInclusion(v.body, v.verification.inclusionProof) : null,
    timestampVerified: v.verification?.signedEntryTimestamp ? verifySet(v, v.verification.signedEntryTimestamp, key) : null,
    ...(artifact ? { artifact: verifyArtifact(v.body, artifact) } : {}),
  }));
}

export const SOURCES: Record<string, Source> = {
  certificates: { roots: [1, 27, 39], input: "domain", check: DOMAIN, run: async (q, h) =>
    ((await h.json(`https://crt.sh/?q=${e(q)}&output=json&exclude=expired`)) as any[]).slice(0, 200).map((c) => ({ id: c.id, issuer: c.issuer_name, names: String(c.name_value).split("\n").filter((n) => !n.includes("@")), notBefore: c.not_before, notAfter: c.not_after, loggedAt: c.entry_timestamp })) },
  dns: { roots: [11, 12], input: "domain", check: DOMAIN, run: async (q, h) => {
    const [txt, dmarc] = await Promise.all([dnsTxt(q, h), dnsTxt(`_dmarc.${q}`, h)]);
    return { txt, spf: txt.filter((t) => /^v=spf1/i.test(t)), dmarc: dmarc.filter((t) => /^v=DMARC1/i.test(t)).map(withoutMail) };
  } },
  routing: { roots: [3, 30, 45], input: "IPv4/IPv6 prefix", check: /^[0-9a-f.:]+\/\d{1,3}$/i, run: async (q, h) => {
    const [now, history] = await Promise.all([
      h.json(`https://stat.ripe.net/data/routing-status/data.json?resource=${e(q)}`),
      h.json(`https://stat.ripe.net/data/routing-history/data.json?resource=${e(q)}&max_rows=100`),
    ]);
    return { status: now.data, history: history.data?.by_origin };
  } },
  rpki: { roots: [4], input: "AS number and prefix, e.g. 13335,1.1.1.0/24", check: /^\d{1,10},[0-9a-f.:]+\/\d{1,3}$/i, run: async (q, h) => {
    const [asn, prefix] = q.split(",");
    return (await h.json(`https://stat.ripe.net/data/rpki-validation/data.json?resource=${asn}&prefix=${e(prefix)}`)).data;
  } },
  peering: { roots: [31], input: "AS number", check: /^\d{1,10}$/, run: async (q, h) =>
    ((await h.json(`https://www.peeringdb.com/api/net?asn=${q}&depth=1`)).data ?? []).map((n: any) => ({ name: n.name, asn: n.asn, type: n.info_type, exchanges: n.netixlan_set, facilities: n.netfac_set, updated: n.updated })) },
  rekorEntry: { roots: [25, 26, 28], input: "log index", check: /^\d{1,12}$/, run: async (q, h) => rekor(q, h) },
  addresses: { roots: [2], input: "hostname", check: DOMAIN, run: async (q, h) => {
    const answers = await Promise.all(["A", "AAAA"].map((t) => h.json(`https://dns.google/resolve?name=${e(q)}&type=${t}`)));
    return [...new Set(answers.flatMap((r) => (r.Answer ?? []).filter((a: any) => a.type === 1 || a.type === 28).map((a: any) => a.data)))].sort();
  } },
  ctlogs: { roots: [27], input: "the word all", check: /^all$/, run: async (_q, h) => {
    const list = await h.json("https://www.gstatic.com/ct/log_list/v3/log_list.json");
    return (list.operators ?? []).flatMap((o: any) => [...(o.logs ?? []), ...(o.tiled_logs ?? [])].map((l: any) => ({ operator: o.name, description: l.description, logId: l.log_id, state: Object.keys(l.state ?? {})[0], interval: l.temporal_interval })));
  } },
  dkim: { roots: [12], input: "selector,domain", check: /^[a-z0-9_-]{1,63},([a-z0-9-]+\.)+[a-z]{2,63}$/i, run: async (q, h) => {
    const [selector, domain] = q.split(",");
    return { selector, records: (await dnsTxt(`${selector}._domainkey.${domain}`, h)).filter((t) => /(^|;)\s*p=/.test(t)) };
  } },
  satellite: { roots: [24], input: "west,south,east,north", check: /^-?\d{1,3}(\.\d+)?(,-?\d{1,3}(\.\d+)?){3}$/, run: async (q, h) =>
    ((await h.json(`https://earth-search.aws.element84.com/v1/search?bbox=${q}&limit=25&collections=sentinel-2-l2a`)).features ?? []).map((f: any) => ({ id: f.id, platform: f.properties?.platform, acquired: f.properties?.datetime, groundSampleDistanceM: f.properties?.gsd, cloudCover: f.properties?.["eo:cloud_cover"], bbox: f.bbox })) },
  /** Wider history than this system's own needs a provider you are licensed to use (Common Output Format): PASSIVE_DNS_URL with {q}. */
  passivedns: { roots: [2], input: "domain", check: DOMAIN, run: async (q, h) => {
    const url = process.env.PASSIVE_DNS_URL;
    if (!url?.includes("{q}")) throw new Error("PASSIVE_DNS_URL is not configured");
    return (await h.text(url.replace("{q}", e(q)), process.env.PASSIVE_DNS_TOKEN ? { authorization: process.env.PASSIVE_DNS_TOKEN } : undefined)).split("\n").flatMap((l) => {
      try { const r = JSON.parse(l); return [{ name: r.rrname, type: r.rrtype, data: r.rdata, firstSeen: r.time_first, lastSeen: r.time_last, count: r.count }]; } catch { return []; }
    }).slice(0, 500);
  } },
  commoncrawl: { roots: [29], input: "domain", check: DOMAIN, run: async (q, h) => {
    const latest = (await h.json("https://index.commoncrawl.org/collinfo.json"))[0];
    const lines = await h.text(`${latest["cdx-api"]}?url=${e(q)}/*&output=json&limit=100`);
    return { collection: latest.id, captures: lines.trim().split("\n").flatMap((l) => { try { const c = JSON.parse(l); return [{ url: c.url, timestamp: c.timestamp, digest: c.digest, mime: c.mime, status: c.status }]; } catch { return []; } }) };
  } },
  archive: { roots: [37, 47, 74], input: "domain", check: DOMAIN, run: async (q, h) => {
    const rows = await h.json(`https://web.archive.org/cdx/search/cdx?url=${e(q)}&output=json&limit=-200&fl=timestamp,statuscode,digest,mimetype`);
    return (rows as string[][]).slice(1).map(([timestamp, status, digest, mime]) => ({ timestamp, status, digest, mime }));
  } },
  softwareheritage: { roots: [32, 49], input: "origin URL", check: /^https:\/\/[\w.-]+\/[\w./-]+$/, run: async (q, h) => h.json(`https://archive.softwareheritage.org/api/1/origin/${q}/visit/latest/?require_snapshot=true`) },
  openalex: { roots: [33], input: "search words", check: /^[\p{L}\p{M}\p{N} .:-]{3,120}$/u, run: async (q, h) =>
    ((await h.json(`https://api.openalex.org/works?search=${e(q)}&per-page=25`)).results ?? []).map((w: any) => ({ id: w.id, doi: w.doi, title: w.title, published: w.publication_date, citedBy: w.cited_by_count, references: w.referenced_works, institutions: [...new Set((w.authorships ?? []).flatMap((a: any) => (a.institutions ?? []).map((i: any) => i.display_name)))] })) },
  crossref: { roots: [34], input: "DOI", check: /^10\.\d{4,9}\/[^\s?#]+$/, run: async (q, h) => {
    const m = (await h.json(`https://api.crossref.org/works/${e(q)}`)).message;
    return { doi: m.DOI, title: m.title?.[0], type: m.type, deposited: m.deposited?.["date-time"], created: m.created?.["date-time"], relations: m.relation, references: m["reference-count"], citedBy: m["is-referenced-by-count"] };
  } },
  gleif: { roots: [35, 42], input: "LEI", check: /^[A-Z0-9]{20}$/, run: async (q, h) => {
    const d = (await h.json(`https://api.gleif.org/api/v1/lei-records/${q}`)).data.attributes;
    return { lei: d.lei, name: d.entity?.legalName?.name, jurisdiction: d.entity?.jurisdiction, status: d.entity?.status, registration: d.registration };
  } },
  wikidata: { roots: [36], input: "item id, e.g. Q42", check: /^Q\d{1,12}$/, run: async (q, h) => {
    const item = (await h.json(`https://www.wikidata.org/wiki/Special:EntityData/${q}.json`)).entities[q];
    // Records about people are refused: this engine does not build profiles.
    if (item.claims?.P31?.some((c: any) => c.mainsnak?.datavalue?.value?.id === "Q5")) return { refused: "item describes a person" };
    return { id: q, label: item.labels?.en?.value, modified: item.modified, statements: Object.entries<any>(item.claims ?? {}).map(([property, c]) => ({ property, count: c.length, referenced: c.filter((x: any) => x.references?.length).length })) };
  } },
};

export async function query(name: string, q: string, http: Http = liveHttp) {
  const s = Object.hasOwn(SOURCES, name) ? SOURCES[name] : undefined;
  if (!s) return { ok: false as const, error: "UNKNOWN_SOURCE" };
  const input = q.trim();
  if (!s.check.test(input) || input.includes("..")) return { ok: false as const, error: "INVALID_INPUT", expected: s.input };
  try { return { ok: true as const, source: name, query: input, observedAt: new Date().toISOString(), data: await s.run(input, http) }; }
  catch (err) { return { ok: false as const, error: "SOURCE_UNAVAILABLE", message: String((err as Error).message).slice(0, 200) }; }
}
