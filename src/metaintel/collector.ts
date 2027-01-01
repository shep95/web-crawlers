/**
 * Feeds the history from the crawler. With METAINTEL_LOOKUPS=on it also fetches same-origin files a page
 * points to (favicon, manifest, source map) under robots rules, and looks up each domain once a day.
 */
import { createHash } from "node:crypto";
import { getDomain } from "tldts";
import { safeFetch, type SafeResponse } from "../net/safe-fetch.js";
import { robotsAllows } from "../metadata/pipeline.js";
import type { ResourceRecord } from "../metadata/types.js";
import type { Renderer } from "../corpus/crawler.js";
import { observe } from "./features.js";
import { parseManifest, parseSourceMap } from "./artifacts.js";
import type { Ledger, Row } from "./ledger.js";
import { query, liveHttp, type Http } from "./sources.js";

export interface Observed { url: string; record: ResourceRecord; response: SafeResponse; text: string; at: number }
export interface CollectorOptions { lookups: boolean; http?: Http; fetch?: (url: string) => Promise<SafeResponse>; allowed?: (url: string) => Promise<boolean>; renderer?: Renderer | null }

export function createCollector(ledger: Ledger, opts: CollectorOptions) {
  const lastLookup = new Map<string, number>();
  const get = opts.fetch ?? ((u: string) => safeFetch(u, { maxBytes: 2 * 1024 * 1024, timeoutMs: 8000, followRedirects: false }));
  const allowed = opts.allowed ?? (async (u: string) => (await robotsAllows(u)).allowed !== false);

  // One fetch per referenced file per day, however many pages point at it.
  const fetched = new Map<string, { at: number; value: string }>();
  const running = new Set<Promise<void>>();

  async function referenced(o: Observed, rows: Row[]) {
    const manifest = /<link[^>]{0,300}rel=["']manifest["'][^>]{0,300}>/i.exec(o.response.body.toString("utf8", 0, 200_000))?.[0];
    const map = o.response.headers["sourcemap"] ?? o.record.fields.map((f) => (f.field === "sourceMapReference" ? (f.value as { reference: string }).reference : null)).find(Boolean);
    const targets: Array<[string, string | undefined]> = [
      ["faviconHash", rows.find((r) => r.key === "faviconUrl")?.value],
      ["webManifest", manifest && /href=["']([^"']+)/i.exec(manifest)?.[1]],
      ["sourceMap", map ?? undefined],
    ];
    for (const [key, ref] of targets) {
      if (!ref) continue;
      try {
        const url = new URL(ref, o.url);
        if (url.origin !== new URL(o.url).origin) continue;
        const seen = fetched.get(url.toString());
        if (seen && o.at - seen.at < 86_400_000) { if (seen.value !== "null") rows.push({ subject: o.url, key, at: o.at, value: seen.value }); continue; }
        if (!(await allowed(url.toString()))) continue;
        const res = await get(url.toString());
        if (res.status !== 200 || res.truncated) continue;
        const value = key === "faviconHash" ? createHash("sha256").update(res.body).digest("hex") : JSON.stringify((key === "webManifest" ? parseManifest : parseSourceMap)(res.body.toString("utf8")));
        if (fetched.size > 5000) fetched.delete(fetched.keys().next().value!);
        fetched.set(url.toString(), { at: o.at, value });
        if (value !== "null") rows.push({ subject: o.url, key, at: o.at, value });
      } catch { /* a referenced file is optional */ }
    }
  }

  async function domain(url: string, at: number, rows: Row[]) {
    const name = getDomain(new URL(url).hostname);
    if (!name || at - (lastLookup.get(name) ?? -Infinity) < 86_400_000) return;
    if (lastLookup.size > 5000) lastLookup.delete(lastLookup.keys().next().value!);
    lastLookup.set(name, at);
    for (const source of ["dns", "certificates", "archive"]) {
      const r = await query(source, name, opts.http ?? liveHttp);
      if (!r.ok) continue;
      // Sorted so that answer order alone never looks like a change.
      const value = source === "certificates" ? [...new Set((r.data as Array<{ names: string[] }>).flatMap((c) => c.names))].sort()
        : source === "archive" ? (r.data as Array<{ digest: string }>).at(-1)?.digest
        : { spf: (r.data as { spf: string[] }).spf, dmarc: (r.data as { dmarc: string[] }).dmarc, txt: [...(r.data as { txt: string[] }).txt].sort() };
      if (value) rows.push({ subject: `domain:${name}`, key: source, at, value: JSON.stringify(value) });
    }
  }

  /** Corporate records and the host's addresses, once a day each. */
  async function records(o: Observed, rows: Row[]) {
    const lei = o.record.fields.find((f) => f.field === "lei")?.value;
    if (typeof lei === "string" && o.at - (lastLookup.get(`lei:${lei}`) ?? -Infinity) >= 86_400_000) {
      lastLookup.set(`lei:${lei}`, o.at);
      const r = await query("gleif", lei, opts.http ?? liveHttp);
      if (r.ok) {
        const d = r.data as { name?: string; status?: string; jurisdiction?: string; registration?: { status?: string } };
        for (const [key, value] of Object.entries({ legalName: d.name, entityStatus: d.status, jurisdiction: d.jurisdiction, registrationStatus: d.registration?.status })) if (value) rows.push({ subject: `lei:${lei}`, key, at: o.at, value });
      }
    }
    const host = new URL(o.url).hostname;
    if (o.at - (lastLookup.get(`ip:${host}`) ?? -Infinity) >= 86_400_000) {
      lastLookup.set(`ip:${host}`, o.at);
      const r = await query("addresses", host, opts.http ?? liveHttp);
      if (r.ok) for (const address of r.data as string[]) rows.push({ subject: `host:${host}`, key: `ip:${address}`, at: o.at, value: "resolved" });
    }
  }

  /** The browser's own accessibility tree, when rendering is enabled. Once a day per page. */
  async function accessibility(o: Observed, rows: Row[]) {
    if (!opts.renderer || !(await allowed(o.url)) || !/html/.test(o.response.headers["content-type"] ?? "") || o.at - (lastLookup.get(`ax:${o.url}`) ?? -Infinity) < 86_400_000) return;
    lastLookup.set(`ax:${o.url}`, o.at);
    let tree: Array<{ role: string; name: string }> | null = null;
    await opts.renderer.render(o.url, { onAccessibility: (n) => { tree = n; } });
    if (tree) rows.push({ subject: o.url, key: "accessibilityTree", at: o.at, value: JSON.stringify(tree) });
  }

  const observer = async (o: Observed) => {
    const rows = observe(o.url, o.record, o.response.body, o.text, o.at, o.response.egress === "direct" ? o.response.remoteAddress : null);
    await ledger.record(rows);
    // Lookups run detached so a slow database never holds a crawl worker; excess pages are skipped.
    if (!opts.lookups || o.response.status >= 400 || running.size >= 4) return;
    const job: Promise<void> = (async () => {
      const extra: Row[] = rows.filter((r) => r.key === "faviconUrl");
      const known = extra.length;
      await referenced(o, extra);
      await domain(o.url, o.at, extra);
      await records(o, extra);
      await accessibility(o, extra);
      await ledger.record(extra.slice(known));
    })().catch(() => undefined).finally(() => running.delete(job));
    running.add(job);
  };
  return Object.assign(observer, { idle: async () => { await Promise.all(running); } });
}
