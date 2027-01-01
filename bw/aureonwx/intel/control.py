"""11/24/25/39/45/51/59-61/65/141/142/147: scheduling, recovery, enrichment and ontology."""
from __future__ import annotations
import heapq, itertools, math, time
from ..schema import REGISTRY

class Scheduler:
    """priority queue with retries, backoff and a circuit breaker per adapter."""
    def __init__(self, clock=time.monotonic, max_retries=3, breaker=5, cooldown=60.0):
        self.clock, self.max_retries, self.breaker, self.cooldown = clock, max_retries, breaker, cooldown
        self.queue, self.seq, self.failures, self.tripped, self.dead = [], itertools.count(), {}, {}, []
        self.last_error = {}

    def add(self, adapter, fn, priority=0.0, due=None, every=0.0, attempt=0):
        job = {"adapter": adapter, "fn": fn, "priority": priority, "every": every, "attempt": attempt}
        heapq.heappush(self.queue, (self.clock() if due is None else due, -priority, next(self.seq), job))

    def run_due(self):
        results, now, ready = [], self.clock(), []
        while self.queue and self.queue[0][0] <= now:
            ready.append(heapq.heappop(self.queue))
        for _, _, _, job in sorted(ready, key=lambda r: (r[1], r[2])):
            name = job["adapter"]
            if self.tripped.get(name, 0) > now:
                self.add(name, job["fn"], job["priority"], self.tripped[name], job["every"], job["attempt"])
                continue
            try:
                results.append((name, job["fn"]()))
                self.failures[name] = 0
                if job["every"]:
                    self.add(name, job["fn"], job["priority"], now + job["every"], job["every"])
            except Exception as exc:                       # 65: one fault never stops the others
                self.failures[name] = self.failures.get(name, 0) + 1
                self.last_error[name] = str(exc)
                if self.failures[name] >= self.breaker:
                    self.tripped[name] = now + self.cooldown
                if job["attempt"] < self.max_retries:
                    self.add(name, job["fn"], job["priority"], now + 2 ** job["attempt"], job["every"], job["attempt"] + 1)
                else:
                    self.dead.append((name, str(exc)))
                    if job["every"]:
                        self.add(name, job["fn"], job["priority"], now + self.cooldown, job["every"])
        return results

def information_gain(channels, now):                      # 59 / theory 6
    """channels: {ch: {"last": ts, "seen": n, "changes": k}} -> ch ranked by expected news."""
    def value(c):
        rate = (c["changes"] + 1) / (c["seen"] + 2)          # laplace-smoothed change probability
        staleness = 1 - math.exp(-(now - c["last"]) / 60)
        entropy = -(rate * math.log2(rate) + (1 - rate) * math.log2(1 - rate))
        return staleness * (entropy + 0.05)
    return sorted(channels, key=lambda ch: -value(channels[ch]))

def duty_cycle(current, novelty, battery=1.0, cpu=0.0, lo=0.05, hi=0.9):   # 24 / 60
    target = lo + (hi - lo) * max(0.0, min(1.0, novelty))
    if battery < 0.2:
        target = min(target, 0.15)
    if cpu > 0.8:
        target *= 0.5
    return round(max(lo, min(hi, current + 0.5 * (target - current))), 4)

def sampling_weights(dwell_seconds):                      # 61
    """correct for channels listened to longer: weight = mean dwell / this dwell."""
    positive = {k: v for k, v in dwell_seconds.items() if v > 0}
    mean = sum(positive.values()) / len(positive) if positive else 0
    return {k: mean / v for k, v in positive.items()}

def corrected_counts(counts, dwell_seconds):
    w = sampling_weights(dwell_seconds)
    return {k: v * w[k] for k, v in counts.items() if k in w}

class Frontier:                                           # 45 / 51 / 147
    """bounded recursive enrichment: depth, item budget, no repeats, stop on low value."""
    def __init__(self, allowed, max_depth=3, budget=100, min_value=0.1):
        self.allowed, self.max_depth, self.budget, self.min_value = allowed, max_depth, budget, min_value

    def explore(self, seeds, expand):
        """expand(item) -> [(child, value)]. only items passing allowed() are ever expanded."""
        seen, out, heap, order = set(), [], [], itertools.count()
        for s in seeds:
            heapq.heappush(heap, (-1.0, next(order), s, 0))
        reason = "frontier exhausted"
        while heap:
            neg, _, item, depth = heapq.heappop(heap)
            if item in seen or not self.allowed(item):
                continue
            if -neg < self.min_value:
                reason = "remaining items below value threshold"; break
            if len(out) >= self.budget:
                reason = "budget reached"; break
            seen.add(item); out.append((item, depth))
            if depth < self.max_depth:
                for child, value in expand(item):
                    heapq.heappush(heap, (-value, next(order), child, depth + 1))
        return {"visited": out, "stopped": reason}

def expand_tree(value, path="", depth=0, max_depth=8, max_nodes=1000):    # 39 / 141
    """flatten nested metadata into typed paths, bounded."""
    out = []
    def walk(v, p, d):
        if len(out) >= max_nodes:
            return
        if isinstance(v, dict) and d < max_depth:
            for k in sorted(v):
                walk(v[k], f"{p}.{k}" if p else str(k), d + 1)
        elif isinstance(v, list) and d < max_depth:
            for i, x in enumerate(v):
                walk(x, f"{p}[{i}]", d + 1)
        else:
            out.append((p, type(v).__name__, v))
    walk(value, path, depth)
    return out

# 142 / theory 16: one concept, many protocol fields
ONTOLOGY = {"signal_strength": ["radio.rssi", "link.signal"], "device_name": ["adv.name"],
            "network_name": ["net.ssid"], "stable_identifier": ["net.bssid", "cap.mld"],
            "transmit_power": ["radio.tx_power", "adv.tx_power"], "firmware": ["x.firmware"],
            "advertised_features": ["cap.phy", "adv.services", "cap.class_of_device"]}

def concept_of(name):
    return next((c for c, names in ONTOLOGY.items() if name in names), None)

def concept_value(o, concept):
    return next((o.get(n) for n in ONTOLOGY[concept] if n in o.fields), None)

def field_phylogeny(observations):                        # 25 / theory 13
    """first and last time each field appeared, per protocol."""
    out = {}
    for o in observations:
        for n in o.fields:
            lo, hi, c = out.get((o.protocol, n), (o.ts, o.ts, 0))
            out[(o.protocol, n)] = (min(lo, o.ts), max(hi, o.ts), c + 1)
    return {k: {"first": v[0], "last": v[1], "count": v[2]} for k, v in out.items()}
