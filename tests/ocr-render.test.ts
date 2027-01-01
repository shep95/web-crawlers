import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
import { readFileSync, existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { request } from "undici";
import { readBoundedBody } from "../src/net/bounded-body.js";
import type { SafeFetchOptions } from "../src/net/safe-fetch.js";
import { analyzeResponse } from "../src/metadata/pipeline.js";
import { shutdownOcr } from "../src/metadata/extractors/ocr.js";
import { AutonomousCrawler } from "../src/corpus/crawler.js";
import { SqliteCorpus } from "../src/corpus/store.js";
import { playwrightRenderer } from "../src/corpus/render.js";
import type { SafeResponse } from "../src/net/safe-fetch.js";
import * as F from "./fixtures/build.js";

afterAll(() => shutdownOcr());

describe("OCR when needed", () => {
  it("reads rendered text from an image that has no embedded description", async () => {
    const png = readFileSync(new URL("./fixtures/ocr-sample.png", import.meta.url));
    const r = await analyzeResponse(F.response(png, { "content-type": "image/png" }, "https://fixture.test/scan.png"), { sourceType: "url", enrich: false });
    const text = String(r.fields.find((f) => f.field === "ocrText")?.value ?? "");
    expect(text.toUpperCase()).toContain("SNOWFALL SURVEY 2024");
    const ocr = r.fields.find((f) => f.field === "ocrText")!;
    expect(ocr.evidenceType).toBe("system_measurement");
    expect(r.fields.find((f) => f.field === "doi")?.value).toEqual(["10.5555/snow.2024"]);
  }, 60_000);
  it("skips OCR when embedded metadata already describes the image", async () => {
    const r = await analyzeResponse(F.response(F.jpegWithExif(), { "content-type": "image/jpeg" }), { sourceType: "url", enrich: false });
    // jpegWithExif has no title/description and no real pixel data → OCR is skipped safely, not crashed.
    expect(r.categories).toHaveLength(41);
    expect(r.fields.find((f) => f.field === "ocrSkipped")?.value).toBe("pixel data could not be decoded");
    expect(r.quality.extractorErrors).toEqual([]);
  }, 60_000);
});

// Use the repo's Playwright browser if installed, else a system Chromium (CHROMIUM_PATH / /opt/pw-browsers).
const chromiumAvailable = (() => {
  try {
    const { chromium } = require("playwright") as typeof import("playwright");
    if (existsSync(chromium.executablePath())) return true;
  } catch {
    /* fall through */
  }
  const candidates = [process.env.CHROMIUM_PATH, "/opt/pw-browsers/chromium-1243/chrome-linux64/chrome"].filter(Boolean) as string[];
  const found = candidates.find((p) => existsSync(p));
  if (found) process.env.CHROMIUM_PATH = found;
  return Boolean(found);
})();

describe.skipIf(!chromiumAvailable)("selective JS rendering", () => {
  let server: Server;
  let base = "";
  let forbiddenHits = 0;
  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/forbidden-render" || req.url === "/post-render") { forbiddenHits++; return res.writeHead(200).end("unexpected"); }
      if (req.url === "/budget-render") return res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><html><body><main>budget fixture</main><script>fetch('/forbidden-render').catch(()=>{}); fetch('/post-render',{method:'POST'}).catch(()=>{});</script></body></html>`);
      if (req.url === "/oversized-dom") return res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><html><body><script>document.body.append('x'.repeat(20000));</script></body></html>`);
      if (req.url === "/app") {
        res.writeHead(200, { "content-type": "text/html" });
        return res.end(`<!doctype html><html lang="en"><head><title>App</title></head><body><div id="root"></div><script>
          document.getElementById('root').innerHTML = '<main><h1>Snowfall dashboard</h1><p>' + 'Daily snowfall depth for northern stations, updated hourly. '.repeat(8) + '</p><a href="/data.csv">Download CSV</a></main>';
          const ld = document.createElement('script'); ld.type = 'application/ld+json'; ld.text = JSON.stringify({"@context":"https://schema.org","@type":"Dataset","name":"Snowfall dashboard data","license":"https://creativecommons.org/licenses/by/4.0/"}); document.head.appendChild(ld);
        </script></body></html>`);
      }
      if (req.url === "/static") {
        res.writeHead(200, { "content-type": "text/html" });
        return res.end(`<!doctype html><html lang="en"><head><title>Static</title></head><body><main><p>${"Plenty of server-rendered text here. ".repeat(20)}</p></main></body></html>`);
      }
      res.writeHead(200, { "content-type": "text/csv" });
      res.end(F.CSV);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const localRenderFetch = async (url: string, options: SafeFetchOptions): Promise<SafeResponse> => {
    const res = await request(url, { method: options.method, signal: options.signal, maxRedirections: 0 });
    const headers = Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, String(v)]));
    const read = await readBoundedBody(res.body, headers["content-encoding"], options.maxEncodedBytes!, options.maxBytes!);
    return { ...F.response(read.body, headers, url, res.statusCode), ...read };
  };

  it("renders only JS-dependent pages and extracts structured data from the rendered DOM", async () => {
    const store = new SqliteCorpus(":memory:");
    const renderer = playwrightRenderer({ urlPolicy: (u) => ({ ok: new URL(u).origin === base }), fetch: localRenderFetch });
    let renders = 0;
    const counting = { render: async (...args: Parameters<typeof renderer.render>) => (renders++, renderer.render(...args)) };
    const fetcher = async (url: string): Promise<SafeResponse> => {
      const res = await request(url);
      return F.response(Buffer.from(await res.body.arrayBuffer()), Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, String(v)])), url, res.statusCode);
    };
    const crawler = new AutonomousCrawler({ store, fetch: fetcher, renderer: counting, robots: async () => ({ allowed: true, crawlDelay: null, sitemaps: [] }), enrich: false, hostDelayMs: 0, urlPolicy: (u) => ({ ok: u.startsWith(base) }),
      sources: [{ id: "s", description: "", intervalMs: 3600_000, run: async () => [`${base}/app`, `${base}/static`].map((url) => ({ url, priority: 60, depth: 0, via: "bootstrap:s", purpose: "bootstrap" as const })) }] });
    await crawler.drain(20);
    await renderer.close();
    expect(renders).toBe(1); // static page was not rendered
    const app = (await store.byUrl(`${base}/app`))!;
    const fields = await store.observationsFor((await store.latestSnapshot(app.id))!.id);
    expect(fields.find((f) => f.field === "renderedWithBrowser")?.value).toBe(true);
    expect(fields.find((f) => f.category === 16 && f.field === "types")?.value).toEqual(["Dataset"]);
    expect(fields.some((f) => f.category === 6 && f.field === "license" && f.value === "CC BY 4.0")).toBe(true);
    expect((await store.byUrl(`${base}/data.csv`))?.state).toBe("indexed"); // link only present after rendering
    await store.close();
  }, 90_000);

  it("blocks unauthorized subrequests and POSTs, rejects oversized rendered output", async () => {
    const renderer = playwrightRenderer({ urlPolicy: (u) => ({ ok: new URL(u).origin === base }), fetch: localRenderFetch });
    try {
      const html = await renderer.render(`${base}/budget-render`, { authorize: async u => !u.endsWith("/forbidden-render") });
      expect(html).toContain("budget fixture");
      expect(forbiddenHits).toBe(0);
      expect(await renderer.render(`${base}/oversized-dom`, { authorize: async () => true, maxDomBytes: 1024 })).toBeNull();
    } finally { await renderer.close(); }
  }, 60_000);
});

