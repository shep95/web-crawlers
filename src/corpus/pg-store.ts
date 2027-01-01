import { runMigrationTransaction } from "./migration-transaction.js";
import { hostBatches, mergeHostStats, type HostStats } from "./host-stats.js";
import { credentialBearingUrl } from "../text/url-privacy.js";
import { redactSecrets as redactDiagnostic, redactValue } from "./redact.js";
import { renewalDeadline } from "./lease-renewal.js";
import { assertSnapshotLease, LostLeaseError, type SnapshotLeaseFence, type HostLeaseFence } from "./snapshot-lease.js";
import pg from "pg";
import { withLeaseTransaction } from "./lease-transaction.js";
import { pgTsQuery } from "./query-terms.js";
export { pgTsQuery } from "./query-terms.js";
import { isExcludedUrl } from "./host-policy.js";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import type { MetadataField, ResourceRecord } from "../metadata/types.js";
import { LIFECYCLE_COLUMNS, coverageRows, metaText, recordBlob, rowToField, toPattern, valueText } from "./store.js";
import { SYSTEM_RETENTION, TEXT_EXCERPT, profileBoostSql, type CrawlerProfile, type PatternStat, type Corpus, type FinishLifecycle, type SnapshotPublication, type FrontierItem, type LinkedResource, type ResourceRow, type ResourceState, type SearchCandidate, type SnapshotRow, type StoredRecord, type StoredText, type TransitionRow } from "./types.js";
import { IllegalTransitionError, LEGACY_LIFECYCLE_SQL, LEGACY_REASON_SQL, LIFECYCLE_EXPR, assertTransition, canTransition, type LifecycleState } from "./lifecycle.js";
import { facetsFromSnapshots, type ResourceFacets } from "./facets.js";
import { PG_DIALECT, collectCoverage, type CoverageRaw } from "./coverage.js";
import { redactForIndex, redactSecrets } from "../text/secrets.js";

/**
 * Postgres corpus for multi-service deployments: any number of API replicas
 * read it and any number of crawler replicas write it. Coordination is done
 * with atomic row claims (hosts.leased_until, sources.last_run_at) so two
 * workers never fetch from the same host at once or run the same source.
 */
// One-time data migrations. "content-text-v1": search text now excludes menus/banners/footers, so web pages
// indexed before it are scheduled for a re-crawl, spread over 24 hours so new crawling keeps going.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS resources (
  id BIGSERIAL PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  url_hash TEXT NOT NULL,
  host TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  priority REAL NOT NULL DEFAULT 0,
  depth INTEGER NOT NULL DEFAULT 0,
  via TEXT NOT NULL,
  purpose TEXT NOT NULL,
  parent_id BIGINT REFERENCES resources(id) ON DELETE SET NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until BIGINT,
  due_at BIGINT NOT NULL DEFAULT 0,
  discovered_at TEXT NOT NULL,
  retrieved_at TEXT, inspected_at TEXT, extracted_at TEXT, indexed_at TEXT,
  http_status INTEGER, kind TEXT, title TEXT, description TEXT, content_hash TEXT,
  etag TEXT, last_modified TEXT, final_url TEXT,
  field_count INTEGER NOT NULL DEFAULT 0,
  extractor_errors INTEGER NOT NULL DEFAULT 0,
  snapshot_count INTEGER NOT NULL DEFAULT 0,
  change_count INTEGER NOT NULL DEFAULT 0,
  unchanged_count INTEGER NOT NULL DEFAULT 0,
  duplicate_of BIGINT REFERENCES resources(id) ON DELETE SET NULL,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_res_queue ON resources (priority DESC, id) WHERE state = 'queued';
