export interface HostStats { pages: number; enqueued: number }
export const HOST_STATS_BATCH_SIZE = 200;

/** Bound parameter count and deduplicate host lookups. */
export function* hostBatches(hosts: readonly string[]): Generator<string[]> {
  const unique = [...new Set(hosts)];
  for (let i = 0; i < unique.length; i += HOST_STATS_BATCH_SIZE) yield unique.slice(i, i + HOST_STATS_BATCH_SIZE);
}

/** Missing rows are new hosts, not unknown/unqueried hosts. */
export function mergeHostStats(out: Map<string, HostStats>, requested: readonly string[], rows: readonly (HostStats & { host: string })[]): void {
  for (const h of requested) out.set(h, { pages: 0, enqueued: 0 });
  for (const { host, pages, enqueued } of rows) if (out.has(host)) out.set(host, { pages: Number(pages), enqueued: Number(enqueued) });
}