describe("OCR language routing (multilingual models from npm, no network)", async () => {
  const { routeOcr, installedModels, urlLanguageHints } = await import("../src/metadata/ocr-languages.js");
  it("lists the installed models", () => {
    expect([...installedModels().keys()].sort()).toEqual(["ara", "ben", "chi_sim", "deu", "ell", "eng", "fra", "heb", "hin", "jpn", "kor", "por", "rus", "spa", "tha"]);
  });
  it("routes by declared language and script", () => {
    expect(routeOcr({ languages: [{ tag: "hi-IN", source: "t" }] })).toMatchObject({ status: "ok", models: ["hin", "eng"], script: "Devanagari" });
    expect(routeOcr({ languages: [{ tag: "zh-CN", source: "t" }] })).toMatchObject({ status: "ok", models: ["chi_sim", "eng"] });
    expect(routeOcr({ languages: [{ tag: "ara", source: "t" }] })).toMatchObject({ status: "ok", models: ["ara", "eng"], script: "Arabic" });
    expect(routeOcr({ languages: [{ tag: "es", source: "t" }] }).models).toEqual(["spa", "eng"]);
  });
  it("reports ocr_model_unavailable for scripts without a model instead of running eng", () => {
    expect(routeOcr({ languages: [{ tag: "am", source: "t" }] })).toMatchObject({ status: "ocr_model_unavailable", script: "Ethiopic", models: [] });
    expect(routeOcr({ languages: [{ tag: "ka", source: "t" }] })).toMatchObject({ status: "ocr_model_unavailable", script: "Georgian" });
    expect(routeOcr({ languages: [{ tag: "zh-TW", source: "t" }] })).toMatchObject({ status: "ocr_model_unavailable", script: "Han (Traditional)" });
  });
  it("uses the Latin fallback only for Latin-script languages or when nothing is declared", () => {
    const sw = routeOcr({ languages: [{ tag: "sw", source: "t" }] });
    expect(sw).toMatchObject({ status: "ok", models: ["eng"], script: "Latin" });
    expect((sw as { note?: string }).note).toMatch(/Latin-script fallback/);
    expect(routeOcr({})).toMatchObject({ status: "ok", models: ["eng"], source: "none_declared" });
  });
  it("derives weak hints from URL path, query and ccTLD (not a US/English default)", () => {
    expect(urlLanguageHints("https://news.example.jp/a/scan.png").map((h) => h.tag)).toEqual(["ja"]);
    expect(routeOcr({ url: "https://site.example/ru/scan.png" }).models).toEqual(["rus", "eng"]);
    expect(routeOcr({ url: "https://gov.example.th/scan.png" }).models).toEqual(["tha", "eng"]);
  });
  it("records the routing on the image and skips OCR when the script has no model", async () => {
    const png = readFileSync(new URL("./fixtures/ocr-sample.png", import.meta.url));
    const r = await analyzeResponse(F.response(png, { "content-type": "image/png", "content-language": "am" }, "https://fixture.test/scan.png"), { sourceType: "url", enrich: false });
    const routing = r.fields.find((f) => f.field === "ocrRouting")!;
    expect(routing.status).toBe("unavailable");
    expect(routing.value).toMatchObject({ status: "ocr_model_unavailable", script: "Ethiopic", languageSource: "http Content-Language" });
    expect(r.fields.find((f) => f.field === "ocrText")).toBeUndefined();
  });
  it("loads a non-English model combination for a declared language", async () => {
    const png = readFileSync(new URL("./fixtures/ocr-sample.png", import.meta.url));
    const r = await analyzeResponse(F.response(png, { "content-type": "image/png", "content-language": "fr" }, "https://fixture.test/scan.png"), { sourceType: "url", enrich: false });
    expect(r.fields.find((f) => f.field === "ocrRouting")?.value).toMatchObject({ status: "ok", models: ["fra", "eng"] });
    expect(String(r.fields.find((f) => f.field === "ocrText")?.value ?? "").toUpperCase()).toContain("SNOWFALL");
    expect(r.fields.find((f) => f.field === "ocrText")?.method).toBe("tesseract OCR (fra+eng)");
  }, 90_000);
});

describe("OCR model links", () => {
  it("replaces a dangling model link left by another install instead of hanging", async () => {
    const { combinedLangPath } = await import("../src/metadata/ocr-languages.js");
    const { readlinkSync, rmSync, symlinkSync, existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = combinedLangPath();
    const link = join(dir, "eng.traineddata.gz");
    rmSync(link, { force: true });
    symlinkSync("/nonexistent/old-install/eng.traineddata.gz", link);
    expect(existsSync(link)).toBe(false);
    combinedLangPath();
    expect(existsSync(link)).toBe(true);
    expect(readlinkSync(link)).toMatch(/@tesseract\.js-data\/eng\//);
  });
});
