# Value-per-cost shadow scheduler v1

Enable explicitly with `CRAWL_SHADOW_VALUE_SCORING=1` on a crawler. Disabled by default. The live scheduler, gap boosts, queue selection and source permissions remain unchanged. For already-admitted discovery candidates, the crawler computes a hypothetical replacement for the existing learned adjustment, preserving the base and gap priorities. One aggregate `value_score_shadow` event per nonempty discovery operation compares top-ten baseline and alternative candidates. It contains no candidate URLs, evidence payloads or identities. Telemetry failure is non-fatal.

## Signals and limitations

Existing cumulative pattern counters supply fields, observed categories, index outcomes, failures and elapsed wall time. A sample-size prior and 30-day measurement-recency half-life shrink uncertain estimates; a bounded exploration bonus remains for sparse patterns. A time-based proxy penalizes high-cost high-yield patterns and failures. The timestamp measures the age of the last observation, not resource freshness or the age distribution of all historical samples.

Index outcomes are not independent verification; fields/categories can include duplicate or low-quality evidence. CPU, peak memory, bytes, monetary cost, verified fact yield and quality are explicitly unknown. Predicted categories per second are model proxies, not actual throughput or verified-fact improvements. Prior values/weights are provisional engineering assumptions, to be calibrated using bounded, source-permitted traces.

## Evaluation plan

1. Start with synthetic fixtures covering busy, slow, failing, unseen and stale patterns. Check finite bounded scores, deterministic ranks and prior behavior.
2. Use only authorized, policy-filtered discovery traces with observed outcome, wall time and evidence validity labels. Replay baseline and hypothetical scoring with the same host limits, robots checks, revisit budgets and source eligibility; account for unobserved outcomes rather than treating them as negative or successful.
3. Compare unique independently verified evidence per resource-hour, category coverage, policy violations, starvation, freshness and throughput, with confidence intervals. Segment by format, host size and source family. Shadow overlap and proxy yield alone are not grounds for activating a scheduler.
4. Do not switch live scheduling without offline replay, resource and policy checks, quality calibration and the release gate. No external source requests are made by shadow scoring itself.
