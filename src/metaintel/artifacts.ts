/**
 * Parsers for metadata carried by response headers and public files. Each takes bytes or headers already
 * fetched by the crawler; none makes a request. Malformed input yields null rather than a guess.
 */
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { parse as parseToml } from "smol-toml";
import { accessibilityTree, diffPdfRevisions, parseIptc, parseWoff2Name, parseYarnOrPnpm } from "./formats2.js";

export type Found = Record<string, unknown>;
const cap = <T>(a: T[], n = 100) => a.slice(0, n);
const json = (t: string): Record<string, any> | null => { try { const v = JSON.parse(t); return v && typeof v === "object" ? v : null; } catch { return null; } };
const noQuery = (u: string) => u.replace(/[?#].*$/, "");

export function parseEtag(v: string): Found {
  const weak = v.startsWith("W/");
  return { validator: weak ? "weak" : "strong", tag: v.slice(weak ? 2 : 0).replace(/^"|"$/g, "") };
}

export function parseLinkHeader(v: string): Found {
  const links = [...v.matchAll(/<([^>]*)>\s*((?:;[^;,]*(?:"[^"]*")?)*)/g)].map((m) => ({ target: noQuery(m[1]), rel: /rel\s*=\s*"?([^";,]+)/i.exec(m[2])?.[1]?.trim() ?? null }));
  return { links: cap(links), relations: [...new Set(links.map((l) => l.rel).filter(Boolean))] };
}

export function parseServerTiming(v: string): Found {
  return { metrics: cap(v.split(",").map((part) => {
    const [name, ...params] = part.split(";").map((s) => s.trim());
    const dur = params.map((p) => /^dur=([\d.]+)$/i.exec(p)?.[1]).find(Boolean);
    return { name, durationMs: dur ? Number(dur) : null };
  }).filter((m) => m.name)) };
}

export function parseCsp(v: string): Found {
  const directives: Record<string, string[]> = {};
  for (const part of v.split(";")) {
    const [name, ...values] = part.trim().split(/\s+/);
    // Nonces and hashes are per-response values, not policy.
    if (name) directives[name.toLowerCase()] ??= values.filter((x) => !/^'(nonce|sha\d+)-/.test(x));
  }
  const all = Object.values(directives).flat();
  return {
    directives, origins: cap([...new Set(all.filter((x) => /^(https?:\/\/|\*\.|[\w-]+(\.[\w-]+)+)/.test(x)))]),
    weak: ["'unsafe-inline'", "'unsafe-eval'", "*"].filter((x) => all.includes(x)),
    fingerprint: createHash("sha256").update(Object.keys(directives).sort().map((k) => `${k} ${[...directives[k]].sort().join(" ")}`).join(";")).digest("hex"),
  };
}

export function parseManifest(text: string): Found | null {
  const m = json(text);
  if (!m || !(m.name || m.short_name) || !(m.icons || m.start_url || m.display)) return null;
  return { name: m.name ?? m.short_name, display: m.display ?? null, startUrl: m.start_url ? noQuery(String(m.start_url)) : null, permissions: m.permissions ?? [], shareTarget: !!m.share_target, protocolHandlers: (m.protocol_handlers ?? []).map((p: any) => p.protocol), icons: (m.icons ?? []).length };
}

export function parseSourceMap(text: string): Found | null {
  const m = json(text);
  if (!m || m.version !== 3 || !Array.isArray(m.sources)) return null;
  // Source paths only; embedded source text is deliberately not kept.
  return { version: 3, file: m.file ?? null, sources: cap(m.sources.map((s: string) => noQuery(String(s))), 200), sourceCount: m.sources.length, embedsSource: Array.isArray(m.sourcesContent) };
}

export function parseLockfile(filename: string, text: string): Found | null {
  const name = filename.toLowerCase();
  let pkgs: Array<{ name: string; version: string; deps: string[] }> = [];
  if (name.endsWith("package-lock.json")) {
    const m = json(text);
    if (!m?.packages) return null;
    pkgs = Object.entries<any>(m.packages).filter(([k]) => k).map(([k, v]) => ({ name: k.split("node_modules/").pop()!, version: String(v.version ?? ""), deps: Object.keys(v.dependencies ?? {}) }));
  } else if (/(cargo|poetry|uv)\.lock$/.test(name)) {
    let m: any; try { m = parseToml(text); } catch { return null; }
    pkgs = (m.package ?? []).map((p: any) => ({ name: p.name, version: String(p.version), deps: Array.isArray(p.dependencies) ? p.dependencies.map((d: string) => d.split(" ")[0]) : Object.keys(p.dependencies ?? {}) }));
  } else return parseYarnOrPnpm(filename, text);
  return { packageCount: pkgs.length, packages: cap(pkgs.map((p) => `${p.name}@${p.version}`), 500), edges: pkgs.reduce((s, p) => s + p.deps.length, 0) };
}

export function parseSbom(text: string): Found | null {
  const m = json(text);
  if (!m) return null;
  const cdx = m.bomFormat === "CycloneDX";
  if (!cdx && !m.spdxVersion) return null;
  const items: any[] = (cdx ? m.components : m.packages) ?? [];
  const licence = (c: any) => (cdx ? (c.licenses ?? []).map((l: any) => l.expression ?? l.license?.id ?? l.license?.name) : [c.licenseConcluded, c.licenseDeclared]);
  return { format: cdx ? `CycloneDX ${m.specVersion}` : m.spdxVersion, componentCount: items.length, components: cap(items.map((c) => `${c.name}@${c.version ?? c.versionInfo ?? "?"}`), 500), licenses: cap([...new Set(items.flatMap(licence).filter((x) => x && x !== "NOASSERTION"))]) };
}

export function parseContainerManifest(text: string): Found | null {
  const m = json(text);
  if (!m || m.schemaVersion !== 2 || !(m.layers || m.manifests)) return null;
  return {
    mediaType: m.mediaType ?? null, configDigest: m.config?.digest ?? null,
    layers: cap((m.layers ?? []).map((l: any) => ({ digest: l.digest, size: l.size }))),
    platforms: cap((m.manifests ?? []).map((x: any) => ({ digest: x.digest, os: x.platform?.os, architecture: x.platform?.architecture }))),
  };
}

/** TrueType/OpenType/WOFF/WOFF2 `name` table. */
export function parseFont(b: Buffer): Found | null {
  try {
    const magic = b.toString("latin1", 0, 4);
    if (magic === "wOF2") { const t = parseWoff2Name(b); return t ? nameTable(t, "woff2") : null; }
    const woff = magic === "wOFF";
    if (!woff && magic !== "OTTO" && magic !== "\0\x01\0\0") return null;
    const count = b.readUInt16BE(woff ? 12 : 4);
    let table: Buffer | null = null;
    for (let i = 0; i < count; i++) {
      const at = woff ? 44 + i * 20 : 12 + i * 16;
      if (b.toString("latin1", at, at + 4) !== "name") continue;
      if (woff) {
        const off = b.readUInt32BE(at + 4), len = b.readUInt32BE(at + 8), orig = b.readUInt32BE(at + 12);
        const raw = b.subarray(off, off + len);
        table = len < orig ? inflateSync(raw, { maxOutputLength: 1 << 20 }) : raw;
      } else table = b.subarray(b.readUInt32BE(at + 8), b.readUInt32BE(at + 8) + b.readUInt32BE(at + 12));
    }
    return table ? nameTable(table, woff ? "woff" : "sfnt") : null;
  } catch { return null; }
}

function nameTable(table: Buffer, format: string): Found | null {
  try {
    const keys: Record<number, string> = { 0: "copyright", 1: "family", 2: "subfamily", 5: "version", 13: "license", 14: "licenseUrl" };
    const out: Found = { format };
    const strings = table.readUInt16BE(4);
    for (let i = 0; i < table.readUInt16BE(2); i++) {
      const r = 6 + i * 12, platform = table.readUInt16BE(r), key = keys[table.readUInt16BE(r + 6)];
      if (!key || out[key]) continue;
      const len = table.readUInt16BE(r + 8), off = strings + table.readUInt16BE(r + 10);
      const raw = Buffer.from(table.subarray(off, off + len));
      out[key] = platform === 1 ? raw.toString("latin1") : raw.swap16().toString("utf16le");
    }
    return out;
  } catch { return null; }
}

export function parseSvg(text: string): Found | null {
  const root = /<svg\b[^>]{0,4000}>/i.exec(text)?.[0];
  if (!root) return null;
  const attr = (n: string) => new RegExp(`\\s${n}\\s*=\\s*["']([^"']*)["']`).exec(root)?.[1] ?? null;
  const elements: Record<string, number> = {};
  for (const m of text.matchAll(/<([a-zA-Z][\w-]*)/g)) elements[m[1]] = (elements[m[1]] ?? 0) + 1;
  return { viewBox: attr("viewBox"), width: attr("width"), height: attr("height"), elements, generator: /<!--\s*(?:Generator:|Created with)([^>\n]{0,200}?)-->/i.exec(text)?.[1]?.trim() ?? null, scripted: !!elements.script };
}

/** Incremental saves append a new %%EOF. Linearized files carry an extra one that is not a revision. */
export function parsePdfRevisions(b: Buffer): Found | null {
  if (b.toString("latin1", 0, 5) !== "%PDF-") return null;
  const ends: number[] = [];
  for (let i = b.indexOf("%%EOF"); i >= 0 && ends.length < 200; i = b.indexOf("%%EOF", i + 5)) ends.push(i + 5);
  const linearized = b.subarray(0, 2048).includes("/Linearized");
  const real = linearized && ends.length > 1 ? ends.slice(1) : ends;
  return { revisions: real.length, boundaries: real, linearized };
}

/** XMP packet in any container. Person-name fields (creator, credit) are not collected here. */
export function parseXmp(b: Buffer): Found | null {
  const start = b.indexOf("<x:xmpmeta");
  const end = start < 0 ? -1 : b.indexOf("</x:xmpmeta>", start);
  if (end < 0) return null;
  const x = b.toString("utf8", start, Math.min(end, start + 512 * 1024));
  const get = (n: string) => new RegExp(`${n}="([^"]*)"|<${n}[^>]{0,500}>\\s{0,200}(?:<rdf:\\w+>\\s{0,200}<rdf:li[^>]{0,500}>)?([^<]{1,2000})<`).exec(x)?.slice(1).find(Boolean)?.trim();
  const fields = ["xmp:CreatorTool", "xmp:CreateDate", "xmp:ModifyDate", "xmpMM:DocumentID", "xmpMM:InstanceID", "dc:rights", "xmpRights:WebStatement", "photoshop:DateCreated"];
  return { namespaces: [...new Set([...x.matchAll(/xmlns:(\w+)=/g)].map((m) => m[1]))], ...Object.fromEntries(fields.flatMap((f) => { const v = get(f); return v ? [[f, v]] : []; })), historyEntries: (x.match(/stEvt:action/g) ?? []).length };
}

/** STAC item: the open metadata format for satellite scenes. */
export function parseStac(text: string): Found | null {
  const m = json(text);
  if (!m?.stac_version || m.type !== "Feature") return null;
  const p = m.properties ?? {};
  return { platform: p.platform ?? null, instruments: p.instruments ?? [], acquired: p.datetime ?? p.start_datetime ?? null, groundSampleDistanceM: p.gsd ?? null, cloudCover: p["eo:cloud_cover"] ?? null, bbox: m.bbox ?? null };
}

/** Runs every parser that applies to this response. Keys are catalog root numbers. */
export function parseArtifacts(headers: Record<string, string>, body: Buffer, url: string): Array<{ root: number; field: string; value: Found; method: string }> {
  const out: Array<{ root: number; field: string; value: Found; method: string }> = [];
  const add = (root: number, field: string, value: Found | null, method: string) => { if (value) out.push({ root, field, value, method }); };
  const h = (name: string, root: number, field: string, fn: (v: string) => Found) => { if (headers[name]) add(root, field, fn(headers[name]), `header:${name}`); };
  h("etag", 5, "entityTag", parseEtag);
  h("content-security-policy", 8, "contentSecurityPolicy", parseCsp);
  h("server-timing", 9, "serverTiming", parseServerTiming);
  h("link", 10, "linkRelations", parseLinkHeader);
  if (!body.length) return out;
  const path = noQuery(url).toLowerCase();
  const head = body.subarray(0, 512).toString("utf8").trimStart();
  const pdf = parsePdfRevisions(body);
  add(21, "pdfRevisions", pdf && { ...pdf, diff: diffPdfRevisions(body, pdf.boundaries as number[]) }, "pdf %%EOF boundaries and object redefinitions");
  add(23, "iptc", parseIptc(body), "IPTC-IIM record 2");
  if (/^<(!doctype html|html)/i.test(head)) add(15, "accessibilityTree", accessibilityTree(body.toString("utf8", 0, 2 << 20)), "static HTML roles and names");
  add(19, "font", parseFont(body), "sfnt name table");
  add(22, "xmpPacket", parseXmp(body), "xmp packet");
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && path.endsWith(".svg"))) add(20, "svg", parseSvg(body.toString("utf8", 0, 2 << 20)), "svg root");
  const ref = /\/\/[#@] sourceMappingURL=(\S+)\s*$/.exec(body.subarray(-2048).toString("utf8"))?.[1];
  if (ref && !ref.startsWith("data:")) add(7, "sourceMapReference", { reference: noQuery(ref) }, "sourceMappingURL comment");
  if (head.startsWith("{") && body.length <= 5 << 20) {
    const text = body.toString("utf8");
    add(7, "sourceMap", parseSourceMap(text), "source map v3");
    add(13, "webManifest", parseManifest(text), "web app manifest");
    add(16, "lockfile", parseLockfile(path, text), "lockfile");
    add(17, "containerManifest", parseContainerManifest(text), "OCI/Docker manifest");
    add(18, "sbom", parseSbom(text), "SBOM");
    add(24, "satelliteScene", parseStac(text), "STAC item");
  } else if (/((cargo|poetry|uv|yarn)\.lock|pnpm-lock\.yaml)$/.test(path)) add(16, "lockfile", parseLockfile(path, body.toString("utf8")), "lockfile");
  return out;
}
