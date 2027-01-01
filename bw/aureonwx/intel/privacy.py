"""73-84, 91-108, 146: exposure audit, rules, risk, mitigation, lab and reports."""
from __future__ import annotations
import math, random, statistics
from ..schema import Observation, canonical

TAXONOMY = {"identity": "names or stable addresses that single a device out",
            "capability": "hardware and protocol features disclosed",
            "configuration": "security settings visible to anyone in range",
            "behavior": "timing or activity patterns", "unknown": "bytes nobody has classified"}
SEVERITY = {"low": 1, "medium": 3, "high": 7, "critical": 10}
RULES = {}   # 103: id -> (category, severity, protocols, test, advice)

def rule(rid, category, severity, protocols, advice):
    def deco(fn):
        RULES[rid] = (category, severity, protocols, fn, advice)
        return fn
    return deco

rule("ble-static-address", "identity", "high", ("ble",), "turn on resolvable private addresses (ble privacy)")(
    lambda o: o.get("adv.addr_type") in ("public", "random_static"))
rule("ble-name", "identity", "medium", ("ble",), "remove the device name from advertisements")(lambda o: o.get("adv.name"))
rule("ble-mfg-data", "capability", "low", ("ble",), "advertise only the manufacturer fields you need")(
    lambda o: o.get("adv.mfg_data"))
rule("ble-service-list", "capability", "low", ("ble",), "advertise only services needed for discovery")(
    lambda o: o.get("adv.services"))
rule("ble-tx-power", "capability", "low", ("ble",), "omit tx power unless ranging needs it")(
    lambda o: o.get("adv.tx_power") is not None)
rule("classic-discoverable", "identity", "high", ("bt_classic",), "disable discoverable mode after pairing")(
    lambda o: True)
rule("wifi-open", "configuration", "critical", ("wifi",), "enable WPA3, or OWE for open guest networks")(
    lambda o: o.get("sec.mode") == "open")
rule("wifi-legacy-crypto", "configuration", "critical", ("wifi",), "remove WEP, WPA and TKIP")(
    lambda o: o.get("sec.mode") in ("WEP", "WPA") or "TKIP" in o.get("sec.pairwise", []) or o.get("sec.group") == "TKIP")
rule("wifi-wpa2-only", "configuration", "medium", ("wifi",), "move to WPA3-SAE or transition mode")(
    lambda o: o.get("sec.mode") == "WPA2-PSK")
rule("wifi-pmf-off", "configuration", "high", ("wifi",), "require protected management frames")(
    lambda o: o.get("frame.subtype") in ("beacon", "probe_resp") and "sec.akm" in o.fields
    and o.get("sec.pmf_capable") is False)
rule("wifi-wps", "configuration", "high", ("wifi",), "disable WPS")(lambda o: o.get("sec.wps"))
rule("wifi-probe-ssid", "behavior", "medium", ("wifi",), "forget unused networks and disable directed probing")(
    lambda o: o.get("frame.subtype") == "probe_req" and o.get("net.ssid"))
rule("wifi-vendor-ie", "capability", "low", ("wifi",), "review vendor elements your access point adds")(
    lambda o: o.get("cap.vendor_ouis"))
rule("unclassified-bytes", "unknown", "low", ("wifi", "ble", "bt_classic"), "identify these bytes with the vendor")(
    lambda o: any(u.get("kind") != "decoded" for u in o.unknown))

def audit(observations, protocols=None):              # 74 / 75 / 104 / 146
    """one finding per (subject, rule), carrying the evidence that triggered it."""
    found = {}
    for o in observations:
        for rid, (cat, sev, protos, test, advice) in RULES.items():
            if o.protocol not in protos or (protocols and o.protocol not in protocols) or not test(o):
                continue
            f = found.setdefault((o.subject, rid), {"subject": o.subject, "rule": rid, "category": cat,
                                 "severity": sev, "protocol": o.protocol, "advice": advice, "evidence": [],
                                 "first": o.ts, "last": o.ts})
            f["first"], f["last"] = min(f["first"], o.ts), max(f["last"], o.ts)
            if len(f["evidence"]) < 5:
                f["evidence"].append(o.raw_sha256 or f"{o.sensor}@{o.ts}")
    return sorted(found.values(), key=lambda f: (-SEVERITY[f["severity"]], f["subject"], f["rule"]))

