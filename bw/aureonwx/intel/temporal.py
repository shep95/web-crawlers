"""31-37, 143, 23, 85-90, theories 1/7/13: history, reconstruction, change and baselines."""
from __future__ import annotations
import hashlib, statistics
from ..schema import canonical

VOLATILE = {"radio.rssi", "radio.noise", "radio.snr", "frame.seq", "time.tsf", "frame.retry", "radio.antenna",
            "frame.pwr_mgmt", "radio.rate"}

def state_at(observations, when, valid_time=True):                    # 32 / 33
    """last known stable fields per subject as of `when`."""
    state = {}
    key = (lambda o: o.valid_from) if valid_time else (lambda o: o.observed_ts)
    for o in sorted(observations, key=key):
        if key(o) > when:
            break
        s = state.setdefault(o.subject, {"protocol": o.protocol, "fields": {}, "last_seen": 0.0})
        s["fields"].update({k: f.value for k, f in o.fields.items() if k not in VOLATILE})
        s["last_seen"] = max(s["last_seen"], o.ts)
    return state

class Archive:                                                        # 31
    def __init__(self):
        self.snapshots = []

    def take(self, observations, when):
        state = state_at(observations, when)
        digest = hashlib.sha256(canonical(state).encode()).hexdigest()
        prev = self.snapshots[-1]["digest"] if self.snapshots else ""
        snap = {"when": when, "state": state, "digest": digest, "parent": prev}   # 36: lineage
        self.snapshots.append(snap)
        return snap

    def diff(self, i, j):
        a, b = self.snapshots[i]["state"], self.snapshots[j]["state"]
        return {"appeared": sorted(set(b) - set(a)), "disappeared": sorted(set(a) - set(b)),
                "changed": {s: d for s in set(a) & set(b) if (d := _delta(a[s]["fields"], b[s]["fields"]))}}

def _delta(a, b):
    return {k: [a.get(k), b.get(k)] for k in set(a) | set(b) if a.get(k) != b.get(k)}

def changes(observations, names=None):                                # 23 / 34 / 143
    """every time a stable field changes value for a subject, with both endpoints."""
    last, out = {}, []
    for o in sorted(observations, key=lambda x: x.ts):
        for name, f in o.fields.items():
            if name in VOLATILE or (names and name not in names):
                continue
            key = (o.subject, name)
            if key in last and last[key][0] != f.value:
                out.append({"subject": o.subject, "field": name, "before": last[key][0], "after": f.value,
                            "ts": o.ts, "previous_ts": last[key][1]})
            last[key] = (f.value, o.ts)
    return out

class Baseline:                                                       # 16 / 37
    """robust per-(subject, metric) baseline: median and median absolute deviation."""
    def __init__(self, min_samples=8, window=5000):
        self.data, self.min, self.window = {}, min_samples, window

    def learn(self, key, value):
        d = self.data.setdefault(key, [])
        d.append(value)
        del d[:-self.window]

    def score(self, key, value):
        d = self.data.get(key, [])
        if len(d) < self.min:
            return None
        med = statistics.median(d)
        mad = statistics.median(abs(v - med) for v in d) or 0.5
        return 0.6745 * (value - med) / mad

    def anomalous(self, key, value, threshold=3.5):                    # 35
        s = self.score(key, value)
        return None if s is None else abs(s) > threshold

def revisions(observations, subject, name):                           # 36
    out, parent = [], ""
    for c in sorted((o for o in observations if o.subject == subject and name in o.fields), key=lambda o: o.ts):
        value = c.get(name)
        if not out or out[-1]["value"] != value:
            rid = hashlib.sha256(canonical([parent, value, c.ts]).encode()).hexdigest()[:16]
            out.append({"rev": rid, "parent": parent, "value": value, "from": c.ts, "evidence": c.raw_sha256})
            parent = rid
    return out

def exposure_timeline(audits):                                        # 85
    """audits: [(ts, subject, [finding, ...])] -> per subject, when each finding opened and closed."""
    open_, out = {}, []
    for ts, subject, findings in sorted(audits, key=lambda a: a[0]):
        ids = {f["rule"] for f in findings}
        cur = open_.setdefault(subject, {})
        for rule in ids - set(cur):
            cur[rule] = ts
        for rule in set(cur) - ids:
            out.append({"subject": subject, "rule": rule, "opened": cur.pop(rule), "closed": ts})
    out += [{"subject": s, "rule": r, "opened": t, "closed": None} for s, rs in open_.items() for r, t in rs.items()]
    return sorted(out, key=lambda e: (e["opened"], e["subject"], e["rule"]))

def compare_firmware(audits_by_version):                              # 86
    """{version: [findings]} -> what each newer version added or fixed."""
    ordered = sorted(audits_by_version, key=_vkey)
    return [{"from": a, "to": b,
             "added": sorted({f["rule"] for f in audits_by_version[b]} - {f["rule"] for f in audits_by_version[a]}),
             "fixed": sorted({f["rule"] for f in audits_by_version[a]} - {f["rule"] for f in audits_by_version[b]})}
            for a, b in zip(ordered, ordered[1:])]

def _vkey(v):
    return [(0, int(p), "") if p.isdigit() else (1, 0, p) for p in v.replace("-", ".").split(".")]

def regressions(timeline):                                            # 87
    """a finding that closed and then opened again."""
    closed, out = {}, []
    for e in timeline:
        k = (e["subject"], e["rule"])
        if k in closed and e["opened"] > closed[k]:
            out.append({"subject": k[0], "rule": k[1], "fixed_at": closed[k], "returned_at": e["opened"]})
        if e["closed"] is not None:
            closed[k] = e["closed"]
    return out

def cluster_patterns(by_subject, threshold=0.6):                      # 88
    clusters = []
    for subject, rules in sorted(by_subject.items()):
        rules = set(rules)
        for c in clusters:
            union = rules | c["rules"]
            if union and len(rules & c["rules"]) / len(union) >= threshold:
                c["members"].append(subject); break
        else:
            clusters.append({"rules": rules, "members": [subject]})
    return clusters

def trend(points):                                                    # 89
    """least-squares slope with its standard error. points: [(t, value)]."""
    n = len(points)
    if n < 3:
        return {"n": n, "verdict": "insufficient data"}
    mx, my = sum(p[0] for p in points) / n, sum(p[1] for p in points) / n
    sxx = sum((p[0] - mx) ** 2 for p in points)
    if not sxx:
        return {"n": n, "verdict": "insufficient data"}
    slope = sum((p[0] - mx) * (p[1] - my) for p in points) / sxx
    sse = sum((p[1] - (my + slope * (p[0] - mx))) ** 2 for p in points)
    se = (sse / (n - 2) / sxx) ** 0.5
    verdict = "no clear trend" if abs(slope) <= 2 * se or slope == 0 else "rising" if slope > 0 else "falling"
    return {"n": n, "slope": slope, "stderr": se, "verdict": verdict}

def mitigation_history(timeline, mitigations):                        # 90
    """mitigations: [(ts, subject, rule, action)] -> did the finding close afterwards and stay closed?"""
    out = []
    for ts, subject, rule, action in mitigations:
        eps = [e for e in timeline if e["subject"] == subject and e["rule"] == rule]
        closed = next((e["closed"] for e in eps if e["opened"] <= ts and e["closed"] and e["closed"] >= ts), None)
        returned = closed is not None and any(e["opened"] > closed for e in eps)
        status = "not effective" if closed is None else "regressed" if returned else "held"
        out.append({"subject": subject, "rule": rule, "action": action, "status": status, "closed_at": closed})
    return out
