import pino from "pino";
import type { Renderer } from "./crawler.js";
import { checkUrl } from "../net/ip-guard.js";
import { DEFAULT_USER_AGENT, safeFetch, type SafeFetchOptions, type SafeResponse } from "../net/safe-fetch.js";
import { RenderBudget, type RenderLimits } from "./render-budget.js";
import { robotsAllows } from "../metadata/pipeline.js";

const log = pino({ name: "renderer" });

/** Read-only selective rendering, with network requests mediated by bounded safeFetch. */
export function playwrightRenderer(opts: {
  timeoutMs?: number;
  maxConcurrent?: number;
  urlPolicy?: (url: string) => { ok: boolean };
  limits?: Partial<RenderLimits>;
  /** Injectable transport for deterministic local fixtures. Defaults to guarded safeFetch. */
  fetch?: (url: string, options: SafeFetchOptions) => Promise<SafeResponse>;
} = {}): Renderer & { close(): Promise<void> } {
  let browser: import("playwright").Browser | null = null;
  let launching: Promise<import("playwright").Browser> | null = null;
  let active = 0;
  const max = opts.maxConcurrent ?? Number(process.env.RENDER_CONCURRENCY ?? 1);
  const timeout = opts.timeoutMs ?? 20_000;
  if (!Number.isSafeInteger(max) || max <= 0 || !Number.isSafeInteger(timeout) || timeout <= 0) throw new RangeError("invalid renderer limits");
  const fetcher = opts.fetch ?? safeFetch;
  const ensure = async () => {
    if (browser) return browser;
    if (!launching) {
      launching = import("playwright").then(({ chromium }) => chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ["--no-sandbox", "--disable-dev-shm-usage"] }));
    }
    try { browser = await launching; return browser; } finally { launching = null; }
  };
  return {
    async render(url, options): Promise<string | null> {
      if (active >= max) return null;
      active++;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("render deadline exceeded")), timeout);
      timer.unref();
      try {
        const budget = new RenderBudget(opts.limits);
        const maxDomBytes = Math.min(budget.limits.maxDomBytes, options?.maxDomBytes ?? budget.limits.maxDomBytes);
        if (!Number.isSafeInteger(maxDomBytes) || maxDomBytes <= 0) return null;
        const b = await ensure();
        if (controller.signal.aborted) return null;
        const ctx = await b.newContext({ userAgent: DEFAULT_USER_AGENT, javaScriptEnabled: true, serviceWorkers: "block" });
        const abortContext = () => { void ctx.close().catch(() => undefined); };
        controller.signal.addEventListener("abort", abortContext, { once: true });
        try {
          if (controller.signal.aborted) return null;
          // Never allow direct WebSocket connections or non-read-only requests.
          await ctx.routeWebSocket("**/*", ws => ws.close());
          await ctx.route("**/*", async route => {
            const req = route.request(), target = req.url();
            const reject = () => route.abort().catch(() => undefined);
            const method = req.method();
            if (controller.signal.aborted || !["GET", "HEAD"].includes(method) || ["image", "media", "font"].includes(req.resourceType()) ||
                !/^https?:\/\//i.test(target) || !(opts.urlPolicy ?? checkUrl)(target).ok) return reject();
            const grant = budget.acquire();
            if (!grant) return reject();
            try {
              const allowed = options?.authorize ? await options.authorize(target) : (await robotsAllows(target)).allowed !== false;
              if (!allowed) { grant.done(0); return reject(); }
              if (controller.signal.aborted) { grant.done(0); return reject(); }
              // Reject redirect responses here rather than letting the browser contact
              // a hop that its route callback may not intercept.
              const result = await fetcher(target, { method: method as "GET" | "HEAD", signal: controller.signal, timeoutMs: timeout,
                maxBytes: grant.maxBytes, maxEncodedBytes: grant.maxBytes, followRedirects: false });
              const bytes = Math.max(result.body.length, result.encodedAcceptedBytes ?? result.encodedBytes);
              if (!grant.done(bytes) || result.truncated || (result.status >= 300 && result.status < 400) || controller.signal.aborted) return reject();
              const headers = Object.fromEntries(Object.entries(result.headers).filter(([key]) => !["content-length", "content-encoding", "transfer-encoding", "connection", "set-cookie"].includes(key.toLowerCase())));
              await route.fulfill({ status: result.status, headers, body: result.body });
            } catch {
              grant.done(); // unknown bytes conservatively consume the reservation
              await reject();
            }
          });
          const page = await ctx.newPage();
          await page.goto(url, { waitUntil: "networkidle", timeout });
          // Cap IPC output before transferring DOM text to the crawler. A hostile
          // script may still allocate memory inside Chromium; this is not a process RSS cap.
          const html = await page.evaluate((cap) => {
            const doc = (globalThis as unknown as { document: { documentElement?: { outerHTML: string } } }).document;
            const text = doc.documentElement?.outerHTML ?? "";
            if (text.length > cap || new TextEncoder().encode(text).byteLength > cap) return null;
            return "<!DOCTYPE html>" + text;
          }, Math.max(0, maxDomBytes - 15));
          return html && Buffer.byteLength(html, "utf8") <= maxDomBytes ? html : null;
        } finally {
          controller.signal.removeEventListener("abort", abortContext);
          await ctx.close().catch(() => undefined);
        }
      } catch (err) {
        log.warn({ url, err: (err as Error).message }, "render_failed");
        return null;
      } finally {
        clearTimeout(timer);
        controller.abort();
        active--;
      }
    },
    async close() {
      const b = browser ?? await launching?.catch(() => null);
      await b?.close().catch(() => undefined);
      browser = null;
    },
  };
}
