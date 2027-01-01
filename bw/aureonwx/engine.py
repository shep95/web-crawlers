"""the organism: one pipeline every input goes through, with memory between runs.

  capture -> scope filter -> live senses (alerts, timing, baselines) -> evidence store
          -> cycle (findings, changes, history, snapshots) -> picture (everything, joined) -> next actions
"""
from __future__ import annotations
import asyncio, math, statistics, time
from .authz import IDENTIFYING
from .schema import Observation, completeness, taxonomy, compatible, convert
from .parsers import sigmf, ble
from .parsers.ingest import ingest_capture
from .collect import live
from .intel import privacy as pv, temporal as tm, graph as gr, signal as sg, control as ct
from . import verify

CAPS = {"history": 500, "events": 2000, "audits": 2000, "snapshots": 100, "series": 500, "timing": 50}

def testable(o) -> bool:
    """can the audit rules actually judge this sighting? a data frame says nothing about beacon settings."""
    if o.protocol == "wifi":
        return o.get("frame.subtype") in ("beacon", "probe_resp", "probe_req")
    return o.protocol in ("ble", "bt_classic") and o.kind != "gatt"

class Organism:
    def __init__(self, store):
        self.store, self.scope = store, store.scope
        get = store.get_state
        self.baseline = tm.Baseline()
        self.baseline.data = get("baseline", {})
        self.archive = tm.Archive()
        self.archive.snapshots = get("snapshots", [])
        self.audits = get("audits", [])          # [ts, subject, [rules], firmware]
        self.events = get("events", [])          # [ts, name]
        self.series = get("series", {})          # channel -> [{t, frames, retry, subjects, noise}]
        self.timing = get("timing", {})          # subject -> recent raw timestamps
        self.calibration = sigmf.Calibration()
        self.calibration.receivers = {k: [tuple(r) for r in v] for k, v in get("calibration", {}).items()}
        opened = {tuple(x) for x in get("open", [])}
        self.alerts = pv.Alerts("medium")
        self.alerts.open = opened

    # ---- senses: everything enters here -----------------------------------
    def absorb(self, observations) -> int:
        for o in sorted(observations, key=lambda x: x.ts):
            seen = self.scope.minimize(Observation.from_dict(o.to_dict()))
            times = self.timing.setdefault(seen.subject, [])     # measured before deduplication
            times.append(seen.ts); del times[:-CAPS["timing"]]
            rssi = seen.get("radio.rssi")
            if rssi is not None:
                if self.baseline.anomalous(seen.subject, rssi):
                    self._event(seen.ts, "anomaly:signal")
                self.baseline.learn(seen.subject, rssi)
            for finding in self.alerts.feed(seen):
                self._event(seen.ts, "alert:" + finding["rule"])
            self.store.add(o)
        self._save()
        return len(observations)

    def ingest(self, data: bytes, sensor="local"):
        obs, stats = ingest_capture(data, sensor)
        self.absorb(obs)
        stats["cycle"] = self.cycle()
        return stats

    def ingest_sdr(self, meta: str, data: bytes, sensor="sdr"):
        obs = sigmf.ingest(meta, data, sensor, self.calibration)
        self.absorb(obs)
        return {"segments": len(obs), "cycle": self.cycle()}

    def _event(self, ts, name):
        self.events.append([ts, name]); del self.events[:-CAPS["events"]]

    # ---- memory: turn new records into history -------------------------------
    def cycle(self) -> dict:
        mark = self.store.get_state("watermark", 0)
        everything = self.store.query()
        new = [o for o in everything if o.row_id > mark]
        if not new:
            return {"new_records": 0}
        now = max(o.ts for o in new)
        known = {o.subject for o in everything if o.row_id <= mark}
        for s in sorted({o.subject for o in new} - known):
            self._event(now, "appeared")
        fresh = {(o.subject, o.ts) for o in new}
        changed = [c for c in tm.changes(everything) if (c["subject"], c["ts"]) in fresh]
        for c in changed:
            self._event(c["ts"], "change:" + c["field"])      # names only, never values

        judged = [o for o in new if testable(o)]
        findings = pv.audit(judged)
        for subject in sorted({o.subject for o in judged}):
            rules = sorted(f["rule"] for f in findings if f["subject"] == subject)
            fw = next((o.get("x.firmware") for o in reversed(new) if o.subject == subject and o.get("x.firmware")),
                      self.scope.assets.get(subject, {}).get("firmware"))
            self.audits.append([now, subject, rules, fw])
            self.alerts.open -= {(s, r) for s, r in self.alerts.open if s == subject and r not in rules}
        del self.audits[:-CAPS["audits"]]

        for (band, ch), v in sg.channel_load(new).items():
            row = self.series.setdefault(f"{band}:{ch}", [])
            noise = [o.get("radio.noise") for o in new if o.get("radio.channel") == ch and o.get("radio.noise") is not None]
            row.append({"t": now, "frames": v["frames"], "retry": v["retry_rate"], "subjects": v["subjects"],
                        "rssi": v["rssi"].get("median"), "noise": statistics.median(noise) if noise else None})
            del row[:-CAPS["series"]]
            if len(row) - 1 in sg.cusum([r["retry"] for r in row]):
                self._event(now, f"regime:{band}:{ch}")

        snap = self.archive.take(everything, now)
        private = set(IDENTIFYING) | set(self.scope.retention)      # history never outlives field retention
        for entry in snap["state"].values():
            entry["fields"] = {k: v for k, v in entry["fields"].items() if k not in private}
        del self.archive.snapshots[:-CAPS["snapshots"]]
        self.store.put_state("previous_signature", self.store.get_state("signature"))
        self.store.put_state("signature", sg.environment_signature(everything))
        self.store.put_state("watermark", max(o.row_id for o in new))
        self._save()
        return {"new_records": len(new), "changes": len(changed), "findings": len(findings)}

    def _save(self):
        put = self.store.put_state
        put("baseline", {k: v[-200:] for k, v in self.baseline.data.items()})
        put("snapshots", self.archive.snapshots); put("audits", self.audits); put("events", self.events)
        put("series", self.series); put("timing", self.timing)
        put("open", sorted(list(x) for x in self.alerts.open))

    def retain(self, now=None) -> dict:
        now = time.time() if now is None else now
        out = self.store.apply_retention(now)
        cut = now - self.scope.retention["*"]
        self.audits = [a for a in self.audits if a[0] >= cut]
        self.events = [e for e in self.events if e[0] >= cut]
        self.archive.snapshots = [s for s in self.archive.snapshots if s["when"] >= cut]
        self.series = {k: kept for k, v in self.series.items() if (kept := [r for r in v if r["t"] >= cut])}
        self.timing = {k: kept for k, v in self.timing.items() if (kept := [t for t in v if t >= cut])}
        self.baseline.data = {k: v for k, v in self.baseline.data.items() if k in self.timing}
        self._save()
        return out

    # ---- things only the operator can tell it ---------------------------------
    def note(self, key, item):
        rows = self.store.get_state(key, [])
        rows.append(item)
        self.store.put_state(key, rows)

    def calibrate(self, sensor, offset_db, std_db):
        self.calibration.register(sensor, offset_db, std_db)
        self.store.put_state("calibration", self.calibration.receivers)

    # ---- the picture: every engine reading the same memory -------------------------
    def picture(self) -> dict:
        obs = self.store.query()
        findings = pv.audit(obs)
        g = gr.build(obs, self.scope)
        report = pv.report(obs, self.scope, max((o.ts for o in obs), default=0.0))
        sections = {"report": report, "inventory": self._inventory(obs), "topology": self._topology(obs, g),
                    "radio": self._radio(obs), "sensors": self._sensors(obs), "coverage": self._coverage(),
                    "privacy": self._privacy(obs, findings), "history": self._history(obs),
                    "next": self._next(obs, g),
                    "sharing": sg.private_counts(_by_protocol(obs)),
                    "integrity": {**verify.validate_evidence(self.store, findings), "chain_head": self.store.head()}}
        return sections

    def _inventory(self, obs):
        flat = [(s, f) for s, e in tm.state_at(obs, float("inf")).items() for f in ct.expand_tree(e["fields"], max_nodes=200)]
        concepts = {}
        for o in obs:
            for c in ct.ONTOLOGY:
                if ct.concept_value(o, c) is not None:
                    concepts.setdefault(c, set()).add(o.subject)
        versions = {"EHT": "802.11be", "HE": "802.11ax", "VHT": "802.11ac", "HT": "802.11n"}
        odd = [o.subject for o in obs if o.protocol == "wifi" and "cap.mld" in o.fields and compatible(
            "wifi", next((v for k, v in versions.items() if k in o.get("cap.phy", [])), ""), "cap.mld") is False]
        return {"records": self.store.counts(), "by_protocol": _by_protocol(obs),
                "families": sorted({f for o in obs for f in sg.families(o)}),
                "mean_quality": round(statistics.fmean(o.quality() for o in obs), 3) if obs else None,
                "missing": completeness(obs), "metadata_paths": len(flat), "schema_namespaces": len(taxonomy()),
                "concepts": {k: len(v) for k, v in concepts.items()},
                "field_history": {f"{p}:{n}": v for (p, n), v in ct.field_phylogeny(obs).items()},
                "version_conflicts": sorted(set(odd))}

    def _topology(self, obs, g):
        shared = gr.shared_infrastructure(g)
        mine = {o.subject for o in obs if self.scope.enrolled(o.subject)}
        claims = {}
        for o in obs:
            for c in ("radio.channel", "sec.mode"):
                if c in o.fields:
                    claims.setdefault((o.subject, c), []).append((o.get(c), o.fields[c].confidence, o.ts))
        clashes = gr.contradictions(obs)
        return {"nodes": len(g.nodes), "edges": len(g.edges), "clients_by_ap": g.topology(),
                "shared_infrastructure": shared, "if_it_fails": {n: g.impact(n) for n in shared},
                "moves_together": gr.co_presence(obs, mine), "contradictions": clashes,
                "resolved": {f"{s}|{f}": gr.reconcile(claims[(s, f)]) for s, f in
                             {(c["subject"], c["field"]) for c in clashes} if (s, f) in claims},
                "traffic_correlation": pv.behavior_correlation(obs, self.scope)}

    def _radio(self, obs):
        channels, samples = [], []
        for key, rows in sorted(self.series.items()):
            band, ch = key.split(":")
            retry = [r["retry"] for r in rows]
            last = rows[-1]
            model = sg.Holt()
            for v in retry:
                model.update(v)
            metrics = {"retry_rate": last["retry"], "neighbors": last["subjects"]}
            if last["rssi"] is not None:
                metrics["rssi_dbm"] = last["rssi"]
            if last["noise"] is not None:
                metrics["noise_dbm"] = last["noise"]
            channels.append({"band": band, "channel": int(ch), "now": last,
                             "hypotheses": sg.interference_hypotheses(metrics), "next_retry": model.forecast(),
                             "backtest": sg.backtest(retry), "regime_changes": sg.cusum(retry), "scales": sg.haar(retry)})
            samples += [{"channel": key, "crowded": r["subjects"] > statistics.median(x["subjects"] for x in rows),
                         "retry": r["retry"]} for r in rows]
        mine, neighbors = [], []
        for o in obs:
            if o.get("frame.subtype") == "beacon" and o.get("radio.band") == "2.4" and o.get("radio.channel"):
                if self.scope.enrolled(o.subject):
                    mine.append(o.subject)
                else:
                    neighbors.append((o.subject, o.get("radio.channel"), o.get("radio.rssi", -80.0)))
        strongest = {s: (c, r) for s, c, r in neighbors}
        spectrum = [{"ts": o.ts, "occupancy": o.get("sig.occupancy"), "modulation": o.get("sig.features")["modulation"]["family"],
                     "power_db": self.calibration.apply(o.sensor, o.get("sig.features")["power_db"], o.ts)[0],
                     "peak_mhz": convert(o.get("sig.center_freq", 0.0) + o.get("sig.features")["peak_hz"], "Hz", "MHz")}
                    for o in obs if o.protocol == "sdr"]
        return {"channels": channels, "spectrum": spectrum,
                "spectrum_uncertainty": sigmf.quality_uncertainty([s["power_db"] for s in spectrum]),
                "does_crowding_raise_retries": sg.causal_test(samples, "crowded", "retry", "channel") if samples else None,
                "what_follows_what": sg.correlate_events([tuple(e) for e in self.events]),
                "channel_plan": sg.plan_channels(sorted(set(mine)), list(strongest.values())) if mine else None}

    def _sensors(self, obs):
        """same frame heard by two sensors: align clocks, then fuse their signal readings."""
        heard = {}
        for o in obs:
            heard.setdefault(o.raw_sha256, {})[o.sensor] = o
        pairs, fused = {}, {}
        for by in heard.values():
            names = sorted(by)
            for other in names[1:]:
                pairs.setdefault((other, names[0]), []).append((by[other].ts, by[names[0]].ts))
            readings = [self.calibration.apply(n, o.get("radio.rssi"), o.ts)[:2] for n, o in by.items() if o.get("radio.rssi") is not None]
            if len(readings) > 1:
                fused[next(iter(by.values())).subject] = sg.fuse(readings)
        clocks = {f"{a}->{b}": {k: v for k, v in sg.clock_fit(p).items() if k != "to_reference"}
                  for (a, b), p in pairs.items() if len(p) >= 2}
        return {"clocks": clocks, "fused_signal": fused}

    def _coverage(self):
        survey = self.store.get_state("survey", [])
        try:
            model = sg.fit_path_loss([tuple(p) for p in survey])
        except ValueError as exc:
            return {"status": f"needs a survey: {exc}"}
        far = model["range_m"][1] * 2
        grid = [(x, 0) for x in range(1, int(far) + 1)]
        reach = lambda p0, n: 10 ** ((p0 + 67) / (10 * n))
        d, std = sg.propagate(reach, [(model["p0"], model["sigma"]), (model["n"], 0.1)]) if model["n"] > 0 else (None, None)
        return {"model": model, "reach_m": d, "reach_std_m": std, "weak_spots": sg.coverage_gaps(grid, [(0, 0)], model),
                "if_3db_stronger": sg.counterfactual(model, far, 3.0)}

    def _privacy(self, obs, findings):
        timeline = tm.exposure_timeline([(t, s, [{"rule": r} for r in rules]) for t, s, rules, _ in self.audits])
        scores = [(i, pv.score([{"rule": r, "severity": pv.RULES[r][1]} for r in rules if r in pv.RULES]))
                  for i, (_, _, rules, _) in enumerate(self.audits)]
        firmware, by_subject = {}, {}
        for _, subject, rules, fw in self.audits:
            by_subject[subject] = rules
            if fw and self.scope.enrolled(subject):
                firmware.setdefault(subject, {})[fw] = [{"rule": r} for r in rules]
        notes = self.store.get_state
        after = {m[1]: [o for o in obs if o.ts > m[0]] for m in notes("mitigations", [])}
        return {"score": pv.score(findings), "fix_first": pv.recommend(findings), "timeline": timeline,
                "came_back": tm.regressions(timeline), "trend": tm.trend(scores),
                "similar_devices": [{"rules": sorted(c["rules"]), "members": c["members"]} for c in tm.cluster_patterns(by_subject)],
                "mitigations": tm.mitigation_history(timeline, [tuple(m) for m in notes("mitigations", [])]),
                "mitigation_checks": [{"subject": s, "rule": r, **pv.verify_mitigation(r, s, after[s])}
                                      for _, s, r, _ in notes("mitigations", [])],
                "firmware": {s: tm.compare_firmware(v) for s, v in firmware.items() if len(v) > 1},
                "advisories": pv.correlate_vulnerabilities(obs, notes("advisories", []), self.scope),
                "pairings": pv.paired_audit([tuple(p) for p in notes("pairs", [])], self.scope),
                "classic_vs_ble": pv.compare_classic_ble(findings), "combined_assets": pv.amplification(findings, self.scope),
                "radio_mismatch": pv.config_inconsistency(obs, self.scope),
                "never_changes": [f"{s}|{n}" for s, n in pv.field_stability(obs, self.scope)],
                "disclosed": pv.disclosure_inventory(obs), "identifying_bits": pv.entropy_bits(obs),
                "unknown_bytes": {f"{k}:{i}": v for (k, i), v in pv.classify_unknown(obs).items()},
                "timing": {s: pv.timing_leakage(t) for s, t in self.timing.items() if self.scope.enrolled(s)},
                "proximity": {s: pv.rssi_risk(v) for s, v in self.baseline.data.items() if self.scope.enrolled(s)}}

    def _history(self, obs):
        n = len(self.archive.snapshots)
        signatures = [sg.environment_signature(obs)]
        previous = self.store.get_state("previous_signature")
        return {"snapshots": n, "since_first": self.archive.diff(0, n - 1) if n > 1 else None,
                "signature": signatures[0],
                "moved_since_last_look": sg.signature_distance(previous, signatures[0]) if previous else None,
                "firmware_revisions": {s: tm.revisions(obs, s, "x.firmware") for s in {o.subject for o in obs if "x.firmware" in o.fields}}}

    def _next(self, obs, g):
        """what to look at next, decided from what was just learned."""
        now = max((o.ts for o in obs), default=0.0)
        channels = {k: {"last": rows[-1]["t"], "seen": len(rows),
                        "changes": sum(a["subjects"] != b["subjects"] for a, b in zip(rows, rows[1:]))}
                    for k, rows in self.series.items()}
        mine = sorted(o for o in g.nodes if self.scope.enrolled(o))
        walk = ct.Frontier(lambda n: self.scope.enrolled(n), max_depth=2, budget=50).explore(
            mine, lambda n: [(m, 0.8) for m in g.neighbors(n)])
        dwell = {k: len(rows) for k, rows in self.series.items()}
        return {"scan_order": ct.information_gain(channels, now) if channels else [],
                "fair_frame_counts": ct.corrected_counts({k: sum(r["frames"] for r in v) for k, v in self.series.items()}, dwell),
                "inspect": [n for n, _ in walk["visited"]]}

    # ---- the heartbeat: live senses, isolated, adaptive ---------------------------------
    async def enrich(self, reader=live.read_gatt):
        """read device information from your own ble devices that have not given firmware yet."""
        obs = self.store.query("protocol=ble")
        known = {o.subject for o in obs if "x.firmware" in o.fields}
        found = []
        for s in sorted({o.subject for o in obs if self.scope.enrolled(o.subject)} - known):
            try:
                found.append(await reader(self.scope, s))
            except Exception as exc:
                self._event(time.time(), f"enrich-failed:{type(exc).__name__}")
        self.absorb(found)
        return len(found)

    def sensors(self, iface="wlan0", seconds=8.0, caps=None):
        caps = caps or live.capabilities()
        granted = live.negotiate(["wifi", "ble", "bt_classic"], caps)["granted"]
        if iface == "wlan0" and caps.get("wifi_interfaces"):
            iface = caps["wifi_interfaces"][0]
        out = {}
        if "wifi" in granted:
            out["wifi"] = lambda: live.scan_wifi(self.scope, iface)
            out["link"] = lambda: [x for x in [live.link_telemetry(self.scope, iface)] if x]
        if "ble" in granted:
            out["ble"] = lambda: ble.merge_scan_responses(asyncio.run(live.scan_ble(self.scope, seconds)))
        if "bt_classic" in granted:
            out["classic"] = lambda: live.scan_classic(self.scope, seconds)
        if self.scope.subnets:
            out["services"] = lambda: live.discover_services(self.scope)
        return out

    def run(self, adapters, cycles=0, interval=30.0, sleep=time.sleep, clock=time.monotonic, report=None, reader=live.read_gatt):
        """cycles=0 runs until interrupted. quiet surroundings scan less, busy ones more."""
        self.scope.require_capture()
        if not adapters:
            raise ValueError("no usable radio on this machine (see: doctor)")
        sch, duty, done = ct.Scheduler(clock=clock), 0.5, 0
        for name, fn in adapters.items():
            sch.add(name, fn)
        while not cycles or done < cycles:
            self.scope.require_capture()                      # permission can expire mid-run
            before = {o.subject for o in self.store.query()}
            results = sch.run_due()
            for name, observations in results:
                self.absorb(observations)
                sch.add(name, adapters[name], due=clock() + interval * (1 - duty))
            if "ble" in adapters:
                asyncio.run(self.enrich(reader))
            summary = self.cycle()
            after = {o.subject for o in self.store.query()}
            duty = ct.duty_cycle(duty, len(after - before) / max(len(after), 1))
            self.retain()
            done += 1
            if report:
                report({"cycle": done, "heard_from": [n for n, _ in results], "gave_up": sch.dead[-3:],
                        "failing": {n: sch.last_error[n] for n, c in sch.failures.items() if c},
                        "duty": duty, **summary})
            if not cycles or done < cycles:
                sleep(interval * (1 - duty))
        return done

