import { HOST_STATS_BATCH_SIZE } from "./host-stats.js";
import { credentialBearingUrl } from "../text/url-privacy.js";
import { CRAWL_LEASE_MS } from "./lease-renewal.js";
import { startLeaseHeartbeat } from "./lease-heartbeat.js";
import { LostLeaseError, type SnapshotLeaseFence } from "./snapshot-lease.js";
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import pino from "pino";
import { analyzeResponse, coverage, robotsAllows } from "../metadata/pipeline.js";
import { C, CATEGORY_BY_ID, CATEGORY_EXTENSIONS, categoryApplies } from "../metadata/categories.js";
import type { MetadataField, ResourceKind, ResourceRecord } from "../metadata/types.js";
import { safeFetch, type SafeResponse, FetchBlockedError } from "../net/safe-fetch.js";
import { checkUrl } from "../net/ip-guard.js";
import { collectReferences, classifyReference, DEFAULT_LIMITS, type CrawlLimits, type Reference } from "./discovery.js";
import { admitWork, crawlMaxBytes, reserveFetchCapacity, withBodyBudget } from "./memory-guard.js";
import { allSourcesWithPolicy, partitionSources, type DisabledSource, type DiscoverySource } from "./bootstrap.js";
import { SOURCE_FAMILIES, type RotationCoverage } from "./rotation.js";
import { SYSTEM_RETENTION, type Corpus, type CrawlerProfile, type SnapshotPublication, type FrontierItem, type ResourceRow, type ResourceState } from "./types.js";
import { RESTING_STATES, RETRY_POLICY, classifyError, classifyHttp, lifecycleFromLegacy, retryAfterMs, type LifecycleState } from "./lifecycle.js";
import { facetsOf, honestCategories, validateRecord } from "./facets.js";
import { redactSecrets, redactValue } from "./redact.js";

/** Compact one-line summary of a rotation run (fits the 500-char event detail). */
export function formatCoverage(cov: RotationCoverage, added: number): string {
  const t = cov.totals;
  return `${cov.source}: queries=${t.queries} items=${t.items} new=${added} tlds=${t.distinctTlds} hosts=${t.distinctHosts}; ${cov.queries.map((q) => `${q.dimension}:${q.value} ${q.mime}→${q.items}${q.error ? "(err)" : ""}`).join("; ")}`;
}
import { learnedAdjustment, patternKey } from "./patterns.js";
import { shadowComparison, shadowValueAdjustment, type ShadowCandidate } from "./value-score.js";
import type { NestedEntry } from "../metadata/extractors/archive.js";

const log = pino({ name: "crawler" });

export interface Renderer {
  /** Render a JS-dependent page; returns rendered HTML or null when unavailable. */
  render(url: string, options?: { authorize?: (url: string) => Promise<boolean>; maxDomBytes?: number }): Promise<string | null>;
}

export interface CrawlerDeps {
  store: Corpus;
  /** Retrieval function (defaults to SSRF-safe fetch). Receives conditional headers for revisits. */
  fetch?: (url: string, headers: Record<string, string>) => Promise<SafeResponse>;
  robots?: (url: string) => Promise<{ allowed: boolean | null; crawlDelay: number | null; sitemaps: string[] }>;
  sources?: DiscoverySource[];
  limits?: Partial<CrawlLimits>;
  concurrency?: number;
  hostDelayMs?: number;
  enrich?: boolean;
  tickMs?: number;
  now?: () => number;
  urlPolicy?: (url: string) => { ok: boolean; reason?: string };
  /** Specialised role of this crawler instance. */
  profile?: CrawlerProfile;
  /** Optional selective JS renderer (Playwright) for pages that need it. */
  renderer?: Renderer | null;
  /** Name shown in events/status, e.g. "datasets-1". */
  name?: string;
}

/** Fields compared between snapshots to report meaningful version changes (category 11). */
const TRACKED = [
  [C.descriptive, "title"], [C.descriptive, "description"], [C.descriptive, "author"], [C.web_seo, "canonical"],
  [C.temporal, "published"], [C.temporal, "modified"], [C.rights, "license"], [C.version, "version"], [C.version, "etag"],
  [C.identifiers, "doi"], [C.schema, "columns"], [C.schema, "properties"], [C.structural, "rowCount"], [C.structural, "pageCount"],
  [C.document, "pageCount"], [C.structural, "headingOutline"], [C.semantic, "types"],
] as const;

const DAY = 86400_000;
const GAP_PURSUIT_PER_RESOURCE = 4;

/** Heuristic: HTML whose visible text is tiny and has no structured data likely needs rendering. */
export function looksJsDependent(record: ResourceRecord, text: string): boolean {
  if (record.kind !== "webpage" || (record.httpStatus ?? 200) >= 400) return false;
  const words = text.split(/\s+/).filter(Boolean).length;
  const hasLd = record.fields.some((f) => f.category === C.semantic && f.field === "types");
  return words < 40 && !hasLd;
}

export class AutonomousCrawler extends EventEmitter {
  private store: Corpus;
  private readonly maxBodyBytes: number;
  private deps: Required<Omit<CrawlerDeps, "limits" | "store" | "renderer">> & { limits: CrawlLimits; renderer: Renderer | null };
  private running = false;
  private stopping = false;
  private inFlight = new Set<Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private ticking: Promise<unknown> | null = null;
  private lastBootstrapCheck = 0;
  private sourceRounds = 0;
  /** Sources disabled by host policy (never fetched); reported once at start. */
  readonly disabledSources: DisabledSource[];
  /** Per-run coverage of rotating discovery sources (most recent last, bounded). */
  readonly rotationHistory: Array<RotationCoverage & { totals: RotationCoverage["totals"] & { newFrontierEntries: number } }> = [];
  readonly id: string;
  processed = 0;
  startedAt: number | null = null;

