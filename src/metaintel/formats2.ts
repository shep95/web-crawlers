/** Deeper format parsers: yarn/pnpm locks, WOFF2, PDF revision diffs, IPTC, and a static accessibility tree. */
import { brotliDecompressSync } from "node:zlib";
import { load as yaml } from "js-yaml";
import * as cheerio from "cheerio";

type Found = Record<string, unknown>;
const summary = (pkgs: string[], edges: number): Found => ({ packageCount: pkgs.length, packages: pkgs.slice(0, 500), edges });

export function parseYarnOrPnpm(filename: string, text: string): Found | null {
  const name = filename.toLowerCase();
  if (name.endsWith("pnpm-lock.yaml")) {
    let m: any; try { m = yaml(text); } catch { return null; }
    if (!m?.lockfileVersion) return null;
    const entries = Object.entries<any>(m.snapshots ?? m.packages ?? {});
    const ids = [...new Set(entries.map(([k]) => k.replace(/^\//, "").replace(/\(.*$/, "")))];
    return summary(ids, entries.reduce((s, [, v]) => s + Object.keys(v?.dependencies ?? {}).length, 0));
  }
  if (!name.endsWith("yarn.lock")) return null;
  const ids: string[] = [];
  let spec = "", edges = 0, inDeps = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\S.*:$/.test(line)) { spec = line.replace(/^"/, "").split(/,|:$/)[0].replace(/"$/, ""); inDeps = false; }
    const version = /^ {2}version:? "?([^"\s]+)"?/.exec(line)?.[1];
    if (version && spec && spec !== "__metadata") ids.push(`${spec.slice(0, spec.indexOf("@", 1))}@${version}`);
    if (/^ {2}\S/.test(line)) inDeps = /^ {2}dependencies:/.test(line);
    else if (inDeps && /^ {4}\S/.test(line)) edges++;
  }
  return ids.length ? summary(ids, edges) : null;
}

/** WOFF2 keeps the `name` table untransformed inside one Brotli stream, so it can be sliced out by offset. */
export function parseWoff2Name(b: Buffer): Buffer | null {
  try {
    if (b.toString("latin1", 0, 4) !== "wOF2" || b.toString("latin1", 4, 8) === "ttcf") return null;
    const count = b.readUInt16BE(12);
    let at = 48;
    const base128 = () => { let v = 0; for (let i = 0; i < 5; i++) { const c = b[at++]; v = v * 128 + (c & 127); if (!(c & 128)) return v; } throw new Error("bad integer"); };
    let offset = 0, found: [number, number] | null = null;
    for (let i = 0; i < count; i++) {
      const flags = b[at++], tag = flags & 63;
      if (tag === 63) at += 4;
      const orig = base128(), transform = flags >> 6;
      // glyf (10) and loca (11) are transformed at version 0; every other table only at a non-zero version.
      const length = (tag === 10 || tag === 11 ? transform === 0 : transform !== 0) ? base128() : orig;
      if (tag === 5) found = [offset, length]; // index 5 is "name" in the known-tag table
      offset += length;
    }
    if (!found) return null;
    const data = brotliDecompressSync(b.subarray(at, at + b.readUInt32BE(20)), { maxOutputLength: 32 << 20 });
    return data.subarray(found[0], found[0] + found[1]);
  } catch { return null; }
}

/** Objects redefined or added by each incremental save. Objects inside compressed object streams are not seen. */
export function diffPdfRevisions(b: Buffer, boundaries: number[]) {
  const seen = new Set<string>();
  let from = 0;
  return boundaries.slice(0, 50).map((end, i) => {
    const ids = [...b.toString("latin1", from, end).matchAll(/(?:^|[\r\n])(\d{1,9}) \d{1,5} obj\b/g)].map((m) => m[1]);
    from = end;
    const changed = [...new Set(ids.filter((id) => seen.has(id)))], added = [...new Set(ids.filter((id) => !seen.has(id)))];
    ids.forEach((id) => seen.add(id));
    return { revision: i + 1, added: added.length, changed: changed.slice(0, 200) };
  });
}

/** IPTC-IIM record 2 datasets. Bylines and other person fields are not read. */
export function parseIptc(b: Buffer): Found | null {
  if (!b.includes("Photoshop 3.0")) return null;
  const NAMES: Record<number, string> = { 5: "title", 25: "keywords", 55: "dateCreated", 103: "transmissionReference", 105: "headline", 110: "credit", 115: "source", 116: "copyright", 120: "caption" };
  const out: Record<string, string[]> = {};
  const start = b.indexOf(Buffer.from("8BIM\x04\x04", "latin1"));
  if (start < 0) return null;
  for (let i = b.indexOf(0x1c, start); i >= 0 && i + 5 <= b.length && b[i] === 0x1c;) {
    const record = b[i + 1], set = b[i + 2], len = b.readUInt16BE(i + 3);
    if (record === 2 && NAMES[set]) (out[NAMES[set]] ??= []).push(b.toString("utf8", i + 5, i + 5 + len));
    i += 5 + len;
  }
  return Object.keys(out).length ? out : null;
}

const ROLE: Record<string, string> = { a: "link", button: "button", nav: "navigation", main: "main", header: "banner", footer: "contentinfo", aside: "complementary", h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading", ul: "list", ol: "list", li: "listitem", table: "table", img: "img", input: "textbox", select: "combobox", textarea: "textbox", form: "form" };

/** Roles, accessible names and nesting from static HTML. Scripts and CSS are not evaluated. */
export function accessibilityTree(html: string): Found {
  const $ = cheerio.load(html);
  const nodes: Array<{ role: string; name: string; level: number }> = [];
  const walk = (el: any, level: number) => {
    if (nodes.length >= 400 || el.type !== "tag" || $(el).attr("aria-hidden") === "true" || $(el).attr("hidden") !== undefined) return;
    const e = $(el);
    const role = e.attr("role") ?? (el.name === "input" && ["checkbox", "radio", "submit", "button"].includes(e.attr("type") ?? "") ? e.attr("type")!.replace("submit", "button") : ROLE[el.name]);
    if (role) {
      const labelled = e.attr("aria-labelledby")?.split(/\s+/).map((id) => $(`[id="${id.replace(/"/g, "")}"]`).text()).join(" ");
      const label = e.attr("id") ? $(`label[for="${e.attr("id")!.replace(/"/g, "")}"]`).text() : "";
      const name = labelled || e.attr("aria-label") || e.attr("alt") || label || (["link", "button", "heading"].includes(role) ? e.text() : "") || e.attr("title") || "";
      nodes.push({ role, name: name.replace(/\s+/g, " ").trim().slice(0, 120), level });
    }
    for (const child of el.children ?? []) walk(child, role ? level + 1 : level);
  };
  walk($("body")[0] ?? $.root()[0], 0);
  return { nodes, unnamed: nodes.filter((n) => ["link", "button", "img", "textbox"].includes(n.role) && !n.name).length };
}
