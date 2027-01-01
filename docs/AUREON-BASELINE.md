# Aureon development baseline and acceptance ledger

This development branch implements the authorized Omnispider expansion incrementally. Main is the release branch; do not merge until the agreed backlog release gate passes. This ledger does not certify the full roadmap.

## Initial source reference
- Base main commit: `43185eb2352f39107e75b3213fe39f4f8d9828d3`
- Backlog: 67 parent tasks, 407 microtasks. Scope: public/authorized data, existing safety and privacy boundaries.
- Local runtime: Node 22.17.0. Git HTTPS clone could not resolve github.com; connected GitHub APIs work. Full dependency installation and backend suite were not performed locally.

## Measured initial characterization
- The original corpus query function used NFKD then removed non-letter/non-number marks. Example: हिमालय में बर्फबारी became लय, बर, फब.
- The replacement helper preserves NFC terms and Unicode combining marks; PostgreSQL prefix-query construction preserves the same marks under a restricted character whitelist.
- Direct Node test harness executed 15 test cases for the helper (Hindi, Bengali, Tamil, Arabic, accented Latin, Japanese, Chinese, Korean, English, compounds, canonical equivalence, bounds and operator sanitization); 15 passed. This was not a full Vitest run.
- Q01 remains partial: language-aware index configurations, CJK segmentation at both index and query time, and actual language-stratified retrieval recall still require validation. Preserving the query is not proof that existing SQLite or PostgreSQL tokenizers index every script correctly.

## F01 benchmark protocol
Record exact commit, platform, CPU, RAM, database version, configured limits, enabled extractors, fixture manifest, seed, corpus size and network conditions. Run the full build and tests against SQLite and Postgres and keep failures/skips separate. Run the existing search benchmark on fixed 20k-document fixture corpus before comparable 100k/1m stages as resources permit. Compare cold and warm workloads with request distributions and concurrency held constant; collect throughput, p50/p95/p99, errors and ranked relevance. For crawler traces, measure unique attributable observations, duplicates, fetch bytes, wall/CPU time, RSS and external memory, queue age, freshness and cost per unique verified observation. Record source and format strata, consent/rights policies, exact test inputs and applicability. Do not claim unmeasured gains.

## Initial status
- F01: source/config inventory and initial fixture protocol started; whole-system baseline not yet run.
- Q01: Unicode-preserving query generation and regression fixtures implemented; full backend and multilingual retrieval verification pending.
- F02/F03/F04 and remaining backlog: pending.
- Main is unchanged. All changes remain isolated on the development branch.