  constructor(deps: CrawlerDeps) {
    super();
    this.store = deps.store;
    this.maxBodyBytes = crawlMaxBytes();
    const profile = deps.profile ?? ((process.env.CRAWLER_PROFILE as CrawlerProfile) || "generalist");
    const policy = deps.sources ? partitionSources(deps.sources) : allSourcesWithPolicy();
    this.disabledSources = policy.disabled;
    this.deps = {
      fetch: deps.fetch ?? ((url, headers) => safeFetch(url, {
        headers, maxBytes: this.maxBodyBytes, timeoutMs: 30_000,
        authorizeRedirect: async (target) => {
          if (!this.deps.urlPolicy(target).ok) throw new FetchBlockedError("redirect_url_policy", target);
          const policy = await this.deps.robots(target);
          if (policy.allowed === false) throw new FetchBlockedError("robots_disallow_redirect", target);
          return true;
        },
      })),
      robots: deps.robots ?? robotsAllows,
      sources: policy.enabled,
      limits: { ...DEFAULT_LIMITS, ...deps.limits },
      concurrency: deps.concurrency ?? Number(process.env.CRAWL_CONCURRENCY ?? 4),
      hostDelayMs: deps.hostDelayMs ?? Number(process.env.HOST_DELAY_MS ?? 2000),
      enrich: deps.enrich ?? process.env.CRAWL_ENRICH !== "off",
      tickMs: deps.tickMs ?? 500,
      now: deps.now ?? Date.now,
      urlPolicy: url => credentialBearingUrl(url) ? { ok: false, reason: "credential_url" } : (deps.urlPolicy ?? checkUrl)(url),
      profile,
      renderer: deps.renderer ?? null,
      name: deps.name ?? `${profile}-${randomBytes(3).toString("hex")}`,
    };
    this.id = this.deps.name;
  }

  get profile(): CrawlerProfile {
    return this.deps.profile;
  }

