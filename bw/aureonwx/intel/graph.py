"""5/19/26/48-50/92/95/144-145: typed evidence graph, correlation, contradictions, failure propagation."""
from __future__ import annotations
import itertools

RELATIONS = ("advertises", "associated_with", "co_located", "same_asset", "depends_on", "peers_with",
             "offers_service", "paired_with")

class Graph:
    def __init__(self):
        self.nodes, self.edges = {}, {}

    def node(self, nid, kind="device", **attrs):
        n = self.nodes.setdefault(nid, {"kind": kind})
        n.update(attrs)
        return nid

    def edge(self, src, rel, dst, evidence, confidence=0.5, layer="inferred"):
        if rel not in RELATIONS:
            raise ValueError(f"unknown relation {rel}")
        if not evidence:
            raise ValueError("an edge needs evidence")
        self.nodes.setdefault(src, {"kind": "device"}); self.nodes.setdefault(dst, {"kind": "device"})
        e = self.edges.setdefault((src, rel, dst), {"evidence": [], "confidence": 0.0, "layer": layer})
        fresh = [x for x in evidence if x not in e["evidence"]]
        if fresh:
            e["evidence"] += fresh
            e["confidence"] = 1 - (1 - e["confidence"]) * (1 - confidence)
        return e

    def neighbors(self, nid, rel=None):
        return sorted(d for (s, r, d) in self.edges if s == nid and (rel is None or r == rel))

    def explain(self, src, rel, dst):
        return self.edges[(src, rel, dst)]

    def to_dict(self):
        return {"nodes": self.nodes, "edges": [{"src": s, "rel": r, "dst": d, **v} for (s, r, d), v in self.edges.items()]}

    def topology(self):                                                   # 19
        aps = {}
        for (s, r, d), v in self.edges.items():
            if r == "associated_with":
                aps.setdefault(d, []).append(s)
        return {k: sorted(v) for k, v in aps.items()}

    def impact(self, failed, threshold=0.5):                              # 50
        """nodes that lose service if `failed` goes down. depends_on edges: src needs dst."""
        down, frontier = {failed: 1.0}, [failed]
        while frontier:
            cur = frontier.pop()
            for (s, r, d), v in self.edges.items():
                if r in ("depends_on", "associated_with") and d == cur:
                    p = down[cur] * v["confidence"]
                    if p >= threshold and p > down.get(s, 0):
                        down[s] = p; frontier.append(s)
        down.pop(failed)
        return down

def build(observations, scope=None, window=2.0):                          # 145
    g = Graph()
    for o in observations:
        g.node(o.subject, protocol=o.protocol)
        ev = [o.raw_sha256 or f"{o.sensor}@{o.ts}"]
        bssid, peer = o.get("net.bssid"), o.get("net.peer")
        if o.get("frame.subtype") in ("beacon", "probe_resp") and o.get("net.ssid") not in (None, "[redacted]"):
            g.node("ssid:" + o.get("net.ssid"), "network")
            g.edge(o.subject, "advertises", "ssid:" + o.get("net.ssid"), ev, 0.9, "observed")
        if o.get("frame.type") == "data" and bssid not in (None, "[redacted]", o.subject):
            g.edge(o.subject, "associated_with", bssid, ev, 0.8, "observed")
        elif o.kind == "frame" and o.protocol != "wifi" and peer not in (None, "[redacted]", "ffff"):
            g.edge(o.subject, "peers_with", peer, ev, 0.7, "observed")
        if o.get("svc.type"):
            g.node("svc:" + o.get("svc.type"), "service")
            g.edge(o.subject, "offers_service", "svc:" + o.get("svc.type"), ev, 0.9, "observed")
    if scope:
        by_asset = {}
        for ident, meta in scope.assets.items():
            if meta.get("asset") and ident in g.nodes:
                by_asset.setdefault(meta["asset"], []).append(ident)
        for asset, ids in by_asset.items():
            for a, b in itertools.combinations(sorted(ids), 2):
                g.edge(a, "same_asset", b, [f"enrollment:{asset}"], 1.0, "observed")
    return g

def co_presence(observations, subjects, bucket=60.0, min_buckets=3):      # 47 / 92
    """correlates enrolled subjects only: caller passes which ones."""
    seen = {}
    for o in observations:
        if o.subject in subjects:
            seen.setdefault(o.subject, set()).add(int(o.ts // bucket))
    out = []
    for a, b in itertools.combinations(sorted(seen), 2):
        both, either = seen[a] & seen[b], seen[a] | seen[b]
        if len(both) >= min_buckets:
            out.append({"a": a, "b": b, "jaccard": len(both) / len(either), "shared_buckets": len(both),
                        "layer": "inferred", "note": "co-presence is not proof of a shared owner"})
    return out

def contradictions(observations, window=5.0):                             # 49 / 144
    """physically or logically inconsistent claims close together in time."""
    out, last = [], {}
    exclusive = ("radio.channel", "sec.mode", "net.ssid", "net.country", "x.firmware")
    for o in sorted(observations, key=lambda x: x.ts):
        prev = last.setdefault(o.subject, {})
        for name in exclusive:
            v = o.get(name)
            if v is None:
                continue
            if name in prev and prev[name][0] != v and o.ts - prev[name][1] <= window:
                out.append({"subject": o.subject, "field": name, "values": [prev[name][0], v], "ts": o.ts,
                            "sensors": sorted({o.sensor, prev[name][2]})})
            prev[name] = (v, o.ts, o.sensor)
        r = o.get("radio.rssi")
        if r is not None and not -127 <= r <= 20:
            out.append({"subject": o.subject, "field": "radio.rssi", "values": [r], "ts": o.ts, "sensors": [o.sensor]})
    return out

def reconcile(claims):                                                    # 49
    """claims: [(value, confidence, ts)] -> winner by confidence-weighted, recency-decayed vote."""
    if not claims:
        return None
    newest, score = max(c[2] for c in claims), {}
    for value, conf, ts in claims:
        score[repr(value)] = score.get(repr(value), [0.0, value])
        score[repr(value)][0] += conf * 0.5 ** ((newest - ts) / 3600)
    total = sum(s[0] for s in score.values())
    best = max(score.values(), key=lambda s: s[0])
    return {"value": best[1], "support": best[0] / total if total else 0.0, "disputed": len(score) > 1}

def shared_infrastructure(g: Graph, min_dependents=2):                    # 95
    deps = {}
    for (s, r, d) in g.edges:
        if r in ("associated_with", "depends_on", "offers_service"):
            deps.setdefault(d, set()).add(s)
    return {k: sorted(v) for k, v in deps.items() if len(v) >= min_dependents}