def _by_protocol(obs):
    out = {}
    for s, p in {(o.subject, o.protocol) for o in obs}:
        out[p] = out.get(p, 0) + 1
    return out

def selftest(rounds=300) -> dict:
    """the organism checking its own parsers on this machine (064, 071, 154, 155)."""
    from .parsers import dot11, pcap
    import struct
    advert = struct.pack("<I", ble.ADV_AA) + bytes([0x40, 9]) + bytes(6) + b"\x02\x01\x06" + bytes(3)
    frame = struct.pack("<HH", 0x0080, 0) + b"\xff" * 6 + bytes(6) * 2 + bytes(2) + struct.pack("<QHH", 0, 100, 0) + b"\x00\x01x"
    parsers = {"ble": (lambda d: ble.parse_ll(d, 1.0), advert), "wifi": (lambda d: dot11.parse(d, 1.0), frame),
               "capture": (ingest_capture, pcap.write([(1.0, frame)], pcap.LINK_DOT11))}
    out = {}
    for name, (fn, seed) in parsers.items():
        crashes = verify.fuzz(fn, [seed], rounds)["crashes"]
        entry = {"fuzz_crashes": len(crashes), "per_second": round(verify.benchmark(fn, [seed] * rounds)["per_second"])}
        if name != "capture":
            first, _ = verify.golden(fn, {name: (seed, None)})
            entry["repeatable"] = not verify.golden(fn, {name: (seed, first[name])})[1]
        out[name] = entry
    return out