## Wave 2 — F03 pre-fetch admission (partial)
- Added process-wide non-blocking byte reservations before the persistent resource lease, with idempotent release after processing and release of unused grants or grants when leasing fails. Default decoded cap 20 MiB; each resource reserves 2x cap against a 160 MiB process-wide pool. This estimates the capacity needed for accumulated chunks plus buffer concatenation, not a guarantee of total memory usage.
- Existing heap hysteresis and separate large-body parser slots remain. Status adds measured process RSS, external and array-buffer bytes, constrained-memory limit when available, and reservation counters.
- Added byte-budget unit fixtures and SQLite crawler admission/cleanup regression fixture. Direct Node 22 tests passed three byte-budget cases and a separate process-level guard script (reservation exhaustion/cleanup, telemetry, hysteresis, parser slots). SQLite/Postgres crawler integration is not locally verified due inaccessible clone/dependency network. Other memory tasks (encoded cap, spool, isolated parsers, render/subresource/bootstrap budgets and full RSS stress benchmark) remain pending.
- Initial draft CI run [53085491023](https://github.com/shep95/web-crawlers/actions/runs/53085491023) concluded failure; job exposed no steps and logs returned 404 BlobNotFound, so no verified root cause. Direct local Git still failed DNS. Do not mark F01, F03 or Q01 complete.

## Wave 3 — F04 redirect policy (partial)
- A caller-supplied redirect authorization hook now runs after static destination validation and before each redirected resource request (including same origin, different path). The default crawler checks its URL and robots policies; on-demand URL analysis checks robots before following. Robots retrieval does not recursively use the content policy hook. Known denial does not fetch the redirected content and is recorded as restricted for the crawler, or 451 for on-demand analysis.
- The existing post-fetch check remains a fallback for injected/custom retrieval adapters; the production/default path is now guarded before contact. Unknown/unreachable robots policy, browser subresources, cross-origin header handling and full source-contract auditing remain separate work; this change does not claim F04 complete.
- Added three real-transport Vitest regression scenarios. Executed five scenarios directly against the redirect loop with a simulated in-memory transport (allow each hop, denial before request, manual redirects, invalid scheme before callback, callback failure); five passed. Actual undici and pipeline integration tests remain pending because dependencies cannot be installed locally.
- Second draft CI run [53085795061](https://github.com/shep95/web-crawlers/actions/runs/53085795061) also concluded failure with no exposed steps and logs returning 404 BlobNotFound. No verified failure cause; do not treat either CI run as a passing test suite.

## Wave 4 — F02 atomic acquisition (partial)
- PostgreSQL host claim, resource lease, and corresponding audit transition now execute within one transaction on a single connection; candidate host politeness, other unexpired active resource leases, due date, host identity, state and profile are checked again before claiming. Ineligible resource or failed audit insertion rolls back the provisional host claim instead of clearing a potentially unrelated lease. Already successful claims in a batch are returned if a later candidate fails. SQLite uses an immediate transaction for candidate selection and claim writes.
- Four direct Node transaction-control scenarios passed against a simulated connection (commit, rejected candidate, failed audit, failed commit). Added a real PostgreSQL fixture that forces the audit insertion to fail and asserts both claims roll back, then asserts reacquisition. It is not executed locally because the PostgreSQL driver/database test environment and package network are unavailable. No claim that cross-replica or real SQLite tests passed.
- F02 remains partial: resource/host ownership fencing across subsequent mutations, renewal/heartbeat, atomic finalization, snapshot idempotence and stale-worker tests are still pending. The claim transaction does not prevent an expired worker from continuing to process.
- Third draft CI run [53086012892](https://github.com/shep95/web-crawlers/actions/runs/53086012892) again failed without exposed steps and returned 404 BlobNotFound for logs. Build and full integration verification remain unavailable; do not merge.

## Wave 5 — F02 snapshot publication fence (partial)
- Both production stores check the resource's current claim generation (attempt counter), active leased state and unexpired deadline inside the snapshot write transaction. SQLite uses an immediate write transaction; PostgreSQL locks the resource row before checking. The crawler passes its original attempt and current clock to both normal snapshot paths. A rejected obsolete claim stops without calling finish or releasing its host.
- Direct Node 22 tests passed nine scenarios using a small transactional node:sqlite fixture and the exact guard logic. This is not the production better-sqlite3 or PostgreSQL integration. Added real backend fixtures for expiry/reclaim/rejection and snapshot count preservation, not run locally.
- This is a narrow safeguard, not complete lease fencing: intermediate lifecycle updates, host results, finish/facets, virtual archive child writes, renewal and atomic finalization remain unresolved. Unfenced calls remain compatible for existing non-lease producers. Do not mark F02 complete.
- Fourth draft CI run [53086320239](https://github.com/shep95/web-crawlers/actions/runs/53086320239) again failed without exposed steps; logs unavailable. Local Git still fails DNS and required production dependencies are absent. Main remains unchanged; release gate has not passed.

## Wave 6 — F02 renewal checkpoints (partial)
- Added renewable claims in both stores. Renewal requires an unexpired active generation; the deadline cannot shorten or revive a claim. SQLite renews under an immediate transaction; PostgreSQL locks host then resource in the same order as acquisition, verifies both share the same deadline, and updates both atomically. This is not a host-owner schema migration.
- The crawler checks the known deadline at robots/retrieval/parsing/rendering and snapshot boundaries, renewing only within one minute of expiry for the existing five-minute lease duration. If renewal reports an obsolete claim, processing returns without finalizing. A single operation that stalls for longer than the remaining lease can still expire; independent timed heartbeats, cancellation, fencing all mutations and atomic finalization remain pending.
- Ten direct scenarios passed using Node 22, the exact renewal calculation and a small transactional node:sqlite fixture (extension, non-shortening, mismatched host, replaced/expired generation, invalid duration, unchanged storage and margin boundaries). Real SQLite/Postgres validation fixtures added for recovery/reacquisition and sibling isolation; not executed.
- Fifth draft CI run [53086587115](https://github.com/shep95/web-crawlers/actions/runs/53086587115) failed with no exposed job steps; log endpoint again returned 404 BlobNotFound. Build and actual database verification still unavailable. F02 and release gate remain incomplete.
