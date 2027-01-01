"""6/8/9/15/17/18/20-22/27-29/52-58/62/66/84/101: signal, coverage, causal and predictive engines."""
from __future__ import annotations
import hashlib, math, random, statistics
from ..schema import canonical

def stats(values):                                                     # 6
    v = sorted(values)
    if not v:
        return {"n": 0}
    q = lambda p: v[min(len(v) - 1, int(p * (len(v) - 1) + 0.5))]
    return {"n": len(v), "mean": statistics.fmean(v), "std": statistics.pstdev(v), "min": v[0],
            "p10": q(0.1), "median": q(0.5), "p90": q(0.9), "max": v[-1]}

def channel_load(observations):
    out = {}
    for o in observations:
        ch = o.get("radio.channel")
        if ch is None:
            continue
        c = out.setdefault((o.get("radio.band", "2.4"), ch), {"frames": 0, "retries": 0, "subjects": set(), "rssi": []})
        n = getattr(o, "count", 1)
        c["frames"] += n; c["retries"] += n * bool(o.get("frame.retry")); c["subjects"].add(o.subject)
        if o.get("radio.rssi") is not None:
            c["rssi"].append(o.get("radio.rssi"))
    return {k: {"frames": c["frames"], "subjects": len(c["subjects"]), "retry_rate": c["retries"] / c["frames"],
                "rssi": stats(c["rssi"])} for k, c in out.items()}

def overlap(band, a, b):
    """spectral overlap weight between two 20 MHz channels."""
    if band == "2.4":
        return max(0.0, 1 - abs(a - b) / 5)
    return 1.0 if a == b else 0.0

def interference_hypotheses(metrics):                                  # 17 / 54
    """metrics: noise_dbm, retry_rate, neighbors, occupancy, rssi_dbm. returns ranked, testable hypotheses."""
    noise, retry = metrics.get("noise_dbm", -95), metrics.get("retry_rate", 0.0)
    nb, occ, rssi = metrics.get("neighbors", 0), metrics.get("occupancy", 0.0), metrics.get("rssi_dbm", -55)
    clip = lambda x: max(0.0, min(1.0, x))
    h = [("non_wifi_interference", clip((noise + 90) / 15) * clip(0.4 + occ),
          "capture spectrum with an sdr: energy with no decodable frames"),
         ("co_channel_contention", clip(nb / 8) * clip(0.3 + retry * 2), "move to a quieter channel and re-measure retries"),
         ("weak_signal", clip((-rssi - 65) / 20), "measure again next to the access point"),
         ("hidden_node", clip(retry * 3) * clip(1 - nb / 8) * clip((rssi + 80) / 30), "enable rts/cts and compare retries")]
    return [{"cause": n, "score": round(s, 3), "test": t, "layer": "inferred"}
            for n, s, t in sorted(h, key=lambda x: -x[1]) if s > 0.05]

def causal_test(samples, cause, effect, confounder=None, trials=2000, seed=1):    # 20 / 55
    """samples: dicts. permutation test of effect between cause true/false, within confounder strata."""
    strata = {}
    for s in samples:
        strata.setdefault(s.get(confounder) if confounder else None, []).append((bool(s[cause]), float(s[effect])))
    def diff(groups):
        total, weight = 0.0, 0
        for g in groups:
            on, off = [e for c, e in g if c], [e for c, e in g if not c]
            if on and off:
                total += (statistics.fmean(on) - statistics.fmean(off)) * len(g); weight += len(g)
        return total / weight if weight else None
    observed = diff(strata.values())
    if observed is None:
        return {"verdict": "untestable", "reason": "cause never varies inside any stratum"}
    rng, hits = random.Random(seed), 0
    for _ in range(trials):
        shuffled = []
        for g in strata.values():
            labels = [c for c, _ in g]; rng.shuffle(labels)
            shuffled.append([(l, e) for l, (_, e) in zip(labels, g)])
        d = diff(shuffled)
        hits += d is not None and abs(d) >= abs(observed) - 1e-12
    p = (hits + 1) / (trials + 1)
    return {"effect_difference": observed, "p_value": p, "verdict": "associated" if p < 0.05 else "not supported",
            "note": "observational data: an association is not proof of cause"}

def correlate_events(events, window=5.0, min_count=3):                 # 18
    """events: [(ts, name)] -> how often b follows a, compared with chance."""
    events = sorted(events)
    if not events:
        return []
    span = max(events[-1][0] - events[0][0], window)
    names, out = sorted({n for _, n in events}), []
    times = {n: [t for t, x in events if x == n] for n in names}
    for a in names:
        for b in names:
            if a == b:
                continue
            hits = sum(any(0 < tb - ta <= window for tb in times[b]) for ta in times[a])
            chance = 1 - math.exp(-len(times[b]) / span * window)
            if hits >= min_count and hits / len(times[a]) > chance:
                out.append({"first": a, "then": b, "support": hits, "rate": hits / len(times[a]),
                            "lift": hits / len(times[a]) / max(chance, 1e-9)})
    return sorted(out, key=lambda r: -r["lift"])

