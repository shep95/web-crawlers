/** A soft deadline that closes writes even if an extractor ignores cancellation.
 * Synchronous CPU work cannot be preempted here; process/worker isolation is separate.
 */
export function extractionGate(timeoutMs: number, label: string, now = () => performance.now()) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("invalid extractor timeout");
  const deadline = now() + timeoutMs;
  const controller = new AbortController();
  const timeout = new Error(`${label} timed out after ${timeoutMs}ms`);
  let open = true;

  const writable = () => open && now() < deadline;
  function expire() {
    open = false;
    controller.abort(timeout);
  }

  async function run<T>(fn: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        Promise.resolve().then(fn),
        new Promise<never>((_, reject) => { timer = setTimeout(() => { expire(); reject(timeout); }, Math.max(0, deadline - now())); }),
      ]);
      if (!writable()) { expire(); throw timeout; }
      return result;
    } catch (err) {
      if (!controller.signal.aborted) controller.abort(err);
      throw err;
    } finally {
      open = false;
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return { run, writable, signal: controller.signal };
}

/** Preserve shared Map reads, but prevent late set/delete/clear operations. */
export function guardedShared<K, V>(shared: Map<K, V>, writable: () => boolean): Map<K, V> {
  let facade: Map<K, V>;
  facade = new Proxy(shared, {
    get(target, key) {
      if (key === "valueOf") return () => facade;
      if (key === "set") return (k: K, v: V) => { if (writable()) target.set(k, v); return facade; };
      if (key === "delete") return (k: K) => writable() && target.delete(k);
      if (key === "clear") return () => { if (writable()) target.clear(); };
      // Do not expose the underlying writable Map as the callback's third argument.
      if (key === "forEach") return (fn: (v: V, k: K, map: Map<K, V>) => void, thisArg?: unknown) =>
        target.forEach((v, k) => fn.call(thisArg, v, k, facade));
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return facade;
}
