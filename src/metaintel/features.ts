/** What is remembered about one crawled page, so measurements run without a caller supplying inputs. */
import * as cheerio from "cheerio";
import { getDomain } from "tldts";
import { createHash } from "node:crypto";
import type { ResourceRecord } from "../metadata/types.js";
import type { Row } from "./ledger.js";
import { contextOf, passagesOf } from "./semantics.js";

const uniq = (a: string[], n: number) => [...new Set(a.filter(Boolean))].slice(0, n);
const KEEP = new Set(["entityTag", "contentSecurityPolicy", "linkRelations", "serverTiming", "title", "license", "version", "pdfRevisions", "lockfile", "sbom", "webManifest", "containerManifest", "font", "xmpPacket", "iptc", "satelliteScene", "dns", "structuredDataTypes"]);

export function observe(url: string, record: Pick<ResourceRecord, "fields" | "contentHash" | "httpStatus"> & { relationships?: ResourceRecord["relationships"] }, body: Buffer, text: string, at: number, address?: string | null): Row[] {
  const rows: Row[] = [];
  const add = (key: string, value: unknown) => { if (value !== undefined && value !== null && value !== "") rows.push({ subject: url, key, at, value: typeof value === "string" ? value : JSON.stringify(value) }); };
  add("httpStatus", String(record.httpStatus));
  // First-party passive DNS: the address this crawl actually connected to.
  if (address) rows.push({ subject: `host:${new URL(url).hostname}`, key: `ip:${address}`, at, value: "connected" });
  if ((record.httpStatus ?? 0) >= 400) return rows;
  add("contentHash", record.contentHash);
  const done = new Set<string>();
  for (const f of record.fields) if (KEEP.has(f.field) && !f.masked && f.sensitivity !== "personal" && !done.has(f.field)) { done.add(f.field); add(f.field, f.value); }
  const words = text.toLowerCase().match(/\p{L}[\p{L}\p{M}'-]{3,}/gu)?.slice(0, 20_000) ?? [];
  // Terms that occur once are dropped: they are mostly noise, and often names.
  const count = new Map<string, number>();
  for (const w of words) count.set(w, (count.get(w) ?? 0) + 1);
  add("terms", [...count].filter((x) => x[1] > 1).sort((a, b) => b[1] - a[1]).slice(0, 150));
  add("corrections", String((text.match(/(^|\n)\s*(correction|erratum|retraction|update)\s*[:\-—]/gi) ?? []).length));
  const context = contextOf(text);
  if (context.length) add("context", context);
  const passages = passagesOf(text);
  if (passages.length) add("passages", passages);
  const lineage = (record.relationships ?? []).filter((r) => r.type === "derived_from" || r.type === "canonical").slice(0, 20).map((r) => ({ type: r.type, target: r.target }));
  if (lineage.length) add("lineage", lineage);
  const head = body.subarray(0, 512).toString("utf8").trimStart();
  if (!/^<(!doctype html|html)/i.test(head)) return rows;
  const $ = cheerio.load(body.toString("utf8", 0, 2 << 20));
  const site = getDomain(new URL(url).hostname);
  const absolute = (v: string | undefined) => { try { const u = new URL(v!, url); return /^https?:$/.test(u.protocol) ? u : null; } catch { return null; } };
  const external = (sel: string, attr: string) => uniq($(sel).map((_, e) => { const u = absolute($(e).attr(attr)); return u && getDomain(u.hostname) !== site ? getDomain(u.hostname) ?? "" : ""; }).get(), 100);
  add("dependencies", [...new Set([...external("script[src]", "src"), ...external("link[rel=stylesheet]", "href")])]);
  add("links", external("a[href]", "href"));
  // Tag-path shingles: pages built from one template share them whatever the words say.
  const paths = $("body *").slice(0, 3000).map((_, e: any) => `${e.parent?.name}>${e.name}`).get() as string[];
  add("structure", uniq(paths.map((p, i) => createHash("sha1").update(`${p}|${paths[i + 1]}|${paths[i + 2]}`).digest("hex").slice(0, 10)), 300));
  const icon = absolute($('link[rel~="icon"]').attr("href"));
  add("faviconUrl", icon?.toString().replace(/[?#].*$/, ""));
  return rows;
}