def cusum(series, drift=0.5, threshold=6.0, warmup=10):                # 53
    """indices where the mean shifts. re-learns the regime after each alarm."""
    alarms, start = [], 0
    while len(series) - start > warmup:
        base = series[start:start + warmup]
        mu, sd = statistics.fmean(base), statistics.pstdev(base) or 1.0
        hi = lo = 0.0
        for i in range(start + warmup, len(series)):
            z = (series[i] - mu) / sd
            hi, lo = max(0.0, hi + z - drift), max(0.0, lo - z - drift)
            if hi > threshold or lo > threshold:
                alarms.append(i); start = i
                break
        else:
            break
    return alarms

def haar(series, levels=4):                                            # 52
    """multi-scale energy: which time scale carries the variation."""
    data, out = list(series), []
    for level in range(1, levels + 1):
        if len(data) < 2:
            break
        pairs = [(data[i], data[i + 1]) for i in range(0, len(data) - 1, 2)]
        detail = [(a - b) / math.sqrt(2) for a, b in pairs]
        data = [(a + b) / math.sqrt(2) for a, b in pairs]
        out.append({"scale": 2 ** level, "energy": sum(d * d for d in detail) / len(detail)})
    return out

class Holt:                                                            # 8
    def __init__(self, alpha=0.4, beta=0.2):
        self.alpha, self.beta, self.level, self.slope, self.errors = alpha, beta, None, 0.0, []

    def update(self, y):
        if self.level is None:
            self.level = y
            return
        pred = self.level + self.slope
        self.errors.append(y - pred)
        level = self.alpha * y + (1 - self.alpha) * pred
        self.slope = self.beta * (level - self.level) + (1 - self.beta) * self.slope
        self.level = level

    def forecast(self, steps=1):
        if self.level is None:
            raise ValueError("no data")
        mid = self.level + steps * self.slope
        sd = math.sqrt(sum(e * e for e in self.errors) / len(self.errors)) if self.errors else float("inf")
        return {"mean": mid, "low": mid - 1.96 * sd * math.sqrt(steps), "high": mid + 1.96 * sd * math.sqrt(steps)}

def backtest(series, warmup=5, **kw):                                  # 28 / 58
    """one step ahead, compared against simply repeating the last value."""
    m, err, naive = Holt(**kw), [], []
    for i, y in enumerate(series):
        if i >= warmup:
            err.append(abs(m.forecast()["mean"] - y)); naive.append(abs(series[i - 1] - y))
        m.update(y)
    if not err:
        return {"verdict": "insufficient data"}
    mae, base = statistics.fmean(err), statistics.fmean(naive)
    half = len(err) // 2
    drifting = half >= 3 and statistics.fmean(err[half:]) > 2 * statistics.fmean(err[:half]) + 1e-9
    return {"mae": mae, "naive_mae": base, "useful": mae < base, "drift": drifting}

def fit_path_loss(points):                                             # 9
    """points: [(distance_m, rssi_dbm)] -> log-distance model rssi = p0 - 10 n log10(d)."""
    if len(points) < 3 or any(d <= 0 for d, _ in points):
        raise ValueError("need 3+ measured points with positive distance")
    xs = [-10 * math.log10(d) for d, _ in points]; ys = [r for _, r in points]
    mx, my = statistics.fmean(xs), statistics.fmean(ys)
    sxx = sum((x - mx) ** 2 for x in xs)
    if not sxx:
        raise ValueError("points must be at different distances")
    n = sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / sxx
    p0 = my - n * mx
    sigma = math.sqrt(sum((y - p0 - n * x) ** 2 for x, y in zip(xs, ys)) / (len(points) - 2))
    return {"p0": p0, "n": n, "sigma": sigma, "range_m": (min(d for d, _ in points), max(d for d, _ in points))}

def coverage(model, distance, need=-67.0):                             # 56
    mean = model["p0"] - 10 * model["n"] * math.log10(max(distance, 0.1))
    sd = max(model["sigma"], 1.0)
    p = 0.5 * (1 + math.erf((mean - need) / (sd * math.sqrt(2))))
    lo, hi = model["range_m"]
    return {"rssi": mean, "sigma": sd, "p_covered": p, "extrapolated": not lo <= distance <= hi}

def coverage_gaps(grid, aps, model, need=-67.0, min_p=0.8):
    """grid: [(x,y)], aps: [(x,y)] -> cells unlikely to be covered."""
    out = []
    for cell in grid:
        best = max((coverage(model, math.dist(cell, a), need)["p_covered"] for a in aps), default=0.0)
        if best < min_p:
            out.append({"cell": cell, "p_covered": best})
    return out