def score(findings):                                  # 96
    """0-100, higher is better. each rule counts once."""
    worst = {f["rule"]: SEVERITY[f["severity"]] for f in findings}
    return round(100 * math.exp(-sum(worst.values()) / 20))

def recommend(findings):                              # 100
    out = {}
    for f in findings:
        r = out.setdefault(f["rule"], {"rule": f["rule"], "advice": f["advice"], "severity": f["severity"], "affects": []})
        r["affects"].append(f["subject"])
    return sorted(out.values(), key=lambda r: -SEVERITY[r["severity"]] * len(r["affects"]))

def verify_mitigation(rule_id, subject, after):       # 107
    seen = [o for o in after if o.subject == subject]
    if not seen:
        return {"status": "unverified", "reason": "device not observed after the change"}
    still = any(f["rule"] == rule_id and f["subject"] == subject for f in audit(seen))
    return {"status": "still exposed" if still else "not observed", "samples": len(seen)}

class Alerts:                                         # 106
    def __init__(self, minimum="medium", sink=None):
        self.min, self.open, self.sink, self.log = SEVERITY[minimum], set(), sink, []

    def feed(self, observation):
        new = []
        for f in audit([observation]):
            key = (f["subject"], f["rule"])
            if SEVERITY[f["severity"]] >= self.min and key not in self.open:
                self.open.add(key); new.append(f); self.log.append(f)
                if self.sink:
                    self.sink(f)
        return new

def field_stability(observations, scope):             # 76
    """which fields never change for an enrolled device, so could be used to follow it."""
    values = {}
    for o in observations:
        if scope.enrolled(o.subject):
            for name, f in o.fields.items():
                values.setdefault((o.subject, name), []).append(canonical(f.value))
    return {k: {"samples": len(v), "distinct": len(set(v))} for k, v in values.items() if len(v) >= 3 and len(set(v)) == 1}

def disclosure_inventory(observations):               # 77 / 93
    out = {}
    for o in observations:
        s = out.setdefault(o.subject, {"protocol": o.protocol, "disclosed": set()})
        s["disclosed"] |= {n for n in o.fields if n.split(".")[0] in ("cap", "adv", "sec", "svc", "net", "x")}
    return {k: {"protocol": v["protocol"], "disclosed": sorted(v["disclosed"])} for k, v in out.items()}

def classify_unknown(observations):                   # 78
    groups = {}
    for o in observations:
        for u in o.unknown:
            if "hex" in u:
                groups.setdefault((u["kind"], u["id"]), []).append(bytes.fromhex(u["hex"]))
    out = {}
    for key, blobs in groups.items():
        data = b"".join(blobs)
        counts = [data.count(bytes([b])) for b in set(data)]
        entropy = -sum(c / len(data) * math.log2(c / len(data)) for c in counts) if data else 0.0
        distinct = len(set(blobs))
        text = bool(data) and all(32 <= b < 127 for b in data)
        kind = ("constant" if distinct == 1 else "text" if text else "random_or_encrypted"
                if entropy > 0.85 * min(8, math.log2(max(len(data), 2))) else "structured")
        out[key] = {"samples": len(blobs), "distinct": distinct, "entropy": round(entropy, 2), "looks": kind,
                    "layer": "inferred"}
    return out

def timing_leakage(timestamps):                       # 79
    """highly regular intervals make a transmitter easier to follow."""
    t = sorted(timestamps)
    gaps = [b - a for a, b in zip(t, t[1:]) if b > a]
    if gaps:                              # silence between sessions is not part of the transmit pattern
        limit = 10 * statistics.median(gaps)
        gaps = [g for g in gaps if g <= limit]
    if len(gaps) < 5:
        return {"verdict": "insufficient data"}
    mean = statistics.fmean(gaps); cv = statistics.pstdev(gaps) / mean
    return {"mean_interval": mean, "cv": cv, "verdict": "regular" if cv < 0.1 else "irregular"}