  get isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    this.startedAt = this.deps.now();
    const loop = () => {
      if (!this.running) return;
      this.ticking = this.tick().catch((err) => log.error({ err }, "tick_failed")).finally(() => {
        if (this.running) this.timer = setTimeout(loop, this.deps.tickMs);
      });
    };
    // Reclaim abandoned leases before the first lease of this process.
    this.ticking = this.store
      .recoverOnStartup(this.deps.now())
      .then(() => this.store.event(null, "crawler_started", `${this.id} profile=${this.deps.profile} concurrency=${this.deps.concurrency}`))
      // Older rows get lifecycle + coverage facets in the background (idempotent; safe with many replicas).
      .then(() => void this.store.backfill().catch(() => undefined))
      .then(() => this.reportDisabledSources())
      .catch((err) => log.error({ err }, "startup_recovery_failed"))
      .finally(loop);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    await this.ticking;
    await Promise.allSettled([...this.inFlight]);
    await this.store.event(null, "crawler_stopped", this.id).catch(() => undefined);
  }

  /** One scheduling step: refresh due discovery sources, then lease and process due resources. */
  async tick(): Promise<number> {
    const now = this.deps.now();
    if (now - this.lastBootstrapCheck > 60_000 || (await this.store.frontierSize()) === 0) {
      this.lastBootstrapCheck = now;
      await this.store.recoverLeases(now);
      if (this.deps.profile !== "refresh") await this.runDueSources(now);
    }
    const free = this.deps.concurrency - this.inFlight.size;
    if (free <= 0 || this.stopping) return 0;
    // Heap above the high-water mark: finish what is in flight, lease nothing new until it drains.
    if (!admitWork()) return 0;
    // Reserve capacity synchronously before acquiring persistent leases or fetching.
    // No lease is held while waiting for a byte grant; unused grants are released.
    const reservations = reserveFetchCapacity(free, this.maxBodyBytes);
    if (reservations.length === 0) return 0;
    let used = 0;
    try {
      const batch = await this.store.lease(reservations.length, CRAWL_LEASE_MS, now, this.deps.profile);
      if (batch.length > reservations.length) throw new Error("store returned more leases than requested");
      for (const r of batch) {
        const release = reservations[used++];
        const p = this.process(r).finally(() => {
          release();
          this.inFlight.delete(p);
        });
        this.inFlight.add(p);
      }
      return batch.length;
    } finally {
      for (const release of reservations.slice(used)) release();
    }
  }

  /** Process until nothing is due (tests / one-shot runs). */
  async drain(maxResources = 1000): Promise<number> {
    let total = 0;
    let idleAt: number | null = null;
    let idlePolls = 0;
    for (let i = 0; i < maxResources * 4 && total < maxResources; i++) {
      const n = await this.tick();
      await Promise.allSettled([...this.inFlight]);
      total += n;
      if (n === 0 && this.inFlight.size === 0) {
        const t = this.deps.now();
        if (!(await this.store.dueCount(t))) break;
        // Due items exist but none is leasable (host back-off / politeness delay). With an injected clock that
        // does not move, waiting cannot change that: stop after a few polls instead of spinning to the cap.
        idlePolls = idleAt === t ? idlePolls + 1 : 0;
        idleAt = t;
        if (idlePolls >= 25) break;
        await new Promise((r) => setTimeout(r, Math.min(this.deps.hostDelayMs, 50)));
      } else idlePolls = 0;
    }
    return total;
  }

  /** Log + record an event for every discovery source disabled by host policy, explaining why. */
  async reportDisabledSources(): Promise<void> {
    for (const d of this.disabledSources) {
      log.info({ source: d.id, reason: d.reason }, "bootstrap_source_disabled");
      await this.store.event(null, "bootstrap_source_disabled", `${d.id}: ${d.reason}`);
    }
  }

  async runDueSources(now = this.deps.now(), force = false): Promise<number> {
    let added = 0;
    // Rotate which source family goes first so no family is always starved by the others' work.
    const lead = SOURCE_FAMILIES[this.sourceRounds++ % SOURCE_FAMILIES.length];
    const ordered = [...this.deps.sources].sort((a, b) => Number(b.family === lead) - Number(a.family === lead));
    for (const src of ordered) {
      // Atomic claim: with many replicas, exactly one runs each source per interval.
      if (!(await this.store.claimSource(src.id, force ? 0 : src.intervalMs, now))) continue;
      try {
        const items = await src.run();
        const n = await this.store.enqueue(items, now);
        added += n;
        await this.store.recordSourceRun(src.id, n, null, now);
        await this.store.event(null, "bootstrap_source", `${src.id}: ${items.length} references, ${n} new`);
        const cov = src.lastCoverage?.();
        if (cov) {
          this.rotationHistory.push({ ...cov, totals: { ...cov.totals, newFrontierEntries: n } });
          if (this.rotationHistory.length > 50) this.rotationHistory.shift();
          await this.store.event(null, "discovery_rotation", formatCoverage(cov, n));
        }
      } catch (err) {
        await this.store.recordSourceRun(src.id, 0, (err as Error).message.slice(0, 200), now);
        await this.store.event(null, "bootstrap_source_failed", `${src.id}: ${(err as Error).message.slice(0, 200)}`);
      }
    }
    return added;
  }

  // ---------------------------------------------------------------- per-resource processing

  private async process(row: ResourceRow): Promise<void> {
    const store = this.store;
    const now = this.deps.now();
    const t0 = Date.now();
    const revisit = row.snapshot_count > 0;
    const pattern = patternKey(row.url.split("#")[0]);
    const iso = () => new Date(this.deps.now()).toISOString();
    const leaseFence = { attempt: row.attempts, now: () => this.deps.now() };
    const hostFence = { ...leaseFence, resourceId: row.id };
    const lc = new Progress(store, row.id, row.lifecycle ?? "leased", leaseFence);
    const heartbeat = startLeaseHeartbeat({ deadline: row.lease_until, now: leaseFence.now, renew: () => store.renewLease(row.id, leaseFence, CRAWL_LEASE_MS) });
    const renew = heartbeat.checkpoint;
    const finish = async (state: ResourceState, dueAt: number, patch: Partial<Omit<ResourceRow, "id">>, to: LifecycleState, reason: string | null, detail: string | null = null, publication?: SnapshotPublication) => {
      await renew();
      await heartbeat.stop();
      heartbeat.assertHealthy();
      await store.finish(row.id, state, dueAt, patch, leaseFence, { from: lc.cur, to, reason, detail }, publication);
      lc.cur = to;
    };
    // Scheduling state while a retry is pending: revisits stay searchable with their last good snapshot.
    const resting: ResourceState = row.duplicate_of || row.indexed_at ? "indexed" : revisit ? "unavailable" : "queued";
    try {
      if (credentialBearingUrl(row.url)) {
        await finish("skipped", now + 30 * DAY, { last_error: "credential-bearing URL withheld", failures: 0 }, "restricted", "credential_url", "credential-bearing URL withheld without retrieval");
        return;
      }
      const rb = await this.deps.robots(row.url).catch((err) => {
        if (err instanceof FetchBlockedError) throw err;
        return { allowed: null, crawlDelay: null, sitemaps: [] as string[] };
      });
      await renew();
      if (rb.allowed === false) {
        await finish("skipped", now + 30 * DAY, { last_error: "robots.txt disallow", failures: 0 }, "restricted", "robots_disallow", "robots.txt disallows this URL for our user agent; not fetched");
        await store.event(row.id, "robots_disallowed");
        return;
      }
      const delay = Math.max(this.deps.hostDelayMs, (rb.crawlDelay ?? 0) * 1000);
      await store.touchHost(row.host, delay, now, hostFence);
      if (!revisit && rb.sitemaps.length && (await store.hostStats(row.host)).pages === 0) {
        await store.enqueue(rb.sitemaps.slice(0, 3).map((s) => ({ url: s, priority: 50, depth: row.depth + 1, via: "robots_sitemap", purpose: "discovery" as const, parentId: row.id, relation: "sitemap", scope: "site" })), now);
      }

      // ---------------- path 1: evidence & metadata processing
      const conditional: Record<string, string> = {};
      if (row.etag) conditional["if-none-match"] = row.etag;
      if (row.last_modified) conditional["if-modified-since"] = row.last_modified;
      await store.event(row.id, revisit ? "revisit" : "retrieve", `${this.id}: ${row.url}`);
      await renew();
      let res = await this.deps.fetch(row.url, conditional);
      await renew();
      if (credentialBearingUrl(res.finalUrl)) throw new FetchBlockedError("credential_url", redactSecrets(res.finalUrl).text);
      if (res.body.length > this.maxBodyBytes) throw new Error("retrieval exceeded reserved decoded-body cap");
      return await withBodyBudget(res.body.length, async () => {
      const transport = `HTTP ${res.status}, ${res.body.length} bytes${res.truncated ? " (truncated at byte cap)" : ""}${res.redirects.length ? `, ${res.redirects.length} redirect(s)` : ""}`;
      await lc.to("fetched", `http_${res.status}`, transport, { retrieved_at: iso(), http_status: res.status, final_url: res.finalUrl });
      await store.event(row.id, "retrieved", transport);
      const outcome = classifyHttp(res.status);

      if (outcome === "not_modified") {
        await store.hostResult(row.host, true, 304, now, hostFence);
        const unchanged = row.unchanged_count + 1;
        await finish("indexed", now + this.revisitInterval(row.change_count, unchanged), { unchanged_count: unchanged, failures: 0 }, row.duplicate_of ? "superseded" : "indexed", "not_modified", "conditional request: unchanged since last snapshot");
        await store.event(row.id, "not_modified", "conditional request: unchanged since last snapshot");
        return;
      }
      if (new URL(res.finalUrl).origin !== new URL(row.url.split("#")[0]).origin) {
        const rb2 = await this.deps.robots(res.finalUrl).catch(() => ({ allowed: null }));
        if (rb2.allowed === false) {
          await finish("skipped", now + 30 * DAY, { last_error: `robots.txt disallows redirect target ${res.finalUrl}`, failures: 0 }, "restricted", "robots_disallow_redirect", `redirect target ${res.finalUrl} is disallowed by its robots.txt`);
          return;
        }
      }

      // Transient server failures are retried with backoff; the error page is not evidence of the resource.
      const failures = (row.failures ?? 0) + 1;
      if (outcome === "retryable" && failures < RETRY_POLICY.maxAttempts) {
        const wait = RETRY_POLICY.backoffMs(failures, retryAfterMs(res.headers["retry-after"], now));
        await store.hostResult(row.host, false, res.status, now, hostFence);
        await store.recordPattern(pattern, row.host, { indexed: false, failed: true, fields: 0, categories: 0, ms: Date.now() - t0 });
        await finish(resting, now + wait, { failures, last_error: `HTTP ${res.status}` }, "failed_retryable", `http_${res.status}`, `attempt ${failures}/${RETRY_POLICY.maxAttempts}; retry in ${Math.round(wait / 60_000)} min`);
        await store.event(row.id, "retry_scheduled", `HTTP ${res.status}: attempt ${failures}/${RETRY_POLICY.maxAttempts}, next in ${Math.round(wait / 60_000)} min`);
        return;
      }
      const errorResponse = res.status >= 400;

      let shared = new Map<string, unknown>();
      let record = await analyzeResponse(res, { sourceType: "url", enrich: this.deps.enrich && !revisit, onShared: (s) => (shared = s) });
      await renew();
      // Selective rendering: only when the delivered HTML is an empty app shell.
      if (this.deps.renderer && looksJsDependent(record, String(shared.get("plainText") ?? ""))) {
        const html = await this.deps.renderer.render(res.finalUrl, {
          maxDomBytes: this.maxBodyBytes,
          authorize: async target => this.deps.urlPolicy(target).ok && (await this.deps.robots(target)).allowed !== false,
        }).catch(() => null);
        await renew();
        if (html && Buffer.byteLength(html, "utf8") <= this.maxBodyBytes) {
          res = { ...res, body: Buffer.from(html, "utf8"), headers: { ...res.headers, "content-type": "text/html; charset=utf-8" } };
          delete res.headers["content-encoding"];
          record = await analyzeResponse(res, { sourceType: "url", enrich: false, onShared: (s) => (shared = s) });
          record.fields.push(crawlerField(record, C.technical, "renderedWithBrowser", true, "selective headless rendering", "delivered HTML had almost no text and no structured data; rendered once"));
          await store.event(row.id, "rendered", "JS-dependent page rendered with headless Chromium");
        }
      }
      await renew();
      // An error page went through transport-level extractors only: the resource's content was not inspected.
      if (errorResponse) await store.setStage(row.id, { kind: record.kind, mime: record.mimeType }, leaseFence);
      const extractors = record.processing.extractors.map((e) => e.id.split("@")[0]).join(",");
      await store.event(row.id, "inspected", `${errorResponse ? "error response; transport-level only — " : ""}format ${record.kind} (${record.mimeType ?? "unknown"}), extractors: ${extractors}`);
      await store.recordExtractorRuns(record.processing.extractors);
      await store.hostResult(row.host, !errorResponse || res.status === 404 || res.status === 410, res.status, now, hostFence);
      const prev = await store.latestSnapshot(row.id);

      if (errorResponse) {
        const final: LifecycleState = outcome === "retryable" ? "permanently_failed" : outcome === "restricted" ? "restricted" : "unavailable";
        const reason = outcome === "retryable" ? `http_${res.status}_retries_exhausted` : `http_${res.status}`;
        const wasAvailable = revisit && row.http_status !== null && row.http_status < 400;
        const change = res.status === 404 || res.status === 410 ? "removed" : outcome === "restricted" ? "access_restricted" : "status_changed";
        if (wasAvailable) await lc.to("change_detected", change, `HTTP ${row.http_status} → ${res.status} since the snapshot of ${prev?.fetched_at ?? "an earlier visit"}`);
        await addCrawlerObservations(record, row, { revisit, changedFields: wasAvailable ? [`4.httpStatus`] : null, prevFetchedAt: prev?.fetched_at ?? null, dupOf: null, store, crawlerId: this.id, pattern });
        redactRecord(record);
        record.categories = honestCategories(coverage(record.fields, record.kind, record.processing.extractors, record.httpStatus, record.format?.id), record.fields, record.httpStatus);
        await renew();
        await finish("unavailable", now + 7 * DAY, {
          indexed_at: null, title: record.title, description: record.description, content_hash: record.contentHash, etag: res.headers.etag ?? null, last_modified: res.headers["last-modified"] ?? null,
          change_count: row.change_count + (wasAvailable ? 1 : 0), unchanged_count: 0, duplicate_of: null, last_error: `HTTP ${res.status}`, failures: 0, field_count: record.fields.length, validation_issues: null,
        }, final, reason, `${transport}; not indexed`, { record, text: "", changedFields: wasAvailable ? ["4.httpStatus"] : null, index: false, facets: facetsOf(record), at: iso() });
        if (wasAvailable) await store.event(row.id, change, `HTTP ${row.http_status} → ${res.status}; removed from the search index`);
        await store.recordPattern(pattern, row.host, { indexed: false, failed: true, fields: record.fields.length, categories: 0, ms: Date.now() - t0 });
        await store.event(row.id, "not_indexed", `${final} (${reason})`);
        this.processed++;
        this.emit("processed", { id: row.id, url: row.url, state: "unavailable", lifecycle: lc.cur });
        return;
      }

      await lc.to("inspected", record.kind, `format ${record.kind} (${record.mimeType ?? "unknown"}); extractors: ${extractors}`, { inspected_at: iso(), kind: record.kind, mime: record.mimeType });
      const contentChanged = Boolean(prev && prev.content_hash !== record.contentHash);
      const restored = revisit && row.http_status !== null && row.http_status >= 400;
      let changedFields: string[] | null = null;
      if (prev && contentChanged) changedFields = diffFields(await store.observationsFor(prev.id), record.fields);
      if (contentChanged || restored) await lc.to("change_detected", restored ? "restored" : "content_changed", restored ? `HTTP ${row.http_status} → ${res.status}` : `content hash changed; fields: ${changedFields?.join(", ") || "(content bytes only)"}`);
      const dupOf = record.contentHash ? await store.linkDuplicates(row.id, record.contentHash) : null;

      await addCrawlerObservations(record, row, { revisit, changedFields, prevFetchedAt: prev?.fetched_at ?? null, dupOf, store, crawlerId: this.id, pattern });
      const text = String(shared.get("contentText") ?? shared.get("plainText") ?? (["text", "csv", "json", "xml", "feed"].includes(record.kind) ? res.body.toString("utf8") : ""));
      const ocr = shared.get("ocrText");
      const cleanText = redactRecord(record, ocr ? `${text}\n${ocr}` : text);
      record.categories = honestCategories(coverage(record.fields, record.kind, record.processing.extractors, record.httpStatus, record.format?.id), record.fields, record.httpStatus);
      await lc.to("extracted", null, `${record.fields.length} observations; ${record.quality.extractorErrors.length} extractor error(s)`, { extracted_at: iso(), field_count: record.fields.length, extractor_errors: record.quality.extractorErrors.length });

      const issues = validateRecord(record, res);
      record.fields.push(crawlerField(record, C.quality, "validationIssues", issues, "crawler record validation", "declared vs sniffed format, truncation, extractor failures, schema types, empty or content-free records"));
      await lc.to("validated", issues.length ? "issues" : "clean", issues.join(", ") || "no issues");

      const index = !dupOf;
      await renew();
      const changed = Boolean(prev && changedFields);
      await finish("indexed", now + this.revisitInterval(row.change_count + (changed ? 1 : 0), changed ? 0 : row.unchanged_count + (prev ? 1 : 0)), {
        indexed_at: index ? iso() : null,
        title: record.title,
        description: record.description,
        content_hash: record.contentHash,
        etag: res.headers.etag ?? null,
        last_modified: res.headers["last-modified"] ?? null,
        change_count: row.change_count + (changed ? 1 : 0),
        unchanged_count: changed ? 0 : row.unchanged_count + (prev && !changedFields ? 1 : 0),
        duplicate_of: dupOf,
        last_error: null,
        failures: 0,
        field_count: record.fields.length,
        validation_issues: issues.join(","),
      }, dupOf ? "superseded" : "indexed", dupOf ? `duplicate_of:${dupOf}` : changed ? "content_changed" : restored ? "restored" : revisit ? "revisit" : "first_index", `${record.fields.length} observations`, { record, text: cleanText, changedFields, index, facets: facetsOf(record), at: iso() });
      const observedCats = record.categories.filter((c) => c.state === "observed").length;
      await store.recordPattern(pattern, row.host, { indexed: index, failed: false, fields: record.fields.length, categories: observedCats, ms: Date.now() - t0 });
      if (dupOf) await store.event(row.id, "duplicate", `identical bytes to resource #${dupOf}; not indexed separately`);
      if (changed) await store.event(row.id, "changed", `fields changed: ${changedFields!.join(", ") || "(content bytes only)"}`);
      await store.event(row.id, index ? "indexed" : "not_indexed", `${record.fields.length} observations, ${observedCats}/41 categories observed`);

      const nested = shared.get("archiveEntries") as NestedEntry[] | undefined;
      if (nested?.length) await this.processArchiveEntries(row, res, nested);

      // ---------------- path 2: discovery processing
      if (!dupOf) await this.discover(row, record, shared, now);
      this.processed++;
      this.emit("processed", { id: row.id, url: row.url, state: index ? "indexed" : "duplicate", lifecycle: lc.cur });
      });
    } catch (err) {
      // A rejected renewal, snapshot or finalization belongs to an obsolete claim. Do not attempt to
      // settle it, release its host, or change the replacement worker's state.
      if (err instanceof LostLeaseError) {
        await store.event(row.id, "stale_claim_rejected", err.message).catch(() => undefined);
        return;
      }
      const msg = redactSecrets((err as Error).message).text.slice(0, 300);
      if (RESTING_STATES.has(lc.cur)) {
        // Already settled (e.g. discovery failed after indexing): the resource's own outcome stands.
        await store.event(row.id, "post_processing_error", msg).catch(() => undefined);
        return;
      }
      // An operation may have failed after the worker's deadline elapsed. Do not
      // run the error settlement path if the claim can no longer be renewed.
      try { await renew(); } catch (leaseError) {
        await store.event(row.id, "claim_settlement_abandoned", (leaseError as Error).message.slice(0, 300)).catch(() => undefined);
        return;
      }
      // Default retrieval checks robots at every redirect destination before the
      // request. Preserve the restricted lifecycle rather than recording a network failure.
      if (err instanceof FetchBlockedError && err.reason === "robots_disallow_redirect") {
        try {
          await finish("skipped", now + 30 * DAY, { last_error: "robots.txt disallows redirect destination", failures: 0 }, "restricted", "robots_disallow_redirect", "robots.txt disallows redirect destination");
          await store.event(row.id, "robots_disallowed", "redirect destination");
        } catch (settlementError) {
          await store.event(row.id, "claim_settlement_abandoned", (settlementError as Error).message.slice(0, 300)).catch(() => undefined);
        }
        return;
      }
      const cls = classifyError(err);
      const failures = (row.failures ?? 0) + 1;
      try { await store.hostResult(row.host, false, null, now, hostFence); } catch (hostError) {
        if (hostError instanceof LostLeaseError) {
          await store.event(row.id, "stale_claim_rejected", hostError.message).catch(() => undefined);
          return;
        }
      }
      await store.recordPattern(pattern, row.host, { indexed: false, failed: true, fields: 0, categories: 0, ms: Date.now() - t0 }).catch(() => undefined);
      const settle = async (to: LifecycleState, reason: string, state: ResourceState, due: number, event: string) => {
        try {
          await finish(state, due, { last_error: msg, failures: to === "skipped" ? 0 : failures }, to, reason, msg);
          await store.event(row.id, event, `${reason}: ${msg}`).catch(() => undefined);
        } catch (settlementError) {
          await store.event(row.id, "claim_settlement_abandoned", (settlementError as Error).message.slice(0, 300)).catch(() => undefined);
        }
      };
      if (cls.kind === "policy") await settle("skipped", cls.reason, "skipped", now + 30 * DAY, "skipped");
      else if (cls.kind === "retryable" && failures < RETRY_POLICY.maxAttempts) await settle("failed_retryable", cls.reason, resting, now + RETRY_POLICY.backoffMs(failures), "retrieve_failed_retrying");
      else await settle("permanently_failed", cls.kind === "retryable" ? `${cls.reason}_retries_exhausted` : cls.reason, "failed", now + 30 * DAY, "failed");
    } finally {
      await heartbeat.stop();
    }
  }

  private async processArchiveEntries(parent: ResourceRow, res: SafeResponse, entries: NestedEntry[]): Promise<void> {
    for (const e of entries) {
      const url = `${res.finalUrl}#entry=${encodeURIComponent(e.name)}`;
      try {
        await this.store.enqueue([{ url, priority: 0, depth: parent.depth + 1, via: "archive_entry", purpose: "contained", parentId: parent.id, relation: "has_part", scope: "resource" }]);
        const child = (await this.store.byUrl(url))!;
        const lc = new Progress(this.store, child.id, child.lifecycle ?? lifecycleFromLegacy(child));
        const why = `archive_entry_of:#${parent.id}`;
        // The bytes arrived with the parent's response, under the parent's lease.
        await lc.to(["leased", "fetched"], why, `${e.size} bytes from ${e.name}`);
        const virtual: SafeResponse = { ...res, requestedUrl: url, finalUrl: url, headers: {}, body: e.body, truncated: false, redirects: [], encodedBytes: e.body.length };
        let shared = new Map<string, unknown>();
        const rec = await analyzeResponse(virtual, { sourceType: "url", enrich: false, filename: e.name, onShared: (s) => (shared = s) });
        await lc.to("inspected", rec.kind, `format ${rec.kind}`);
        const text = redactRecord(rec, String(shared.get("contentText") ?? shared.get("plainText") ?? (["csv", "json", "text", "xml"].includes(rec.kind) ? e.body.toString("utf8") : "")));
        rec.categories = honestCategories(rec.categories, rec.fields, rec.httpStatus);
        await lc.to("extracted", null, `${rec.fields.length} observations`);
        const issues = validateRecord(rec, virtual);
        rec.fields.push(crawlerField(rec, C.quality, "validationIssues", issues, "crawler record validation"));
        await lc.to("validated", issues.length ? "issues" : "clean", issues.join(", ") || "no issues");
        const iso = new Date(this.deps.now()).toISOString();
        await this.store.saveSnapshot(child.id, rec, { text, index: true });
        // setStage (not finish): finishing would release the host lease the parent still holds.
        await this.store.setStage(child.id, { state: "indexed", due_at: Number.MAX_SAFE_INTEGER, lease_until: null, retrieved_at: iso, inspected_at: iso, extracted_at: iso, indexed_at: iso, kind: rec.kind, mime: rec.mimeType, title: rec.title ?? e.name, content_hash: rec.contentHash, field_count: rec.fields.length, validation_issues: issues.join(",") });
        await this.store.setFacets(child.id, facetsOf(rec), iso);
        await lc.to("indexed", why);
        await this.store.event(child.id, "indexed", `archive entry of #${parent.id} (${e.size} bytes)`);
      } catch (err) {
        await this.store.event(parent.id, "archive_entry_failed", `${e.name}: ${(err as Error).message.slice(0, 200)}`).catch(() => undefined);
      }
    }
  }

  private async discover(row: ResourceRow, record: ResourceRecord, shared: Map<string, unknown>, now: number): Promise<void> {
    const refs: Reference[] = collectReferences(record, shared);
    const items: FrontierItem[] = [];
    const rejected = new Map<string, number>();
    const hostsSeen = [...new Set(refs.map((r) => { try { return new URL(r.url).hostname; } catch { return ""; } }).filter(Boolean))].slice(0, HOST_STATS_BATCH_SIZE);
    const statsByHost = await this.store.hostStatsBatch(hostsSeen);
    const load = new Map([...statsByHost].map(([host, stats]) => [host, stats.enqueued]));
    // No quota bypass on candidates outside the bounded lookup window.
    const hostLoad = (h: string) => load.get(h) ?? this.deps.limits.hostBudget;
    for (const ref of refs) {
      const c = classifyReference(ref, { id: row.id, url: row.url, depth: row.depth, kind: record.kind, purpose: row.purpose }, this.deps.limits, hostLoad, this.deps.urlPolicy);
      if (!c) continue;
      if ("rejected" in c) {
        const reason = c.rejected === "host_budget_exhausted" && !load.has(new URL(c.url).hostname) ? "host_lookup_window" : c.rejected;
        rejected.set(reason, (rejected.get(reason) ?? 0) + 1);
        continue;
      }
      items.push(c);
      const h = new URL(c.url).hostname;
      load.set(h, hostLoad(h) + 1);
      if (items.length >= 300) break;
    }

    // Learned yield model: adjust priorities by what has been learned about each URL pattern.
    const stats = await this.store.patternStats(items.map((i) => patternKey(i.url)));
    for (const it of items) it.priority = Math.round((it.priority + learnedAdjustment(stats.get(patternKey(it.url))).delta) * 10) / 10;

    // Gap pursuit: applicable categories still missing → boost references likely to supply them (bounded).
    const gaps = record.categories.filter((c) => c.state === "not_found_after_inspection" && categoryApplies(c.id, record.kind as ResourceKind)).map((c) => c.id);
    const pursued: string[] = [];
    for (const cat of gaps) {
      if (pursued.length >= GAP_PURSUIT_PER_RESOURCE) break;
      const rule = CATEGORY_EXTENSIONS[cat]?.supportingDiscovery;
      if (!rule) continue;
      const it = items.find((i) => !i.purpose.startsWith("supporting:gap") && rule.test(`${i.url} ${i.anchor ?? ""}`));
      if (!it) continue;
      it.priority += 15;
      if (it.purpose === "discovery") it.purpose = `supporting:gap_${CATEGORY_BY_ID.get(cat)!.key}`;
      pursued.push(`${CATEGORY_BY_ID.get(cat)!.key}→${it.url}`);
    }

    const added = await this.store.enqueue(items, now);
    // Opt-in shadow comparison after existing gap boosts; never alter actual
    // discovery selection, queue priority, source rights or rate limits.
    if (process.env.CRAWL_SHADOW_VALUE_SCORING === "1" && items.length) {
      try {
        const candidates = new Map<string, ShadowCandidate>();
        for (const it of items) {
          const stat = stats.get(patternKey(it.url));
          const next = shadowValueAdjustment(stat, now);
          const candidate = { baseline: it.priority, alternative: it.priority - learnedAdjustment(stat).delta + next.delta, signals: next.signals };
          const previous = candidates.get(it.url);
          if (!previous || previous.baseline < candidate.baseline) candidates.set(it.url, candidate);
        }
        await this.store.event(row.id, "value_score_shadow", JSON.stringify(shadowComparison([...candidates.values()])));
      } catch {
        // Telemetry must not cause a successful crawl to be retried.
      }
    }
    const purposes = items.reduce<Record<string, number>>((a, i) => ((a[i.purpose] = (a[i.purpose] ?? 0) + 1), a), {});
    await this.store.event(row.id, "discovered", `${refs.length} references → ${added} new frontier entries ${JSON.stringify(purposes)}${rejected.size ? `; rejected ${JSON.stringify(Object.fromEntries(rejected))}` : ""}`);
    if (pursued.length) await this.store.event(row.id, "gap_pursuit", `missing categories pursued via: ${pursued.join("; ")}`);
  }

  /** Adaptive revisit: frequently changing resources are revisited sooner (1 day … 60 days). */
  private revisitInterval(changes: number, unchangedStreak: number): number {
    const base = changes > 2 ? 1 : 7;
    return Math.min(60, base * 2 ** Math.min(unchangedStreak, 4)) * DAY;
  }
}

