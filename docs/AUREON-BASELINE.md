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