def plan_channels(my_aps, neighbors, channels=(1, 6, 11), band="2.4"):  # 27 / 57
    """simulation only: nothing is reconfigured. neighbors: [(channel, rssi)]."""
    def cost(ch, chosen):
        ext = sum(overlap(band, ch, c) * 10 ** ((r + 90) / 20) for c, r in neighbors)
        return ext + sum(overlap(band, ch, c) * 20 for c in chosen)
    plan = {}
    for ap in my_aps:
        plan[ap] = min(channels, key=lambda ch: cost(ch, plan.values()))
    return {"plan": plan, "cost": {ap: cost(ch, [c for a, c in plan.items() if a != ap]) for ap, ch in plan.items()},
            "layer": "hypothetical"}

def counterfactual(model, distance, tx_delta_db=0.0, need=-67.0):
    changed = {**model, "p0": model["p0"] + tx_delta_db}
    return {"before": coverage(model, distance, need), "after": coverage(changed, distance, need), "layer": "hypothetical"}

def fuse(readings):                                                    # 21 / 22 / 84
    """readings: [(value, std)] -> inverse-variance estimate, uncertainty and agreement check."""
    if not readings or any(s <= 0 for _, s in readings):
        raise ValueError("each reading needs a positive standard deviation")
    w = [1 / s ** 2 for _, s in readings]
    mean = sum(wi * v for wi, (v, _) in zip(w, readings)) / sum(w)
    chi = sum(((v - mean) / s) ** 2 for v, s in readings) / max(len(readings) - 1, 1)
    std = math.sqrt(1 / sum(w)) * max(1.0, math.sqrt(chi))
    return {"value": mean, "std": std, "consistent": chi < 4}

def propagate(fn, inputs, eps=1e-5):                                   # theory 17
    """first-order uncertainty through fn. inputs: [(value, std)]."""
    vals = [v for v, _ in inputs]
    var = 0.0
    for i, (v, s) in enumerate(inputs):
        up, dn = list(vals), list(vals)
        up[i], dn[i] = v + eps, v - eps
        var += ((fn(*up) - fn(*dn)) / (2 * eps) * s) ** 2
    return fn(*vals), math.sqrt(var)

def clock_fit(pairs):                                                  # 62
    """pairs: [(sensor_time, reference_time)] of shared events -> offset and drift."""
    if len(pairs) < 2:
        raise ValueError("need two shared events")
    mx, my = statistics.fmean(p[0] for p in pairs), statistics.fmean(p[1] for p in pairs)
    sxx = sum((x - mx) ** 2 for x, _ in pairs)
    rate = sum((x - mx) * (y - my) for x, y in pairs) / sxx if sxx else 1.0
    offset = my - rate * mx
    resid = max(abs(rate * x + offset - y) for x, y in pairs)
    return {"rate": rate, "offset": offset, "max_residual": resid, "to_reference": lambda t: rate * t + offset}

FAMILIES = (("matter", lambda o: o.protocol == "matter" or "x.matter_vendor" in o.fields),
            ("beacon_tag", lambda o: o.protocol == "ble" and o.get("adv.connectable") is False and o.get("adv.company") is not None),
            ("wifi7", lambda o: "EHT" in o.get("cap.phy", [])), ("wifi6", lambda o: "HE" in o.get("cap.phy", [])),
            ("wifi5", lambda o: "VHT" in o.get("cap.phy", [])), ("wifi4", lambda o: "HT" in o.get("cap.phy", [])),
            ("ble_extended", lambda o: o.kind in ("extended", "periodic")),
            ("audio", lambda o: (o.get("cap.class_of_device", 0) >> 8 & 0x1F) == 4))

def families(o):                                                       # 15
    """protocol and capability families only, never a device or person identity."""
    return [name for name, test in FAMILIES if test(o)]

def environment_signature(observations, k=3):                          # 66
    """aggregate distribution with rare cells suppressed; no identifiers."""
    cells = {}
    for o in observations:
        key = f"{o.protocol}|ch{o.get('radio.channel', '-')}|{o.get('sec.mode', '-')}"
        cells.setdefault(key, set()).add(o.subject)
    kept = {c: len(s) for c, s in cells.items() if len(s) >= k}
    total = sum(kept.values()) or 1
    dist = {c: round(n / total, 2) for c, n in sorted(kept.items())}
    return {"distribution": dist, "signature": hashlib.sha256(canonical(dist).encode()).hexdigest()}

def signature_distance(a, b):                                          # theory 8
    keys = set(a["distribution"]) | set(b["distribution"])
    return sum(abs(a["distribution"].get(k, 0) - b["distribution"].get(k, 0)) for k in keys) / 2

def private_counts(counts, epsilon=1.0, k=5, rng=None):                # 29 / 101
    """laplace noise plus small-cell suppression for one-contribution-per-subject counts."""
    if epsilon <= 0:
        raise ValueError("epsilon must be positive")
    rng = rng or random.SystemRandom()
    out = {}
    for key, n in counts.items():
        u = rng.random() - 0.5
        noisy = n - (1 / epsilon) * math.copysign(1, u) * math.log(max(1 - 2 * abs(u), 1e-12))
        if noisy >= k:
            out[key] = round(noisy)
    return out