function diffFields(before: MetadataField[], after: MetadataField[]): string[] {
  const pick = (fs: MetadataField[], cat: number, field: string) => JSON.stringify(fs.filter((f) => f.category === cat && f.field === field).map((f) => f.value).sort());
  return TRACKED.filter(([cat, field]) => pick(before, cat, field) !== pick(after, cat, field)).map(([cat, field]) => `${cat}.${field}`);
}

function crawlerField(record: ResourceRecord, category: number, field: string, value: unknown, method: string, evidence?: string, evidenceType: MetadataField["evidenceType"] = "system_measurement"): MetadataField {
  return { category, field, value, status: "observed", method, extractor: "crawler@2.0.0", evidence, evidenceType, scope: "resource", sensitivity: "public", observedAt: record.fetchedAt };
}

/** The crawler's own measurements and policies, recorded separately from source claims. */
async function addCrawlerObservations(
  record: ResourceRecord,
  row: ResourceRow,
  o: { revisit: boolean; changedFields: string[] | null; prevFetchedAt: string | null; dupOf: number | null; store: Corpus; crawlerId: string; pattern: string },
) {
  const add = (category: number, field: string, value: unknown, method: string, evidence?: string) => record.fields.push(crawlerField(record, category, field, value, method, evidence));
  const events = await o.store.eventsFor(row.id, 20);
  add(C.audit, "crawlerEvents", events.slice(0, 10).map((e) => ({ ts: e.ts, type: e.type })), "crawler event log", "this system's own retrieval/processing history — not the source's logs");
  const steps = await o.store.transitionsFor(row.id, 12);
  add(C.audit, "lifecycleHistory", steps.reverse().map((t) => ({ ts: t.ts, from: t.from, to: t.to, reason: t.reason })), "crawler item state machine", "this system's own lifecycle transitions for this resource (so far in this round) — not the source's history");
  add(C.operational, "crawlerState", { crawler: o.crawlerId, discoveredVia: row.via, purpose: row.purpose, depth: row.depth, attempts: row.attempts, discoveredAt: row.discovered_at, previousRetrieval: o.prevFetchedAt, pattern: o.pattern }, "crawler frontier state");
  add(C.retention, "systemRetentionPolicy", SYSTEM_RETENTION, "omnispider retention configuration", "the collecting system's own rules, distinct from any source-declared retention");
  add(C.provenance, "discoveredVia", row.via, "crawler frontier");
  add(C.file_system, "localDownloadTime", record.fetchedAt, "crawler retrieval clock", "property created by this system's download — not a source file property");
  if (o.revisit) add(C.version, "changedSinceLastSnapshot", o.changedFields ? { changed: true, fields: o.changedFields, previousSnapshotAt: o.prevFetchedAt } : { changed: false, previousSnapshotAt: o.prevFetchedAt }, "snapshot comparison (content hash + tracked fields)");
  if (o.dupOf) {
    add(C.integrity, "duplicateOfResource", o.dupOf, "sha256 equality with another resource", "identical bytes; copies are not independent evidence");
    const other = await o.store.get(o.dupOf);
    if (other) record.relationships.push({ type: "same_as", target: other.url, evidence: "identical SHA-256 content hash", method: "crawler duplicate detection", status: "observed" });
  }
}