CREATE INDEX IF NOT EXISTS idx_res_revisit ON resources (due_at) WHERE state IN ('indexed','unavailable');
CREATE INDEX IF NOT EXISTS idx_res_host ON resources (host, state);
CREATE INDEX IF NOT EXISTS idx_res_hash ON resources (content_hash);
CREATE INDEX IF NOT EXISTS idx_res_parent ON resources (parent_id);
CREATE TABLE IF NOT EXISTS hosts (
  host TEXT PRIMARY KEY,
  next_allowed_at BIGINT NOT NULL DEFAULT 0,
  leased_until BIGINT NOT NULL DEFAULT 0,
  crawl_delay_ms INTEGER NOT NULL DEFAULT 0,
  pages INTEGER NOT NULL DEFAULT 0,
  enqueued INTEGER NOT NULL DEFAULT 0,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_status INTEGER,
  first_seen TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshots (
  id BIGSERIAL PRIMARY KEY,
  resource_id BIGINT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  fetched_at TEXT NOT NULL, http_status INTEGER, final_url TEXT, content_hash TEXT, bytes INTEGER,
  kind TEXT, mime TEXT, title TEXT, record_gz BYTEA NOT NULL, changed_fields TEXT
);
CREATE INDEX IF NOT EXISTS idx_snap_res ON snapshots (resource_id, id DESC);
CREATE TABLE IF NOT EXISTS observations (
  id BIGSERIAL PRIMARY KEY,
  resource_id BIGINT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  snapshot_id BIGINT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  category SMALLINT NOT NULL, field TEXT NOT NULL, value_json TEXT NOT NULL, value_text TEXT NOT NULL,
  original TEXT, status TEXT NOT NULL, evidence_type TEXT NOT NULL, scope TEXT NOT NULL,
  method TEXT NOT NULL, extractor TEXT NOT NULL, evidence TEXT, sensitivity TEXT,
  masked BOOLEAN NOT NULL DEFAULT FALSE, observed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_obs_snap ON observations (snapshot_id);
CREATE INDEX IF NOT EXISTS idx_obs_res_cat ON observations (resource_id, category);
CREATE INDEX IF NOT EXISTS idx_obs_field ON observations (category, field);
CREATE TABLE IF NOT EXISTS relationships (
  id BIGSERIAL PRIMARY KEY,
  source_id BIGINT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  target_url TEXT NOT NULL,
  target_id BIGINT REFERENCES resources(id) ON DELETE SET NULL,
  type TEXT NOT NULL, purpose TEXT, scope TEXT, evidence TEXT, method TEXT, status TEXT,
  observed_at TEXT NOT NULL,
  UNIQUE (source_id, target_url, type)
);
CREATE INDEX IF NOT EXISTS idx_rel_target ON relationships (target_id);
CREATE TABLE IF NOT EXISTS events (id BIGSERIAL PRIMARY KEY, ts TEXT NOT NULL, resource_id BIGINT, type TEXT NOT NULL, detail TEXT);
CREATE INDEX IF NOT EXISTS idx_events_res ON events (resource_id, id);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events (ts);
CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, last_run_at BIGINT, last_count INTEGER, last_error TEXT, runs INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS patterns (key TEXT PRIMARY KEY, host TEXT NOT NULL, fetched INTEGER NOT NULL DEFAULT 0, indexed INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, fields_sum BIGINT NOT NULL DEFAULT 0, cats_sum BIGINT NOT NULL DEFAULT 0, ms_sum BIGINT NOT NULL DEFAULT 0, last_at TEXT);
CREATE TABLE IF NOT EXISTS extractor_stats (id TEXT PRIMARY KEY, runs BIGINT NOT NULL DEFAULT 0, errors BIGINT NOT NULL DEFAULT 0, fields BIGINT NOT NULL DEFAULT 0, ms BIGINT NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS corpus_docs (
  resource_id BIGINT PRIMARY KEY REFERENCES resources(id) ON DELETE CASCADE,
  title TEXT, description TEXT, meta TEXT, body TEXT, url TEXT,
  tsv tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(description, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(meta, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(left(body, 20000), '')), 'D') ||
    setweight(to_tsvector('simple', coalesce(url, '')), 'C')
  ) STORED
);
CREATE INDEX IF NOT EXISTS idx_docs_tsv ON corpus_docs USING GIN (tsv);
-- Title vectors in their own small table: a common word matches far fewer titles than bodies, so they rank fast.
-- The index is created with the (empty) table: no concurrent index build is ever needed.
CREATE TABLE IF NOT EXISTS corpus_titles (resource_id BIGINT PRIMARY KEY REFERENCES resources(id) ON DELETE CASCADE, tsv tsvector NOT NULL);
CREATE INDEX IF NOT EXISTS idx_titles_tsv ON corpus_titles USING GIN (tsv);
ALTER TABLE corpus_docs ADD COLUMN IF NOT EXISTS rank_tsv tsvector;
${LIFECYCLE_COLUMNS.map(([c, def]) => `ALTER TABLE resources ADD COLUMN IF NOT EXISTS ${c} ${def};`).join("\n")}
CREATE INDEX IF NOT EXISTS idx_res_lifecycle ON resources (lifecycle);
CREATE INDEX IF NOT EXISTS idx_res_lifecycle_pending ON resources (id) WHERE lifecycle IS NULL;
CREATE INDEX IF NOT EXISTS idx_res_facets_pending ON resources (id) WHERE facets_at IS NULL AND snapshot_count > 0;
CREATE TABLE IF NOT EXISTS transitions (id BIGSERIAL PRIMARY KEY, resource_id BIGINT NOT NULL, ts TEXT NOT NULL, from_state TEXT, to_state TEXT NOT NULL, reason TEXT, detail TEXT);
CREATE INDEX IF NOT EXISTS idx_transitions_res ON transitions (resource_id, id);
CREATE INDEX IF NOT EXISTS idx_transitions_ts ON transitions (ts);
CREATE TABLE IF NOT EXISTS resource_coverage (
  resource_id BIGINT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  category SMALLINT NOT NULL, state TEXT NOT NULL, fields INTEGER NOT NULL DEFAULT 0,
  observed INTEGER NOT NULL DEFAULT 0, source_declared INTEGER NOT NULL DEFAULT 0, corroborated INTEGER NOT NULL DEFAULT 0,
  inferred INTEGER NOT NULL DEFAULT 0, contradicted INTEGER NOT NULL DEFAULT 0, extraction_failed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (resource_id, category)
);
CREATE INDEX IF NOT EXISTS idx_rescov_cat ON resource_coverage (category, state);
`;

// Ranking reads a compact vector (title, description, URL, first 1,500 characters) instead of the full-text one:
// common words match thousands of pages, and reading every full vector made a cold "climate change" take ~10 s.
// Matching still uses the full vector through its GIN index.
/** Title vector: far fewer matches than the body, so they can be ranked fast. */
const TITLE_TSV = `to_tsvector('english', coalesce(title, ''))`;
const RANK_TSV = `setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
  setweight(to_tsvector('english', coalesce(left(description, 600), '')), 'B') ||
  setweight(to_tsvector('simple', coalesce(url, '')), 'C') ||
  setweight(to_tsvector('english', coalesce(left(body, 1500), '')), 'D')`;

const n = (v: unknown) => (v === null || v === undefined ? (v as null) : Number(v));
function toRow(r: Record<string, unknown>): ResourceRow {
  return { ...(r as unknown as ResourceRow), id: Number(r.id), parent_id: n(r.parent_id) as number | null, lease_until: n(r.lease_until) as number | null, due_at: Number(r.due_at), duplicate_of: n(r.duplicate_of) as number | null, priority: Number(r.priority) };
}


export class PgCorpus implements Corpus {
  readonly backend = "postgres" as const;
  readonly pool: pg.Pool;

  private constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  static async connect(connectionString: string, opts: { max?: number; migrate?: boolean } = {}): Promise<PgCorpus> {
    const pool = new pg.Pool({
      connectionString,
      max: opts.max ?? Number(process.env.PG_POOL_MAX ?? 10),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statement_timeout: Number(process.env.PG_STATEMENT_TIMEOUT_MS ?? 15_000),
      ssl: /sslmode=require/.test(connectionString) ? { rejectUnauthorized: false } : undefined,
    });
    pool.on("error", () => undefined); // idle-client errors must not crash the process
    const c = new PgCorpus(pool);
    if (opts.migrate !== false) {
      // Advisory lock: concurrent replicas booting together run migrations once.
      try {
        const client = await pool.connect();
        try {
          await client.query("SELECT pg_advisory_lock(424242)");
          await client.query(`CREATE TABLE IF NOT EXISTS data_migrations (id TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)`);
          const schemaId = "schema:" + createHash("sha256").update(SCHEMA).digest("hex").slice(0, 16);
          const applied = (await client.query(`SELECT 1 FROM data_migrations WHERE id = $1`, [schemaId])).rowCount === 1;
          if (!applied) {
            // DDL and its marker must become visible together. A failed lock attempt
            // rolls back before retry, and SET LOCAL cannot leak to a pooled client.
            await runMigrationTransaction(client, async () => {
              await client.query(`SET LOCAL lock_timeout = '10s'`);
              await client.query(SCHEMA);
              await client.query(`INSERT INTO data_migrations (id, applied_at) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [schemaId, Date.now()]);
            }, { retryLocks: true });
          }
          await runMigrationTransaction(client, async () => {
            const now = Date.now();
            const fresh = await client.query(`INSERT INTO data_migrations (id, applied_at) VALUES ('content-text-v1', $1) ON CONFLICT (id) DO NOTHING RETURNING id`, [now]);
            if (fresh.rowCount) await client.query(`UPDATE resources SET due_at = $1 + (id % 1440) * 60000 WHERE state = 'indexed' AND kind = 'webpage' AND duplicate_of IS NULL`, [now]);
            // This marker denotes lifecycle schema readiness, not completed backfill.
            await client.query(`INSERT INTO data_migrations (id, applied_at) VALUES ('lifecycle-v1', $1) ON CONFLICT (id) DO NOTHING`, [now]);
          }, { retryLocks: true });
        } finally {
          // If unlocking fails, destroy this connection rather than return a session
          // that could still own the advisory lock.
          let unlockError: Error | undefined;
          try { await client.query("SELECT pg_advisory_unlock(424242)"); }
          catch (err) { unlockError = err instanceof Error ? err : new Error(String(err)); }
          client.release(unlockError);
        }
      } catch (err) {
        await pool.end().catch(() => undefined);
        throw err;
      }
    }
    if (opts.migrate !== false) void c.backfillRankVectors().then(() => c.backfillTitles()).then(() => c.backfill()).then(() => c.pruneSnapshotHistory());
    void c.checkTitlesReady();
    // Whichever process completes the backfill, every process notices.
    const recheck = setInterval(() => {
      if (c.titlesReady) return clearInterval(recheck);
      void c.checkTitlesReady();
    }, Number(process.env.TITLE_INDEX_RECHECK_MS ?? 120_000));
    recheck.unref();
    return c;
  }

  /**
   * Deletes snapshots older than each page's newest ones (with their observations, by cascade), walking the
   * snapshot ids in ranges so each batch is small and the crawler and search keep running. One process at a
   * time (advisory lock); resumable; recorded as "snapshot-history-v1" when a full pass finishes. Freed space
   * is reused by new rows (Postgres does not shrink files without VACUUM FULL).
   */
  async pruneSnapshotHistory(range = 2_000): Promise<number> {
    const keep = SYSTEM_RETENTION.snapshotsPerResource;
    const client = await this.pool.connect();
    let deleted = 0;
    try {
      if (!(await client.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock(424243) AS ok`)).rows[0].ok) return 0;
      try {
        const max = Number((await client.query<{ m: string | null }>(`SELECT MAX(id) m FROM snapshots`)).rows[0].m ?? 0);
        for (let from = 0; from < max; from += range) {
          const r = await client.query(
            `DELETE FROM snapshots s WHERE s.id > $1 AND s.id <= $2
               AND (SELECT COUNT(*) FROM snapshots n WHERE n.resource_id = s.resource_id AND n.id > s.id) >= $3`,
            [from, from + range, keep],
          );
          deleted += r.rowCount ?? 0;
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        await client.query(`UPDATE resources r SET snapshot_count = LEAST(r.snapshot_count, $1) WHERE r.snapshot_count > $1`, [keep]);
        await client.query(`INSERT INTO data_migrations (id, applied_at) VALUES ('snapshot-history-v1', $1) ON CONFLICT (id) DO UPDATE SET applied_at = EXCLUDED.applied_at`, [Date.now()]);
        await this.event(null, "snapshot_history_pruned", `${deleted} older snapshots removed (keeping ${keep} per page)`);
      } finally {
        await client.query(`SELECT pg_advisory_unlock(424243)`).catch(() => undefined);
      }
    } catch (err) {
      await this.event(null, "snapshot_history_prune_failed", (err as Error).message.slice(0, 200)).catch(() => undefined);
    } finally {
      client.release();
    }
    return deleted;
  }

  /** True once every indexed document has a title vector ("title-vectors-v2" recorded); searches then rank title matches first. */
  titlesReady = false;
  async checkTitlesReady(): Promise<boolean> {
    try {
      this.titlesReady = (await this.q(`SELECT 1 FROM data_migrations WHERE id = 'title-vectors-v2'`)).rowCount === 1;
    } catch {
      this.titlesReady = false;
    }
    return this.titlesReady;
  }
  /** Repairs all missing title vector rows, including holes before the highest existing ID. */
  async backfillTitles(batch = 2000): Promise<number> {
    if (!Number.isSafeInteger(batch) || batch < 1 || batch > 10_000) throw new RangeError("invalid title-vector batch size");
    let total = 0;
    try {
      // A previous release built idx_docs_title_tsv concurrently; a build cancelled by a redeploy leaves an
      // invalid index that is still maintained on every write. It is unused now: remove it if present.
      if ((await this.q(`SELECT 1 FROM pg_class WHERE relname = 'idx_docs_title_tsv'`)).rowCount) {
        await this.q(`DROP INDEX CONCURRENTLY IF EXISTS idx_docs_title_tsv`).catch(() => undefined);
      }
      if (await this.checkTitlesReady()) return 0;
      // Begin at zero on every repair pass: the previous MAX(title id) cursor could
      // skip holes created by concurrent writes or an interrupted bootstrap.
      let after = "0";
      for (;;) {
        const r = await this.q<{ m: string | null; n: string; inserted: string }>(
          `WITH b AS (
              SELECT d.resource_id, d.title FROM corpus_docs d
              WHERE d.resource_id > $1 AND NOT EXISTS (SELECT 1 FROM corpus_titles t WHERE t.resource_id = d.resource_id)
              ORDER BY d.resource_id LIMIT $2 FOR UPDATE OF d
            ), ins AS (
              INSERT INTO corpus_titles (resource_id, tsv) SELECT resource_id, ${TITLE_TSV} FROM b
              ON CONFLICT (resource_id) DO NOTHING RETURNING resource_id
            )
            SELECT MAX(resource_id) m, COUNT(*) n, (SELECT COUNT(*) FROM ins) inserted FROM b`,
          [after, batch],
        );
        if (!Number(r.rows[0].n)) break;
        total += Number(r.rows[0].inserted);
        // Keep PostgreSQL BIGINT cursors exact even above JS's safe integer range.
        after = String(r.rows[0].m);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      // Publish readiness only after inspecting the complete document set, not after
      // reaching the end of one cursor. If a legacy writer created a new hole, keep
      // full search enabled and retry repair on the next backfill invocation.
      await this.q(`INSERT INTO data_migrations (id, applied_at)
        SELECT 'title-vectors-v2', $1 WHERE NOT EXISTS (
          SELECT 1 FROM corpus_docs d WHERE NOT EXISTS (SELECT 1 FROM corpus_titles t WHERE t.resource_id = d.resource_id)
        ) ON CONFLICT (id) DO NOTHING`, [Date.now()]);
      const ready = await this.checkTitlesReady();
      await this.event(null, ready ? "title_vectors_backfilled" : "title_vectors_pending", `${total} missing vectors restored`);
    } catch (err) {
      await this.event(null, "title_vectors_backfill_failed", (err as Error).message.slice(0, 200)).catch(() => undefined);
    }
    return total;
  }

  /** Fills rank_tsv for pages indexed before it existed, 500 at a time, without blocking writers or other replicas. */
  async backfillRankVectors(batch = 500): Promise<number> {
    let total = 0;
    try {
      for (;;) {
        const r = await this.q(`UPDATE corpus_docs SET rank_tsv = ${RANK_TSV} WHERE resource_id IN (SELECT resource_id FROM corpus_docs WHERE rank_tsv IS NULL LIMIT $1 FOR UPDATE SKIP LOCKED)`, [batch]);
        total += r.rowCount ?? 0;
        if (!r.rowCount) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (total) await this.event(null, "rank_vectors_backfilled", `${total} documents`);
    } catch (err) {
      await this.event(null, "rank_vectors_backfill_failed", (err as Error).message.slice(0, 200)).catch(() => undefined);
    }
    return total;
  }

  private q<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<pg.QueryResult<T & pg.QueryResultRow>> {
    return this.pool.query<T & pg.QueryResultRow>(sql, params);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async recoverOnStartup(now: number): Promise<number> {
    // Other replicas may be alive: only expired leases are abandoned.
    return this.recoverLeases(now);
  }

  async recoverLeases(now: number): Promise<number> {
    const r = await this.q(
      `WITH old AS (SELECT id, ${LIFECYCLE_EXPR} AS lc FROM resources WHERE state='leased' AND (lease_until IS NULL OR lease_until < $1) FOR UPDATE SKIP LOCKED),
       upd AS (UPDATE resources r SET state='queued', lease_until=NULL, lifecycle='scheduled', lifecycle_at=$2, lifecycle_reason='lease_expired' FROM old WHERE r.id = old.id RETURNING r.id, old.lc)
       INSERT INTO transitions (resource_id, ts, from_state, to_state, reason) SELECT id, $2, lc, 'scheduled', 'lease_expired' FROM upd`,
      [now, new Date(Math.min(now, Date.now())).toISOString()],
    );
    await this.q(`UPDATE hosts SET leased_until = 0 WHERE leased_until > 0 AND leased_until < $1`, [now]);
    if (r.rowCount) await this.event(null, "lease_recovery", `${r.rowCount} abandoned lease(s) returned to the queue`);
    return r.rowCount ?? 0;
  }

  async enqueue(items: FrontierItem[], now = Date.now()): Promise<number> {
    items = items.filter((i) => !isExcludedUrl(i.url) && !credentialBearingUrl(i.url)).map(i => ({ ...i, ...(i.anchor ? { anchor: redactDiagnostic(i.anchor).text } : {}) }));
    if (!items.length) return 0;
    const ts = new Date(now).toISOString();
    const uniq = [...new Map(items.map((i) => [i.url, i])).values()];
    const res = await this.q<{ id: string; url: string; inserted: boolean }>(
      `INSERT INTO resources (url, url_hash, host, state, priority, depth, via, purpose, parent_id, due_at, discovered_at, lifecycle, lifecycle_at, lifecycle_reason)
       SELECT x.url, x.hash, x.host, 'queued', x.priority, x.depth, x.via, x.purpose, x.parent_id, $2, $3, 'discovered', $3, x.via
       FROM json_to_recordset($1::json) AS x(url text, hash text, host text, priority real, depth int, via text, purpose text, parent_id bigint)
       ON CONFLICT (url) DO UPDATE SET priority = GREATEST(resources.priority, EXCLUDED.priority)
       RETURNING id, url, (xmax = 0) AS inserted`,
      [JSON.stringify(uniq.map((i) => ({ url: i.url, hash: createHash("sha1").update(i.url).digest("hex"), host: new URL(i.url).hostname, priority: i.priority, depth: i.depth, via: i.via, purpose: i.purpose, parent_id: i.parentId ?? null }))), now, ts],
    );
    const ids = new Map(res.rows.map((r) => [r.url, Number(r.id)]));
    const added = res.rows.filter((r) => r.inserted);
    if (added.length) {
      const byUrl = new Map(uniq.map((i) => [i.url, i]));
      await this.q(
        `INSERT INTO transitions (resource_id, ts, from_state, to_state, reason, detail) SELECT id, $2, NULL, 'discovered', reason, detail FROM json_to_recordset($1::json) AS x(id bigint, reason text, detail text)`,
        [JSON.stringify(added.map((r) => { const it = byUrl.get(r.url)!; return { id: Number(r.id), reason: it.via, detail: it.parentId ? `referenced by #${it.parentId}${it.relation ? ` (${it.relation})` : ""}` : null }; })), ts],
      );
      const perHost = new Map<string, number>();
      for (const r of added) perHost.set(new URL(r.url).hostname, (perHost.get(new URL(r.url).hostname) ?? 0) + 1);
      await this.q(
        `INSERT INTO hosts (host, first_seen, enqueued) SELECT h, $2, c FROM json_to_recordset($1::json) AS x(h text, c int)
         ON CONFLICT (host) DO UPDATE SET enqueued = hosts.enqueued + EXCLUDED.enqueued`,
        [JSON.stringify([...perHost].map(([h, c]) => ({ h, c }))), ts],
      );
    }
    const rels = uniq.filter((i) => i.parentId && i.relation).map((i) => ({ s: i.parentId, u: i.url, t: ids.get(i.url) ?? null, ty: i.relation, p: i.purpose, sc: i.scope ?? "resource", e: i.anchor ? `anchor: ${i.anchor}` : i.via }));
    if (rels.length) {
      await this.q(
        `INSERT INTO relationships (source_id, target_url, target_id, type, purpose, scope, evidence, method, status, observed_at)
         SELECT s, u, t, ty, p, sc, e, 'crawler reference classification', 'source_declared', $2 FROM json_to_recordset($1::json) AS x(s bigint, u text, t bigint, ty text, p text, sc text, e text)
         ON CONFLICT (source_id, target_url, type) DO UPDATE SET purpose = COALESCE(relationships.purpose, EXCLUDED.purpose), target_id = COALESCE(relationships.target_id, EXCLUDED.target_id),
           scope = CASE WHEN relationships.purpose IS NULL THEN EXCLUDED.scope ELSE relationships.scope END`,
        [JSON.stringify(rels), ts],
      );
    }
    return added.length;
  }

  async hostStats(host: string) {
    const r = await this.q<{ pages: number; enqueued: number }>(`SELECT pages, enqueued FROM hosts WHERE host = $1`, [host]);
    return r.rows[0] ?? { pages: 0, enqueued: 0 };
  }

  async hostStatsBatch(hosts: readonly string[]): Promise<Map<string, HostStats>> {
    const out = new Map<string, HostStats>();
    for (const batch of hostBatches(hosts)) {
      const r = await this.q<HostStats & { host: string }>(`SELECT host, pages, enqueued FROM hosts WHERE host = ANY($1::text[])`, [batch]);
      mergeHostStats(out, batch, r.rows);
    }
    return out;
  }

  async frontierSize(): Promise<number> {
    return Number((await this.q<{ n: string }>(`SELECT COUNT(*) n FROM resources WHERE state='queued'`)).rows[0].n);
  }

  async dueCount(now: number): Promise<number> {
    return Number((await this.q<{ n: string }>(`SELECT COUNT(*) n FROM resources WHERE state='queued' AND due_at <= $1`, [now])).rows[0].n);
  }

  async lease(n: number, leaseMs: number, now: number, profile?: CrawlerProfile): Promise<ResourceRow[]> {
    // New work first (partial index on queued), then due revisits. The refresh profile only revisits.
    const cand = await this.q(
      `(SELECT r.id, r.host, r.priority + ${profileBoostSql(profile)} AS priority, 1 AS fresh FROM resources r JOIN hosts h ON h.host = r.host
         WHERE r.state = 'queued' AND ${profile === "refresh" ? "FALSE" : "TRUE"} AND r.due_at <= $1 AND h.next_allowed_at <= $1 AND h.leased_until <= $1
         ORDER BY r.priority + ${profileBoostSql(profile)} DESC, r.id LIMIT $2)
       UNION ALL
       (SELECT r.id, r.host, r.priority, 0 AS fresh FROM resources r JOIN hosts h ON h.host = r.host
         WHERE r.state IN ('indexed','unavailable') AND r.due_at <= $1 AND h.next_allowed_at <= $1 AND h.leased_until <= $1
         ORDER BY r.due_at LIMIT $3)`,
      [now, n * 30, n * 5],
    );
    const picked: ResourceRow[] = [];
    const tried = new Set<string>();
    for (const c of cand.rows.sort((a, b) => Number(b.fresh) - Number(a.fresh) || Number(b.priority) - Number(a.priority))) {
      if (picked.length >= n) break;
      const host = c.host as string;
      if (tried.has(host)) continue;
      tried.add(host);
      // Host and resource acquisition plus the audit record must succeed atomically.
      // Recheck candidate eligibility and politeness inside the transaction: selection
      // was optimistic and another worker may have changed either row.
      try {
        const client = await this.pool.connect();
        try {
          const leased = await withLeaseTransaction(client, async () => {
            const claim = await client.query(
              `UPDATE hosts h SET leased_until = $2
               WHERE h.host = $1 AND h.leased_until <= $3 AND h.next_allowed_at <= $3
                 AND NOT EXISTS (SELECT 1 FROM resources active WHERE active.host = h.host
                   AND active.state = 'leased' AND active.lease_until > $3)
               RETURNING h.host`, [host, now + leaseMs, now],
            );
            if (!claim.rowCount) return null;
            const ts = new Date().toISOString();
            const got = await client.query(
              `WITH prev AS (SELECT id, state AS previous_state, ${LIFECYCLE_EXPR} AS prev_lc FROM resources WHERE id = $1 FOR UPDATE)
               UPDATE resources r SET state='leased', lease_until=$2, attempts=r.attempts+1, lifecycle='leased', lifecycle_at=$3,
                 lifecycle_reason = CASE WHEN prev.previous_state = 'queued' THEN 'new' ELSE 'revisit' END
               FROM prev WHERE r.id = prev.id AND r.host = $5 AND r.due_at <= $4
                 AND r.state IN ${profile === "refresh" ? "('indexed','unavailable')" : "('queued','indexed','unavailable')"}
                 AND prev.prev_lc IN (${(["discovered", "scheduled", "indexed", "superseded", "restricted", "skipped", "unavailable", "failed_retryable", "permanently_failed"] as const).filter((s) => canTransition(s, "leased")).map((s) => `'${s}'`).join(",")})
               RETURNING r.*, prev.previous_state, prev.prev_lc`,
              [c.id, now + leaseMs, ts, now, host],
            );
            if (!got.rowCount) return null; // rolls back provisional host claim
            await client.query(`INSERT INTO transitions (resource_id, ts, from_state, to_state, reason) VALUES ($1, $2, $3, 'leased', $4)`, [c.id, ts, got.rows[0].prev_lc, got.rows[0].lifecycle_reason]);
            return toRow(got.rows[0]);
          });
          if (leased) picked.push(leased);
        } finally {
          client.release();
        }
      } catch (err) {
        // Do not strand earlier successful claims in this batch when a later
        // candidate fails. If none succeeded, let the caller handle the failure.
        if (!picked.length) throw err;
        await this.event(null, "lease_batch_partial", String((err as Error).message ?? err).slice(0, 300)).catch(() => undefined);
        break;
      }
    }
    return picked;
  }

  async renewLease(id: number, fence: SnapshotLeaseFence, leaseMs: number): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Match acquisition order: host first, then resource, to avoid deadlocks.
      const host = (await client.query<{ host: string; leased_until: string }>(`SELECT h.host, h.leased_until FROM hosts h JOIN resources r ON r.host = h.host WHERE r.id = $1 FOR UPDATE OF h`, [id])).rows[0];
      if (!host) throw new LostLeaseError(id);
      const row = (await client.query<{ host: string; state: string; attempts: number; lease_until: string | null }>(`SELECT host, state, attempts, lease_until FROM resources WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!row || row.host !== host.host) throw new LostLeaseError(id);
      const next = renewalDeadline(id, row, fence, leaseMs, host.leased_until);
      await client.query(`UPDATE resources SET lease_until = $2 WHERE id = $1`, [id, next]);
      await client.query(`UPDATE hosts SET leased_until = $2 WHERE host = $1`, [host.host, next]);
      await client.query("COMMIT");
      return next;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  private async mutateHost(host: string, fence: HostLeaseFence | undefined, mutate: (executor: pg.Pool | pg.PoolClient) => Promise<unknown>): Promise<void> {
    if (!fence) { await mutate(this.pool); return; }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const h = (await client.query<{ leased_until: string }>(`SELECT leased_until FROM hosts WHERE host = $1 FOR UPDATE`, [host])).rows[0];
      const row = (await client.query<{ host: string; state: string; attempts: number; lease_until: string | null }>(`SELECT host, state, attempts, lease_until FROM resources WHERE id = $1 FOR UPDATE`, [fence.resourceId])).rows[0];
      assertSnapshotLease(fence.resourceId, row, fence);
      if (!h || !row || row.host !== host || Number(row.lease_until) !== Number(h.leased_until)) throw new LostLeaseError(fence.resourceId);
      await mutate(client);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async touchHost(host: string, delayMs: number, now: number, fence?: HostLeaseFence): Promise<void> {
    await this.mutateHost(host, fence, executor => executor.query(`UPDATE hosts SET next_allowed_at = $2, crawl_delay_ms = $3 WHERE host = $1`, [host, now + delayMs, delayMs]));
  }

  async hostResult(host: string, ok: boolean, status: number | null, now: number, fence?: HostLeaseFence): Promise<void> {
    await this.mutateHost(host, fence, async executor => {
      if (ok) {
        await executor.query(`UPDATE hosts SET pages = pages + 1, consecutive_failures = 0, last_status = $2 WHERE host = $1`, [host, status]);
        return;
      }
      await executor.query(
        `UPDATE hosts SET consecutive_failures = consecutive_failures + 1, last_status = $2,
           next_allowed_at = CASE WHEN consecutive_failures + 1 >= 3 THEN $3 + LEAST(21600000, 60000 * POWER(2, consecutive_failures - 2))::bigint ELSE next_allowed_at END
         WHERE host = $1`,
        [host, status, now],
      );
    });
  }

  async get(id: number) {
    const r = await this.q(`SELECT * FROM resources WHERE id = $1`, [id]);
    return r.rows[0] ? toRow(r.rows[0]) : undefined;
  }

  async byUrl(url: string) {
    const r = await this.q(`SELECT * FROM resources WHERE url = $1`, [url]);
    return r.rows[0] ? toRow(r.rows[0]) : undefined;
  }

  async setStage(id: number, patch: Partial<Omit<ResourceRow, "id">>, fence?: SnapshotLeaseFence): Promise<void> {
    const keys = Object.keys(patch).filter((k) => /^[a-z_]+$/.test(k));
    if (!keys.length) return;
    const mutate = (executor: pg.Pool | pg.PoolClient) => executor.query(`UPDATE resources SET ${keys.map((k, i) => `${k} = ${i + 2}`).join(", ")} WHERE id = $1`, [id, ...keys.map((k) => (patch as Record<string, unknown>)[k])]);
    if (!fence) { await mutate(this.pool); return; }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const row = (await client.query<{ state: string; attempts: number; lease_until: string | null }>(`SELECT state, attempts, lease_until FROM resources WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      assertSnapshotLease(id, row, fence);
      await mutate(client);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async finish(id: number, state: ResourceState, dueAt: number, patch: Partial<Omit<ResourceRow, "id">> = {}, fence?: SnapshotLeaseFence, completion?: FinishLifecycle, publication?: SnapshotPublication): Promise<void> {
    if ((completion || publication) && !fence) throw new Error("terminal lifecycle/publication requires a claim fence");
    if (publication && !completion) throw new Error("publication requires terminal lifecycle");
    const final = { ...patch, state, due_at: dueAt, lease_until: null };
    const ts = new Date().toISOString();
    if (completion) {
      assertTransition(completion.from, completion.to, id);
      Object.assign(final, { lifecycle: completion.to, lifecycle_at: ts, lifecycle_reason: completion.reason });
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const host = (await client.query<{ host: string; leased_until: string }>(`SELECT h.host, h.leased_until FROM hosts h JOIN resources r ON r.host = h.host WHERE r.id = $1 FOR UPDATE OF h`, [id])).rows[0];
      const row = (await client.query<{ host: string; state: string; attempts: number; lease_until: string | null; lc: string }>(`SELECT host, state, attempts, lease_until, ${LIFECYCLE_EXPR} AS lc FROM resources WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (fence) {
        assertSnapshotLease(id, row, fence);
        if (!host || !row || row.host !== host.host || Number(row.lease_until) !== Number(host.leased_until)) throw new LostLeaseError(id);
      }
      if (completion && row?.lc !== completion.from) throw new IllegalTransitionError(row?.lc ?? null, completion.to, id, "terminal lifecycle changed");
      if (publication) await this.writeSnapshot(client, id, publication.record, publication);
      const keys = Object.keys(final).filter((k) => /^[a-z_]+$/.test(k));
      await client.query(`UPDATE resources SET ${keys.map((k, i) => `${k} = ${i + 2}`).join(", ")} WHERE id = $1`, [id, ...keys.map(k => (final as Record<string, unknown>)[k])]);
      if (publication) await this.writeFacets(id, publication.facets, publication.at, false, client);
      if (completion) await client.query(`INSERT INTO transitions (resource_id, ts, from_state, to_state, reason, detail) VALUES ($1,$2,$3,$4,$5,$6)`, [id, ts, completion.from, completion.to, completion.reason, (completion.detail == null ? null : redactDiagnostic(completion.detail).text.slice(0, 500))?.replace(/\u0000/g, "") ?? null]);
      if (host && row && row.host === host.host) await client.query(`UPDATE hosts SET leased_until = 0 WHERE host = $1`, [host.host]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async transition(id: number, from: LifecycleState, path: LifecycleState | LifecycleState[], reason: string | null = null, detail: string | null = null, patch: Partial<Omit<ResourceRow, "id">> = {}, fence?: SnapshotLeaseFence): Promise<LifecycleState> {
    const steps = typeof path === "string" ? [path] : path;
    const to = assertTransition(from, steps, id);
    const ts = new Date().toISOString();
    const keys = Object.keys(patch).filter((k) => /^[a-z_]+$/.test(k) && !k.startsWith("lifecycle"));
    const execute = async (executor: pg.Pool | pg.PoolClient): Promise<LifecycleState> => {
      // Compare-and-set + stage columns + history in one statement: nothing is recorded unless the row was really in `from`.
      const r = await executor.query(
        `WITH upd AS (UPDATE resources SET ${keys.map((k, i) => `${k} = $${i + 8}, `).join("")}lifecycle = $3, lifecycle_at = $4, lifecycle_reason = $5 WHERE id = $1 AND ${LIFECYCLE_EXPR} = $2 RETURNING id)
         INSERT INTO transitions (resource_id, ts, from_state, to_state, reason, detail)
         SELECT upd.id, $4, s.from_state, s.to_state, $5, $6 FROM upd, json_to_recordset($7::json) AS s(from_state text, to_state text, ord int) ORDER BY s.ord
         RETURNING id`,
        [id, from, to, ts, reason, (detail == null ? null : redactDiagnostic(detail).text.slice(0, 500))?.replace(/\u0000/g, "") ?? null, JSON.stringify(steps.map((s, i) => ({ from_state: i ? steps[i - 1] : from, to_state: s, ord: i }))), ...keys.map((k) => (patch as Record<string, unknown>)[k])],
      );
      if (!r.rowCount) {
        const cur = (await executor.query<{ lc: string }>(`SELECT ${LIFECYCLE_EXPR} AS lc FROM resources WHERE id = $1`, [id])).rows[0];
        throw new IllegalTransitionError(cur?.lc ?? null, steps[0], id, cur ? `row is in ${cur.lc}, expected ${from}` : "no such resource");
      }
      return to;
    };
    if (!fence) return execute(this.pool);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const row = (await client.query<{ state: string; attempts: number; lease_until: string | null }>(`SELECT state, attempts, lease_until FROM resources WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      assertSnapshotLease(id, row, fence);
      const result = await execute(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async transitionsFor(resourceId: number, limit = 100): Promise<TransitionRow[]> {
    return (await this.q(`SELECT ts, from_state, to_state, reason, detail FROM transitions WHERE resource_id = $1 ORDER BY id DESC LIMIT $2`, [resourceId, limit])).rows
      .map((r) => ({ ts: String(r.ts), from: (r.from_state as string) ?? null, to: r.to_state as LifecycleState, reason: (r.reason as string) ?? null, detail: (r.detail as string) ?? null }));
  }

  async setFacets(resourceId: number, facets: ResourceFacets, at: string): Promise<void> {
    await this.writeFacets(resourceId, facets, at, false);
  }

  private async writeFacets(resourceId: number, facets: ResourceFacets, at: string, onlyIfUnmeasured: boolean, executor: pg.Pool | pg.PoolClient = this.pool): Promise<void> {
    const rows = coverageRows(facets).map((c) => ({ c: c.category, s: c.state, f: c.fields, o: c.byStatus.observed, sd: c.byStatus.source_declared, co: c.byStatus.corroborated, i: c.byStatus.inferred, ct: c.byStatus.contradicted, x: c.byStatus.extraction_failed }));
    await executor.query(
      `WITH upd AS (UPDATE resources SET language = $2, published_at = $3, categories_observed = $4, mime = COALESCE($5, mime), facets_at = $6 WHERE id = $1${onlyIfUnmeasured ? " AND facets_at IS NULL" : ""} RETURNING id)
       INSERT INTO resource_coverage (resource_id, category, state, fields, observed, source_declared, corroborated, inferred, contradicted, extraction_failed)
       SELECT upd.id, x.c, x.s, x.f, x.o, x.sd, x.co, x.i, x.ct, x.x FROM upd, json_to_recordset($7::json) AS x(c smallint, s text, f int, o int, sd int, co int, i int, ct int, x int)
       ON CONFLICT (resource_id, category) DO UPDATE SET state = EXCLUDED.state, fields = EXCLUDED.fields, observed = EXCLUDED.observed, source_declared = EXCLUDED.source_declared,
         corroborated = EXCLUDED.corroborated, inferred = EXCLUDED.inferred, contradicted = EXCLUDED.contradicted, extraction_failed = EXCLUDED.extraction_failed`,
      [resourceId, facets.language, facets.published_at, facets.categories_observed, facets.mime, at, JSON.stringify(rows)],
    );
    // Categories that dropped out (now not_applicable / no fields) since the previous round.
    if (!onlyIfUnmeasured) await executor.query(`DELETE FROM resource_coverage WHERE resource_id = $1 AND NOT (category = ANY($2::smallint[]))`, [resourceId, rows.map((r) => r.c)]);
  }

  async coverageRaw(now: number): Promise<CoverageRaw> {
    // A dedicated read-only transaction with parallel workers off: the aggregates run serially on one
    // connection, so they never need more dynamic shared memory than /dev/shm allows.
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SET LOCAL max_parallel_workers_per_gather = 0");
      // A background dashboard build may take minutes on a large corpus; the limit applies to this transaction only.
      await client.query(`SET LOCAL statement_timeout = '${Number(process.env.COVERAGE_STATEMENT_TIMEOUT_MS ?? 600_000)}ms'`);
      const out = await collectCoverage(async (sql) => (await client.query(sql)).rows, PG_DIALECT, this.backend, now);
      await client.query("COMMIT");
      return out;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async liveCategoryEvidence() {
    return (await this.q(`SELECT r.kind AS kind, c.category AS category, COUNT(*) AS resources FROM resource_coverage c JOIN resources r ON r.id = c.resource_id
      WHERE c.state = 'observed' AND r.kind IS NOT NULL GROUP BY r.kind, c.category`)).rows.map((r) => ({ kind: String(r.kind), category: Number(r.category), resources: Number(r.resources) }));
  }

  /** Background, batched, multi-replica safe (SKIP LOCKED): lifecycle from legacy state, then facets from stored observations. */
  async backfill(opts: { batch?: number; maxBatches?: number } = {}): Promise<{ lifecycle: number; facets: number }> {
    const batch = opts.batch ?? 500;
    let lifecycle = 0;
    let facets = 0;
    try {
      for (let i = 0; i < (opts.maxBatches ?? Infinity); i++) {
        const ts = new Date().toISOString();
        const r = await this.q(
          `WITH b AS (SELECT id FROM resources WHERE lifecycle IS NULL LIMIT $1 FOR UPDATE SKIP LOCKED),
           upd AS (UPDATE resources r SET lifecycle = ${LEGACY_LIFECYCLE_SQL.replace(/\b(state|attempts|last_error|duplicate_of|http_status)\b/g, "r.$1")}, lifecycle_reason = ${LEGACY_REASON_SQL.replace(/\b(state|attempts|last_error|duplicate_of|http_status)\b/g, "r.$1")},
             lifecycle_at = COALESCE(r.indexed_at, r.retrieved_at, r.discovered_at) FROM b WHERE r.id = b.id RETURNING r.id, r.state, r.lifecycle, r.lifecycle_reason)
           INSERT INTO transitions (resource_id, ts, from_state, to_state, reason, detail) SELECT id, $2, 'legacy:' || state, lifecycle, 'migration:lifecycle-v1', lifecycle_reason FROM upd`,
          [batch, ts],
        );
        lifecycle += r.rowCount ?? 0;
        if (!r.rowCount) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      let after = 0;
      for (let i = 0; i < (opts.maxBatches ?? Infinity); i++) {
        const rows = (await this.q(`SELECT r.id, s.id AS sid, s.fetched_at, s.mime, s.http_status FROM resources r
            JOIN LATERAL (SELECT id, fetched_at, mime, http_status FROM snapshots WHERE resource_id = r.id ORDER BY id DESC LIMIT 1) s ON TRUE
            WHERE r.facets_at IS NULL AND r.snapshot_count > 0 AND r.state <> 'leased' AND r.id > $2 ORDER BY r.id LIMIT $1`, [Math.min(batch, 200), after])).rows
          .map((x) => ({ id: Number(x.id), sid: Number(x.sid), fetched_at: String(x.fetched_at), mime: (x.mime as string) ?? null, http_status: x.http_status === null ? null : Number(x.http_status) }));
        if (!rows.length) break;
        after = rows[rows.length - 1].id;
        for (const f of await facetsFromSnapshots(this, rows)) await this.writeFacets(f.id, f.facets, new Date().toISOString(), true);
        facets += rows.length;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (lifecycle || facets) await this.event(null, "lifecycle_backfill", `${lifecycle} lifecycle rows, ${facets} facet rows`);
    } catch (err) {
      await this.event(null, "lifecycle_backfill_failed", (err as Error).message.slice(0, 200)).catch(() => undefined);
    }
    return { lifecycle, facets };
  }

  async latestSnapshot(resourceId: number) {
    const r = await this.q<{ id: string; content_hash: string | null; fetched_at: string }>(`SELECT id, content_hash, fetched_at FROM snapshots WHERE resource_id = $1 ORDER BY id DESC LIMIT 1`, [resourceId]);
    return r.rows[0] ? { ...r.rows[0], id: Number(r.rows[0].id) } : undefined;
  }

  async observationsFor(snapshotId: number): Promise<MetadataField[]> {
    return (await this.q(`SELECT * FROM observations WHERE snapshot_id = $1 ORDER BY category, id`, [snapshotId])).rows.map(rowToField);
  }

  async saveSnapshot(resourceId: number, record: ResourceRecord, opts: { text: string; changedFields?: string[] | null; index: boolean; leaseFence?: SnapshotLeaseFence }): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (opts.leaseFence) {
        const claim = await client.query<{ state: string; attempts: number; lease_until: string | number | null }>(`SELECT state, attempts, lease_until FROM resources WHERE id = $1 FOR UPDATE`, [resourceId]);
        assertSnapshotLease(resourceId, claim.rows[0], opts.leaseFence);
      }
      const sid = await this.writeSnapshot(client, resourceId, record, opts);
      await client.query("COMMIT");
      return sid;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /** Does not acquire or commit a transaction; callers own the locked connection. */
  private async writeSnapshot(client: pg.PoolClient, resourceId: number, record: ResourceRecord, opts: { text: string; changedFields?: string[] | null; index: boolean }): Promise<number> {
    record = redactValue({ ...record, relationships: record.relationships.filter(r => !credentialBearingUrl(r.target)) }).value;
    const snap = await client.query<{ id: string }>(
      `INSERT INTO snapshots (resource_id, fetched_at, http_status, final_url, content_hash, bytes, kind, mime, title, record_gz, changed_fields) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [resourceId, record.fetchedAt, record.httpStatus, record.finalUrl, record.contentHash, record.bytes, record.kind, record.mimeType, record.title, recordBlob(record), opts.changedFields ? JSON.stringify(opts.changedFields) : null],
    );
    const sid = Number(snap.rows[0].id);
    if (record.fields.length) {
      await client.query(
        `INSERT INTO observations (resource_id, snapshot_id, category, field, value_json, value_text, original, status, evidence_type, scope, method, extractor, evidence, sensitivity, masked, observed_at)
         SELECT $1, $2, x.category, x.field, x.value_json, x.value_text, x.original, x.status, x.evidence_type, x.scope, x.method, x.extractor, x.evidence, x.sensitivity, x.masked, x.observed_at
         FROM json_to_recordset($3::json) AS x(category smallint, field text, value_json text, value_text text, original text, status text, evidence_type text, scope text, method text, extractor text, evidence text, sensitivity text, masked boolean, observed_at text)`,
        [resourceId, sid, JSON.stringify(record.fields.map((f) => ({ category: f.category, field: f.field, value_json: JSON.stringify(f.value), value_text: valueText(f.value), original: f.original ?? null, status: f.status, evidence_type: f.evidenceType, scope: f.scope, method: f.method, extractor: f.extractor, evidence: f.evidence ?? null, sensitivity: f.sensitivity ?? null, masked: Boolean(f.masked), observed_at: f.observedAt })))],
      );
    }
    if (record.relationships.length) {
      await client.query(
        `INSERT INTO relationships (source_id, target_url, target_id, type, purpose, scope, evidence, method, status, observed_at)
         SELECT $1, x.target, (SELECT id FROM resources WHERE url = x.target), x.type, NULL, 'resource', x.evidence, x.method, x.status, $2
         FROM json_to_recordset($3::json) AS x(target text, type text, evidence text, method text, status text)
         ON CONFLICT (source_id, target_url, type) DO UPDATE SET evidence = EXCLUDED.evidence, observed_at = EXCLUDED.observed_at, target_id = COALESCE(relationships.target_id, EXCLUDED.target_id)`,
        [resourceId, record.fetchedAt, JSON.stringify(record.relationships.map((r) => ({ target: r.target, type: r.type, evidence: r.evidence, method: r.method, status: r.status })))],
      );
    }
    await client.query(`DELETE FROM snapshots WHERE resource_id = $1 AND id NOT IN (SELECT id FROM snapshots WHERE resource_id = $1 ORDER BY id DESC LIMIT $2)`, [resourceId, SYSTEM_RETENTION.snapshotsPerResource]);
    await client.query(`UPDATE resources SET snapshot_count = (SELECT COUNT(*) FROM snapshots WHERE resource_id = $1) WHERE id = $1`, [resourceId]);
    if (opts.index) {
      await client.query(
        `INSERT INTO corpus_docs (resource_id, title, description, meta, body, url) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (resource_id) DO UPDATE SET title = EXCLUDED.title, description = EXCLUDED.description, meta = EXCLUDED.meta, body = EXCLUDED.body, url = EXCLUDED.url`,
        [resourceId, redactDiagnostic(redactSecrets(record.title ?? "").text).text, redactDiagnostic(redactSecrets(record.description ?? "").text).text, redactDiagnostic(redactSecrets(metaText(record)).text).text, redactForIndex(opts.text, TEXT_EXCERPT).replace(/\u0000/g, ""), record.finalUrl],
      );
      await client.query(`UPDATE corpus_docs SET rank_tsv = ${RANK_TSV} WHERE resource_id = $1`, [resourceId]);
      await client.query(`INSERT INTO corpus_titles (resource_id, tsv) SELECT resource_id, ${TITLE_TSV} FROM corpus_docs WHERE resource_id = $1 ON CONFLICT (resource_id) DO UPDATE SET tsv = EXCLUDED.tsv`, [resourceId]);
    } else {
      await client.query(`DELETE FROM corpus_docs WHERE resource_id = $1`, [resourceId]);
      await client.query(`DELETE FROM corpus_titles WHERE resource_id = $1`, [resourceId]);
    }
    return sid;
  }

  async linkDuplicates(resourceId: number, contentHash: string): Promise<number | null> {
    const r = await this.q<{ id: string }>(`SELECT id FROM resources WHERE content_hash = $1 AND id != $2 AND duplicate_of IS NULL ORDER BY id LIMIT 1`, [contentHash, resourceId]);
    return r.rows[0] ? Number(r.rows[0].id) : null;
  }

  async event(resourceId: number | null, type: string, detail?: string): Promise<void> {
    await this.q(`INSERT INTO events (ts, resource_id, type, detail) VALUES ($1, $2, $3, $4)`, [new Date().toISOString(), resourceId, type, (detail == null ? null : redactDiagnostic(detail).text.slice(0, 500))?.replace(/\u0000/g, "") ?? null]);
  }

  async eventsFor(resourceId: number, limit = 50) {
    return (await this.q<{ ts: string; type: string; detail: string | null }>(`SELECT ts, type, detail FROM events WHERE resource_id = $1 ORDER BY id DESC LIMIT $2`, [resourceId, limit])).rows;
  }

  async pruneEvents(now: number): Promise<number> {
    await this.q(`DELETE FROM transitions WHERE ts < $1`, [new Date(now - SYSTEM_RETENTION.transitionsDays * 86400_000).toISOString()]);
    return (await this.q(`DELETE FROM events WHERE ts < $1`, [new Date(now - SYSTEM_RETENTION.eventsDays * 86400_000).toISOString()])).rowCount ?? 0;
  }

  async claimSource(id: string, intervalMs: number, now: number): Promise<boolean> {
    const r = await this.q(`INSERT INTO sources (id, last_run_at, runs) VALUES ($1, $2, 0) ON CONFLICT (id) DO UPDATE SET last_run_at = EXCLUDED.last_run_at WHERE sources.last_run_at IS NULL OR sources.last_run_at <= $3 RETURNING id`, [id, now, now - intervalMs]);
    return Boolean(r.rowCount);
  }

  async recordSourceRun(id: string, count: number, error: string | null, now: number): Promise<void> {
    await this.q(`INSERT INTO sources (id, last_run_at, last_count, last_error, runs) VALUES ($1,$2,$3,$4,1)
      ON CONFLICT (id) DO UPDATE SET last_run_at = EXCLUDED.last_run_at, last_count = EXCLUDED.last_count, last_error = EXCLUDED.last_error, runs = sources.runs + 1`, [id, now, count, error == null ? null : redactDiagnostic(error).text]);
  }

  async stats() {
    const group = async (sql: string) => Object.fromEntries((await this.q<{ k: string; n: string }>(sql)).rows.map((r) => [r.k, Number(r.n)]));
    const one = async (sql: string) => Number((await this.q<{ n: string }>(sql)).rows[0].n);
    // Large-table counts use planner estimates to stay O(1) under load.
    const est = async (table: string) => Number((await this.q<{ n: string }>(`SELECT GREATEST(reltuples, 0)::bigint n FROM pg_class WHERE relname = $1`, [table])).rows[0]?.n ?? 0);
    return {
      backend: this.backend,
      resources: await one(`SELECT COUNT(*) n FROM resources`),
      byState: (await group(`SELECT state k, COUNT(*) n FROM resources GROUP BY state`)) as Record<string, number>,
      byLifecycle: await group(`SELECT ${LIFECYCLE_EXPR} k, COUNT(*) n FROM resources GROUP BY 1`),
      byKind: await group(`SELECT kind k, COUNT(*) n FROM resources WHERE kind IS NOT NULL GROUP BY kind`),
      byPurpose: await group(`SELECT purpose k, COUNT(*) n FROM resources GROUP BY purpose`),
      hosts: await one(`SELECT COUNT(*) n FROM hosts`),
      snapshots: await one(`SELECT COUNT(*) n FROM snapshots`),
      observations: Math.max(await est("observations"), 0) || (await one(`SELECT COUNT(*) n FROM observations`)),
      relationships: await one(`SELECT COUNT(*) n FROM relationships`),
      categoriesObserved: await one(`SELECT COUNT(DISTINCT category) n FROM observations`),
      sources: (await this.q(`SELECT * FROM sources ORDER BY id`)).rows,
      recentEvents: (await this.q(`SELECT ts, resource_id, type, detail FROM events ORDER BY id DESC LIMIT 25`)).rows,
    };
  }

  async snapshotRecord(snapshotId: number): Promise<StoredRecord | null> {
    const r = await this.q<{ record_gz: Buffer }>(`SELECT record_gz FROM snapshots WHERE id = $1`, [snapshotId]);
    return r.rows[0] ? JSON.parse(gunzipSync(r.rows[0].record_gz).toString("utf8")) : null;
  }

  async snapshots(resourceId: number): Promise<SnapshotRow[]> {
    return (await this.q<SnapshotRow>(`SELECT id, fetched_at, http_status, content_hash, bytes, kind, title, changed_fields FROM snapshots WHERE resource_id = $1 ORDER BY id DESC`, [resourceId])).rows.map((s) => ({ ...s, id: Number(s.id) }));
  }

  async relationshipsOf(resourceId: number) {
    const outgoing = (await this.q(`SELECT rel.type, rel.purpose, rel.scope, rel.target_url, rel.target_id, rel.evidence, rel.method, rel.status, t.state AS target_state, t.title AS target_title, t.kind AS target_kind
      FROM relationships rel LEFT JOIN resources t ON t.id = rel.target_id WHERE rel.source_id = $1 ORDER BY rel.id LIMIT 500`, [resourceId])).rows;
    const incoming = (await this.q(`SELECT rel.type, rel.purpose, rel.scope, s.url AS source_url, s.id AS source_id, s.title AS source_title, rel.evidence
      FROM relationships rel JOIN resources s ON s.id = rel.source_id WHERE rel.target_id = $1 ORDER BY rel.id LIMIT 200`, [resourceId])).rows;
    return { outgoing, incoming };
  }

  async recordPattern(key: string, host: string, o: { indexed: boolean; failed: boolean; fields: number; categories: number; ms: number }): Promise<void> {
    await this.q(`INSERT INTO patterns (key, host, fetched, indexed, failed, fields_sum, cats_sum, ms_sum, last_at) VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (key) DO UPDATE SET fetched = patterns.fetched + 1, indexed = patterns.indexed + EXCLUDED.indexed, failed = patterns.failed + EXCLUDED.failed,
        fields_sum = patterns.fields_sum + EXCLUDED.fields_sum, cats_sum = patterns.cats_sum + EXCLUDED.cats_sum, ms_sum = patterns.ms_sum + EXCLUDED.ms_sum, last_at = EXCLUDED.last_at`,
      [key, host, o.indexed ? 1 : 0, o.failed ? 1 : 0, o.fields, o.categories, Math.round(o.ms), new Date().toISOString()]);
  }

  async patternStats(keys: string[]): Promise<Map<string, PatternStat>> {
    const out = new Map<string, PatternStat>();
    if (!keys.length) return out;
    for (const r of (await this.q(`SELECT * FROM patterns WHERE key = ANY($1::text[])`, [[...new Set(keys)]])).rows) out.set(String(r.key), toPattern(r));
    return out;
  }

  async topPatterns(limit: number, order: "yield" | "failures"): Promise<PatternStat[]> {
    const ord = order === "yield" ? "cats_sum::float / GREATEST(indexed, 1) DESC, indexed DESC" : "failed::float / GREATEST(fetched, 1) DESC, fetched DESC";
    return (await this.q(`SELECT * FROM patterns WHERE fetched >= 1 ORDER BY ${ord} LIMIT $1`, [limit])).rows.map(toPattern);
  }

  async recordExtractorRuns(runs: Array<{ id: string; ms: number; fields: number; error?: string }>): Promise<void> {
    if (!runs.length) return;
    await this.q(`INSERT INTO extractor_stats (id, runs, errors, fields, ms) SELECT id, 1, e, f, m FROM json_to_recordset($1::json) AS x(id text, e int, f int, m int)
      ON CONFLICT (id) DO UPDATE SET runs = extractor_stats.runs + 1, errors = extractor_stats.errors + EXCLUDED.errors, fields = extractor_stats.fields + EXCLUDED.fields, ms = extractor_stats.ms + EXCLUDED.ms`,
      [JSON.stringify(runs.map((r) => ({ id: r.id, e: r.error ? 1 : 0, f: r.fields, m: Math.round(r.ms) })))]);
  }

  async extractorStats() {
    return (await this.q(`SELECT * FROM extractor_stats ORDER BY id`)).rows.map((r) => ({ id: String(r.id), runs: Number(r.runs), errors: Number(r.errors), fields: Number(r.fields), ms: Number(r.ms) }));
  }

  async latestSnapshots(ids: number[]): Promise<Map<number, number>> {
    const out = new Map<number, number>();
    if (!ids.length) return out;
    for (const r of (await this.q(`SELECT resource_id, MAX(id) id FROM snapshots WHERE resource_id = ANY($1::bigint[]) GROUP BY resource_id`, [ids])).rows) out.set(Number(r.resource_id), Number(r.id));
    return out;
  }

  async observationsForSnapshots(sids: number[]): Promise<Map<number, MetadataField[]>> {
    const out = new Map<number, MetadataField[]>();
    if (!sids.length) return out;
    for (const r of (await this.q(`SELECT * FROM observations WHERE snapshot_id = ANY($1::bigint[]) ORDER BY category, id`, [sids])).rows) {
      const sid = Number(r.snapshot_id);
      if (!out.has(sid)) out.set(sid, []);
      out.get(sid)!.push(rowToField(r));
    }
    return out;
  }

  async snapshotRecords(sids: number[]): Promise<Map<number, StoredRecord>> {
    const out = new Map<number, StoredRecord>();
    if (!sids.length) return out;
    for (const r of (await this.q<{ id: string; record_gz: Buffer }>(`SELECT id, record_gz FROM snapshots WHERE id = ANY($1::bigint[])`, [sids])).rows) out.set(Number(r.id), JSON.parse(gunzipSync(r.record_gz).toString("utf8")));
    return out;
  }

  async linksFor(ids: number[]) {
    const from = new Map<number, LinkedResource[]>();
    const to = new Map<number, LinkedResource[]>();
    if (!ids.length) return { from, to };
    const [a, b] = await Promise.all([
      this.q(`SELECT rel.source_id AS owner, rel.type, rel.purpose, rel.scope, t.id, t.url, t.title, t.kind, t.state FROM relationships rel JOIN resources t ON t.id = rel.target_id
        WHERE rel.source_id = ANY($1::bigint[]) AND (rel.purpose LIKE 'supporting:%' OR rel.purpose IN ('artifact','contained')) ORDER BY (t.state = 'indexed') DESC, rel.id`, [ids]),
      this.q(`SELECT rel.target_id AS owner, rel.type, rel.purpose, rel.scope, s.id, s.url, s.title, s.kind, s.state FROM relationships rel JOIN resources s ON s.id = rel.source_id WHERE rel.target_id = ANY($1::bigint[]) ORDER BY rel.id`, [ids]),
    ]);
    for (const r of a.rows) {
      const o = Number(r.owner);
      if (!from.has(o)) from.set(o, []);
      if (from.get(o)!.length < 20) from.get(o)!.push({ ...(r as unknown as LinkedResource), id: Number(r.id) });
    }
    for (const r of b.rows) {
      const o = Number(r.owner);
      if (!to.has(o)) to.set(o, []);
      if (to.get(o)!.length < 10) to.get(o)!.push({ ...(r as unknown as LinkedResource), id: Number(r.id) });
    }
    return { from, to };
  }

  async searchResources(q: { terms: string[]; kind?: string; host?: string; hosts?: string[]; category?: number; limit: number; offset: number }) {
    const andQ = pgTsQuery(q.terms).replace(/ \| /g, " & ");
    const orQ = pgTsQuery(q.terms);
    if (!orQ) return { rows: [], total: 0 };
    const filters = ["r.duplicate_of IS NULL", "r.state = 'indexed'"];
    const extra: unknown[] = [];
    const kinds = q.kind ? q.kind.split(",").filter(Boolean) : [];
    if (kinds.length) (extra.push(kinds), filters.push(`r.kind = ANY($${extra.length + 1}::text[])`));
    if (q.host) (extra.push(q.host, `%.${q.host}`), filters.push(`(r.host = $${extra.length} OR r.host LIKE $${extra.length + 1})`));
    // Any of several publisher domains (e.g. gov.in or nic.in), matching the domain itself or any subdomain.
    if (q.hosts?.length) (extra.push(q.hosts, q.hosts.map((h) => `%.${h}`)), filters.push(`(r.host = ANY($${extra.length}::text[]) OR r.host LIKE ANY($${extra.length + 1}::text[]))`));
    if (q.category) (extra.push(q.category), filters.push(`EXISTS (SELECT 1 FROM observations o WHERE o.resource_id = r.id AND o.category = $${extra.length + 1})`));
    const where = filters.join(" AND ");
    const run = async (tsq: string, limit: number, offset: number, titleOnly = false) => {
      const n = extra.length + 1;
      const match = titleOnly ? "EXISTS (SELECT 1 FROM corpus_titles t WHERE t.resource_id = d.resource_id AND t.tsv @@ query)" : "d.tsv @@ query";
      const res = await this.q(
        `WITH hits AS (
           SELECT d.resource_id, ts_rank(COALESCE(d.rank_tsv, d.tsv), query, 1) AS rank, query
           FROM corpus_docs d JOIN resources r ON r.id = d.resource_id, to_tsquery('english', $1) query
           WHERE ${match} AND ${where} ORDER BY rank DESC LIMIT $${n + 1} OFFSET $${n + 2})
         SELECT r.*, hits.rank,
           COALESCE(NULLIF(ts_headline('english', left(d.body, 4000), hits.query, 'StartSel=«,StopSel=»,MaxWords=30,MinWords=12,MaxFragments=2,FragmentDelimiter= … '), left(d.body, 0)),
                    ts_headline('english', left(d.meta, 2000), hits.query, 'StartSel=«,StopSel=»,MaxWords=24,MinWords=8')) AS snippet
         FROM hits JOIN resources r ON r.id = hits.resource_id JOIN corpus_docs d ON d.resource_id = hits.resource_id
         ORDER BY hits.rank DESC`,
        [tsq, ...extra, limit, offset],
      );
      return res.rows.map((r) => ({ ...toRow(r), rank: Number(r.rank), snippet: (r.snippet as string) || null }) as SearchCandidate);
    };
    const t0 = Date.now();
    // Stage 1: pages whose titles contain every term (indexed, few) are ranked first. Ranking every body
    // match of a common word reads tens of thousands of vectors (12-24 s cold in production).
    let all = this.titlesReady ? await run(andQ, q.limit, q.offset, true) : [];
    const stage = all.length >= q.limit ? "title" : "full";
    if (all.length < q.limit) all = await run(andQ, q.limit, q.offset);
    const t1 = Date.now();
    // Counting body matches of a very common word scans like the ranking does (11 s for "history" in
    // production). When titles answered, count title matches instead and report the total as a lower bound.
    const total = Number((await this.q<{ n: string }>(stage === "title" ? `SELECT COUNT(*) n FROM (SELECT 1 FROM corpus_titles t WHERE t.tsv @@ to_tsquery('english', $1) LIMIT 1000) s` : `SELECT COUNT(*) n FROM (SELECT 1 FROM corpus_docs d WHERE d.tsv @@ to_tsquery('english', $1) LIMIT 1000) s`, [andQ])).rows[0].n);
    const ms = { ranked: t1 - t0, count: Date.now() - t1, titleStage: stage === "title" ? 1 : 0 };
    if (all.length >= q.limit || q.terms.length < 2) return { rows: all, total, totalIsLowerBound: total >= 1000 || stage === "title", ms };
    const seen = new Set(all.map((r) => r.id));
    const any = (await run(orQ, q.limit * 2, 0)).filter((r) => !seen.has(r.id)).slice(0, q.limit - all.length);
    const minAll = all.length ? Math.min(...all.map((r) => r.rank)) : Infinity;
    const maxAny = Math.max(1e-9, ...any.map((r) => r.rank));
    const some = any.map((r) => ({ ...r, rank: Number.isFinite(minAll) ? (r.rank / maxAny) * minAll * 0.5 : r.rank }));
    return { rows: [...all, ...some], total: total + some.length, totalIsLowerBound: true, ms: { ...ms, anyTerm: Date.now() - t1 - ms.count } };
  }

  async matchObservations(snapshotId: number, terms: string[], categories: number[], limit: number): Promise<MetadataField[]> {
    const params: unknown[] = [snapshotId, terms.map((t) => `%${t}%`), categories.length ? categories : [0], limit];
    return (await this.q(
      `SELECT * FROM observations WHERE snapshot_id = $1 AND NOT masked AND category NOT IN (20, 22)
         AND (value_text ILIKE ANY($2::text[]) OR category = ANY($3::smallint[]))
       ORDER BY (category = ANY($3::smallint[])) DESC, id LIMIT $4`,
      params,
    )).rows.map(rowToField);
  }

  async documentTexts(ids: number[]): Promise<Map<number, StoredText>> {
    const out = new Map<number, StoredText>();
    if (!ids.length) return out;
    const rows = (await this.q<{ resource_id: string; title: string | null; description: string | null; body: string | null; url: string | null }>(`SELECT resource_id, title, description, body, url FROM corpus_docs WHERE resource_id = ANY($1::bigint[])`, [ids])).rows;
    for (const r of rows) out.set(Number(r.resource_id), { resourceId: Number(r.resource_id), url: r.url ?? "", title: r.title ?? "", description: r.description ?? "", body: r.body ?? "" });
    return out;
  }

  async recentIndexedIds(limit: number): Promise<number[]> {
    return (await this.q<{ id: string }>(`SELECT id FROM resources WHERE state = 'indexed' AND duplicate_of IS NULL ORDER BY indexed_at DESC NULLS LAST, id DESC LIMIT $1`, [limit])).rows.map((r) => Number(r.id));
  }

  async categoryCounts(snapshotId: number) {
    return (await this.q<{ category: number; n: string }>(`SELECT category, COUNT(*) n FROM observations WHERE snapshot_id = $1 GROUP BY category`, [snapshotId])).rows.map((r) => ({ category: Number(r.category), n: Number(r.n) }));
  }

  async linkedFrom(resourceId: number): Promise<LinkedResource[]> {
    return (await this.q<LinkedResource>(`SELECT rel.type, rel.purpose, rel.scope, t.id, t.url, t.title, t.kind, t.state FROM relationships rel JOIN resources t ON t.id = rel.target_id
      WHERE rel.source_id = $1 AND (rel.purpose LIKE 'supporting:%' OR rel.purpose IN ('artifact','contained')) ORDER BY (t.state = 'indexed') DESC, rel.id LIMIT 20`, [resourceId])).rows.map((r) => ({ ...r, id: Number(r.id) }));
  }

  async linkedTo(resourceId: number): Promise<LinkedResource[]> {
    return (await this.q<LinkedResource>(`SELECT rel.type, rel.purpose, rel.scope, s.id, s.url, s.title, s.kind, s.state FROM relationships rel JOIN resources s ON s.id = rel.source_id WHERE rel.target_id = $1 ORDER BY rel.id LIMIT 10`, [resourceId])).rows.map((r) => ({ ...r, id: Number(r.id) }));
  }
}

/** Open the configured corpus: Postgres when DATABASE_URL is set, otherwise SQLite on DATA_DIR. */
export async function openCorpus(opts: { databaseUrl?: string | null; sqlitePath?: string } = {}): Promise<Corpus> {
  const url = opts.databaseUrl === undefined ? process.env.DATABASE_URL : opts.databaseUrl;
  if (url) return PgCorpus.connect(url);
  const { SqliteCorpus } = await import("./store.js");
  const { join } = await import("node:path");
  return new SqliteCorpus(opts.sqlitePath ?? join(process.env.DATA_DIR ?? "./data", "corpus.db"));
}
