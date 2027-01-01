# Aureon metadata catalog

Source lists: 84 roots (sources, databases, signals, crawlers, categories, experimental models) and a 7,392-node template tree.

The tree is a design scaffold: the same seven questions asked of every branch. It adds no data by itself.
`src/metaintel/bindings.ts` states, per root, what actually runs and where it falls short.

## Layers
| level | what | where |
|---|---|---|
| 0-1 | fetch and extract | crawler, extractors (`metaintel` adds header and file formats) |
| 2 | connect | existing relationships, `compute:pageRank` |
| 3 | measure change | `analysis.changes`, `survival` |
| 4 | derive | entropy, divergence, similarity |
| 5 | detect patterns | change points, cross-series follow rates |
| 6 | competing hypotheses | each surviving relationship carries alternatives and a disproof condition |
| 7 | test predictions | `analysis.backtest`, Brier score |
| 8 | new relationships | candidates only: shuffled-null p-value plus Benjamini-Hochberg. Confirming one needs new data |

## API
- `GET /api/v2/meta/catalog`, `GET /api/v2/meta/catalog/:id` (ids go to depth 8)
- `GET /api/v2/meta/sources`, `GET /api/v2/meta/sources/:name?q=` (30 lookups per minute per process)
- `POST /api/v2/meta/analyze`, `POST /api/v2/meta/compute`
- `GET /api/v2/meta/resources/:id/analysis`

History analysis needs `SNAPSHOTS_PER_RESOURCE` above its default of 1.
Connectors are tested against fixtures, not against the live services.

## History and automatic analysis
The crawler writes each inspected page to `metaintel_obs` (SQLite file in `DATA_DIR`, or Postgres when
`DATABASE_URL` is set), so history no longer depends on `SNAPSHOTS_PER_RESOURCE`.

- `GET /api/v2/meta/report?subject=<url | domain:name>`: changes, drift, disappearance, reconstruction
- `GET /api/v2/meta/patterns`: template families, shared dependencies, centrality, propagation
- `POST /api/v2/meta/verify/rekor`: signature check against an artifact

| setting | effect |
|---|---|
| `METAINTEL_LOOKUPS=on` | fetch same-origin favicon, manifest and source map (robots respected); daily DNS, certificate and archive lookups per domain |
| `METAINTEL_HISTORY` | observations kept per subject and key (default 200) |
| `PASSIVE_DNS_URL`, `PASSIVE_DNS_TOKEN` | your passive DNS provider, URL containing `{q}` |

## The last twelve
- `GET /api/v2/meta/passive-dns?name=host`: addresses this system has itself connected to or looked up.
- Browser accessibility trees need `RENDER_JS=on`, `METAINTEL_LOOKUPS=on` and an installed Chromium.
- Word meaning is learned from neighbouring words in the crawled text; no external model. Thin until the corpus is large.
- All 84 roots have running code. Read each binding's `limit` before relying on a result.