/** Tracks one resource's lifecycle through guarded, recorded transitions. */
class Progress {
  constructor(
    private store: Corpus,
    private id: number,
    public cur: LifecycleState,
    private fence?: SnapshotLeaseFence,
  ) {}

  async to(path: LifecycleState | LifecycleState[], reason: string | null = null, detail: string | null = null, patch?: Partial<Omit<ResourceRow, "id">>): Promise<void> {
    this.cur = await this.store.transition(this.id, this.cur, path, reason, detail, patch, this.fence);
  }
}

/**
 * Removes credential-like strings from field values, evidence, title/description and the search text, and
 * records how many were found (category 39, counts only). Returns the cleaned text.
 */
function redactRecord(record: ResourceRecord, text = ""): string {
  const counts: Record<string, number> = {};
  const merge = (c: Record<string, number>) => Object.entries(c).forEach(([k, n]) => (counts[k] = (counts[k] ?? 0) + n));
  for (const f of record.fields) {
    const v = redactValue(f.value);
    if (v.total) {
      f.value = v.value;
      f.masked = true;
      merge(v.counts);
    }
    if (f.original) {
      const original = redactSecrets(f.original);
      if (original.total) { f.original = original.text; f.masked = true; merge(original.counts); }
    }
    if (f.evidence) {
      const e = redactSecrets(f.evidence);
      if (e.total) {
        f.evidence = e.text;
        f.masked = true;
        merge(e.counts);
      }
    }
  }
  for (const key of ["title", "description", "requestedUrl", "finalUrl", "canonicalUrl"] as const) {
    const value = record[key];
    if (value) { const clean = redactSecrets(value); record[key] = clean.text; merge(clean.counts); }
  }
  record.relationships = record.relationships.flatMap(rel => {
    if (credentialBearingUrl(rel.target)) { merge({ credential_url: 1 }); return []; }
    const clean = redactValue(rel);
    merge(clean.counts);
    return [clean.value];
  });
  for (const key of ["quality", "processing", "robots"] as const) {
    const clean = redactValue(record[key]);
    // Keep the typed property assignments explicit (the properties have different shapes).
    Object.assign(record, { [key]: clean.value });
    merge(clean.counts);
  }
  const t = redactSecrets(text);
  merge(t.counts);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  record.fields.push({
    ...crawlerField(record, C.privacy, "credentialLikeStrings", { total, byType: counts }, "credential pattern detection (values withheld)", "credential-like strings and bounded-structure redaction markers are withheld before storage; counts only"),
    masked: true,
  });
  return t.text;
}