def rssi_risk(values):                                # 80
    """stable, strong signal = more precise proximity inference by an observer."""
    if len(values) < 5:
        return {"verdict": "insufficient data"}
    mean, sd = statistics.fmean(values), statistics.pstdev(values)
    level = "high" if mean > -60 and sd < 4 else "medium" if mean > -75 else "low"
    return {"mean": mean, "std": sd, "risk": level, "note": "relative indication, not a distance"}

def behavior_correlation(observations, scope, bucket=10.0):    # 81
    series = {}
    for o in observations:
        if scope.enrolled(o.subject):
            b = int(o.ts // bucket)
            series.setdefault(o.subject, {}).setdefault(b, 0); series[o.subject][b] += 1
    out = []
    names = sorted(series)
    for i, a in enumerate(names):
        for b in names[i + 1:]:
            keys = sorted(set(series[a]) | set(series[b]))
            x, y = [series[a].get(k, 0) for k in keys], [series[b].get(k, 0) for k in keys]
            if len(keys) >= 5 and statistics.pstdev(x) and statistics.pstdev(y):
                out.append({"a": a, "b": b, "correlation": statistics.correlation(x, y)})
    return out

def paired_audit(pairs, scope):                       # 82
    """pairs: [(a, b, security)] declared by the owner. never discovered over the air."""
    out = []
    for a, b, sec in pairs:
        if not (scope.enrolled(a) and scope.enrolled(b)):
            raise PermissionError("both ends of a pairing must be enrolled")
        issues = [m for m, bad in (("legacy pairing", not sec.get("secure_connections")),
                                   ("no MITM protection", not sec.get("authenticated")),
                                   ("short key", sec.get("key_size", 16) < 16)) if bad]
        out.append({"a": a, "b": b, "issues": issues})
    return out

def randomization_test(observations, linker_fields=("adv.name", "adv.mfg_data", "adv.services"), max_period=900):  # 83 / 99
    """for one enrolled device under test: do the addresses rotate, and can payload bytes re-link them?"""
    obs = sorted(observations, key=lambda o: o.ts)
    addrs, changes, linked = [], 0, 0
    for prev, cur in zip(obs, obs[1:]):
        if cur.subject != prev.subject:
            changes += 1
            linked += any(prev.get(f) and prev.get(f) == cur.get(f) for f in linker_fields)
    addrs = {o.subject for o in obs}
    span = obs[-1].ts - obs[0].ts if obs else 0
    spans = {}
    for o in obs:
        lo, hi = spans.get(o.subject, (o.ts, o.ts)); spans[o.subject] = (min(lo, o.ts), max(hi, o.ts))
    longest = max((hi - lo for lo, hi in spans.values()), default=0)
    return {"addresses": len(addrs), "rotations": changes, "linkable_rotations": linked, "span_s": span,
            "longest_lifetime_s": longest,
            "effective": changes > 0 and linked == 0 and longest <= max_period}

def compare_classic_ble(findings):                    # 91
    return {p: {"score": score([f for f in findings if f["protocol"] == p]),
                "rules": sorted({f["rule"] for f in findings if f["protocol"] == p})} for p in ("ble", "bt_classic")}

def config_inconsistency(observations, scope):        # 94
    """one enrolled asset presenting different names or firmware on different radios."""
    assets = {}
    for o in observations:
        meta = scope.assets.get(o.subject) or scope.assets.get(o.get("net.bssid", ""))
        if meta and meta.get("asset"):
            for name in ("adv.name", "x.firmware", "sec.mode"):
                if o.get(name):
                    assets.setdefault((meta["asset"], name), {}).setdefault(o.protocol, set()).add(o.get(name))
    return [{"asset": a, "field": n, "by_protocol": {p: sorted(v) for p, v in d.items()}}
            for (a, n), d in assets.items() if len(d) > 1 and len(set().union(*d.values())) > 1]

def amplification(findings, scope):                   # theory 12
    assets = {}
    for f in findings:
        a = scope.assets.get(f["subject"], {}).get("asset")
        if a:
            assets.setdefault(a, []).append(f)
    return {a: {"combined": score(v), "per_protocol": {p: score([f for f in v if f["protocol"] == p])
            for p in {f["protocol"] for f in v}}} for a, v in assets.items()}

def entropy_bits(observations, names=("adv.company", "adv.tx_power", "adv.appearance", "cap.max_width", "sec.mode")):
    """theory 11: how identifying is each disclosed field within this controlled set (bits)."""
    out = {}
    for n in names:
        vals = {o.subject: repr(o.get(n)) for o in observations if o.get(n) is not None}
        total = len(vals)
        if total:
            out[n] = -sum((c := list(vals.values()).count(v)) / total * math.log2(c / total) for v in set(vals.values()))
    return out

def correlate_vulnerabilities(observations, advisories, scope):   # 105
    """advisories: [{id, product, fixed_in, source}] supplied by the operator; owned assets only."""
    from .temporal import _vkey
    out, seen = [], set()
    for o in observations:
        meta = scope.assets.get(o.subject)
        if not meta or not meta.get("product"):
            continue
        fw = o.get("x.firmware") or meta.get("firmware")
        for adv in advisories:
            key = (o.subject, adv["id"])
            if fw and adv["product"] == meta["product"] and _vkey(fw) < _vkey(adv["fixed_in"]) and key not in seen:
                seen.add(key)
                out.append({"subject": o.subject, "advisory": adv["id"], "firmware": fw, "fixed_in": adv["fixed_in"],
                            "source": adv.get("source", ""), "confidence": "version match only"})
    return out

def synthesize(n=10, seed=0, leaky_ratio=0.5, start=1_700_000_000.0):     # 97
    """deterministic synthetic advertisements with ground-truth labels."""
    rng, obs, truth = random.Random(seed), [], {}
    for i in range(n):
        leaky = i < int(n * leaky_ratio)
        first = rng.randrange(0x40, 0x80) if not leaky else rng.randrange(0xC0, 0x100)
        addr = ":".join(f"{b:02x}" for b in [first] + [rng.randrange(256) for _ in range(5)])
        o = Observation("ble", addr, start + i, sensor="synthetic")
        o.set("adv.addr_type", "random_static" if leaky else "resolvable_private").set("radio.rssi", -50.0 - i % 30)
        if leaky:
            o.set("adv.name", f"lab-device-{i}")
        truth[addr] = {"ble-static-address", "ble-name"} if leaky else set()
        obs.append(o)
    return obs, truth

def evaluate(observations, truth):                    # 98 / 102
    got = {}
    for f in audit(observations):
        got.setdefault(f["subject"], set()).add(f["rule"])
    tp = sum(len(got.get(s, set()) & t) for s, t in truth.items())
    fp = sum(len(got.get(s, set()) - t) for s, t in truth.items())
    fn = sum(len(t - got.get(s, set())) for s, t in truth.items())
    return {"precision": tp / (tp + fp) if tp + fp else 1.0, "recall": tp / (tp + fn) if tp + fn else 1.0,
            "digest": __import__("hashlib").sha256(canonical(sorted((k, sorted(v)) for k, v in got.items())).encode()).hexdigest()}

def report(observations, scope, now=0.0):             # 108
    findings = audit(observations)
    body = {"generated": now, "owner": scope.owner, "observations": len(observations),
            "subjects": len({o.subject for o in observations}), "score": score(findings), "findings": findings,
            "recommendations": recommend(findings),
            "limits": "passive metadata only. 'not observed' is not proof of absence."}
    body["sha256"] = __import__("hashlib").sha256(canonical(body).encode()).hexdigest()
    return body
