"""tasks 038-072"""
import unittest
from aureonwx import schema, verify
from aureonwx.authz import Denied, require
from aureonwx.store import Store
from aureonwx.parsers import ble, dot11, ingest
from aureonwx.collect import live
from aureonwx.intel import signal as sg, temporal as tm, graph as gr, control as ct, privacy as pv
from .fx import *

class Metadata(unittest.TestCase):
    def test_t038_taxonomy(self):
        self.assertIn("radio.rssi", schema.taxonomy()["radio"])
    def test_t039_nested_ie(self):
        sub = b"\x00\x02\x01\x00"
        ml = struct.pack("<H", 0) + bytes([7]) + mb("02:00:00:00:00:99") + sub
        o = wifi(beacon(extra=ext(107, ml), sec=rsn()))
        self.assertEqual(o.get("cap.mld"), "02:00:00:00:00:99"); self.assertEqual(dot11.parse_multilink(ml)["links"], [1])
    def test_t040_ad_fields(self):
        o = ble.parse_ll(ll(ADV), T0)
        self.assertEqual((o.get("adv.name"), o.get("adv.services"), o.get("adv.company")), ("Lab Tag", ["180f"], 0xFFFF))
    def test_t041_raw_lineage(self):
        t = wifi().lineage("radio.snr")
        self.assertEqual([p["field"] for p in t["parents"]], ["radio.rssi", "radio.noise"])
        self.assertTrue(all(p["source"] for p in t["parents"]))
    def test_t042_quality_tracking(self):
        self.assertGreater(wifi().quality(), obs(protocol="wifi").quality())
    def test_t043_compatibility_registry(self):
        self.assertFalse(schema.compatible("ble", "4.x", "adv.sid")); self.assertTrue(schema.compatible("ble", "5.0", "adv.sid"))
        self.assertIsNone(schema.compatible("ble", "5.0", "radio.rssi"))
    def test_t044_missingness(self):
        o = obs()
        self.assertEqual((o.missingness("adv.name"), o.missingness("nope.field")), ("absent", "unsupported"))
        o.errors.append("truncated"); self.assertEqual(o.missingness("adv.name"), "undecoded")

class Recursive(unittest.TestCase):
    def test_t045_enrichment(self):
        f = ct.Frontier(lambda i: i != "stranger", max_depth=2)
        r = f.explore(["ap"], lambda i: [("stranger", 1.0), (i + ".child", 0.9)])
        self.assertEqual([x for x, _ in r["visited"]], ["ap", "ap.child", "ap.child.child"])
    def test_t046_service_discovery(self):
        q = live.mdns_query("_http._tcp.local")
        rr = b"\xc0\x0c" + struct.pack(">HHIH", 12, 1, 120, 7) + b"\x04lab1\xc0\x0c"
        pkt = struct.pack(">6H", 0, 0x8400, 1, 1, 0, 0) + q[12:] + rr
        o, = live.parse_mdns(pkt, "192.168.50.4", T0)
        self.assertEqual(o.get("svc.type"), "_http._tcp.local")
        self.assertTrue(live.in_scope_ip(scope(), "192.168.50.4")); self.assertFalse(live.in_scope_ip(scope(), "8.8.8.8"))
        with self.assertRaises(ValueError):
            live.parse_mdns(struct.pack(">6H", 0, 0, 1, 0, 0, 0) + b"\xc0\x0c\0\0\0\0", "192.168.50.4", T0)
    def test_t047_cross_protocol(self):
        items = [obs(TAG, T0 + 60 * i) for i in range(4)] + [wifi(data_frame(), ts=T0 + 60 * i + 1) for i in range(4)]
        self.assertEqual(gr.co_presence(items, {TAG, STA})[0]["jaccard"], 1.0)
    def test_t048_typed_graph(self):
        with self.assertRaises(ValueError):
            gr.Graph().edge("a", "likes", "b", ["e"])
    def test_t049_reconciliation(self):
        r = gr.reconcile([("6", .9, 100), ("6", .9, 100), ("11", .9, 100)])
        self.assertEqual((r["value"], r["disputed"]), ("6", True))
    def test_t050_failure_propagation(self):
        g = gr.Graph(); g.edge("laptop", "depends_on", "ap", ["e"], .9); g.edge("ap", "depends_on", "router", ["e"], .9)
        self.assertEqual(set(g.impact("router")), {"ap", "laptop"})
    def test_t051_stopping(self):
        r = ct.Frontier(lambda i: True, budget=5, max_depth=99).explore([0], lambda i: [(i + 1, 1.0)])
        self.assertEqual((len(r["visited"]), r["stopped"]), (5, "budget reached"))

class Science(unittest.TestCase):
    def test_t052_multiscale(self):
        e = sg.haar([1, -1] * 32)
        self.assertGreater(e[0]["energy"], 1); self.assertAlmostEqual(e[1]["energy"], 0)
    def test_t053_regime(self):
        a = sg.cusum([0, .1, -.1] * 10 + [5, 5.1, 4.9] * 10)
        self.assertTrue(a and 30 <= a[0] <= 33)
    def test_t054_hypotheses(self):
        h = sg.interference_hypotheses({"neighbors": 12, "retry_rate": .3})
        self.assertEqual(h[0]["cause"], "co_channel_contention"); self.assertIn("test", h[0])
    def test_t055_alternatives(self):
        # the effect is entirely explained by time of day, not by the microwave
        d = [{"night": n, "mw": i % 10 < (2 if n else 8), "retry": 0.1 if n else 0.5} for n in (0, 1) for i in range(40)]
        self.assertEqual(sg.causal_test(d, "mw", "retry")["verdict"], "associated")
        self.assertEqual(sg.causal_test(d, "mw", "retry", "night")["verdict"], "not supported")
    def test_t056_coverage(self):
        m = {"p0": -40, "n": 2.5, "sigma": 4, "range_m": (1, 10)}
        self.assertGreater(sg.coverage(m, 2)["p_covered"], sg.coverage(m, 30)["p_covered"])
        self.assertTrue(sg.coverage(m, 30)["extrapolated"])
        self.assertEqual([g["cell"] for g in sg.coverage_gaps([(1, 0), (80, 0)], [(0, 0)], m)], [(80, 0)])
    def test_t057_channel_counterfactual(self):
        r = sg.plan_channels(["me"], [(1, -40), (6, -50)])
        self.assertEqual(r["plan"]["me"], 11)
    def test_t058_backtest(self):
        r = sg.backtest([float(i) for i in range(40)])
        self.assertTrue(r["useful"] and not r["drift"])

class Optimization(unittest.TestCase):
    def test_t059_information_gain(self):
        ch = {1: {"last": 0, "seen": 100, "changes": 0}, 6: {"last": 0, "seen": 100, "changes": 50}}
        self.assertEqual(ct.information_gain(ch, 600)[0], 6)
    def test_t060_duty_cycle(self):
        d = 0.5
        for _ in range(20):
            d = ct.duty_cycle(d, 0.0)
        self.assertAlmostEqual(d, 0.05, delta=0.01)
    def test_t061_sampling_bias(self):
        c = ct.corrected_counts({1: 100, 6: 100}, {1: 10, 6: 30})
        self.assertAlmostEqual(c[1] / c[6], 3)
    def test_t062_clocks(self):
        f = sg.clock_fit([(0, 5), (100, 105.01), (200, 205.02)])
        self.assertAlmostEqual(f["to_reference"](300), 305.03, places=2)
    def test_t063_dedup(self):
        s = Store(scope()); s.add_all([obs(ts=T0 + i * .1, adv__name="x") for i in range(10)])
        self.assertEqual(s.counts(), {"stored": 1, "received": 10})
    def test_t064_parser_regression(self):
        p = lambda d: ble.parse_ll(d, T0)
        now, _ = verify.golden(p, {"adv": (ll(ADV), None)})
        self.assertEqual(verify.golden(p, {"adv": (ll(ADV), now["adv"])})[1], [])
        self.assertEqual(verify.golden(p, {"adv": (ll(ADV), "0" * 64)})[1], ["adv"])
    def test_t065_fault_isolation(self):
        now = [0.0]; s = ct.Scheduler(clock=lambda: now[0], max_retries=0, breaker=1)
        s.add("bad", lambda: 1 / 0, priority=5); s.add("good", lambda: 1)
        self.assertEqual(s.run_due(), [("good", 1)]); self.assertIn("bad", s.tripped); self.assertEqual(len(s.dead), 1)
        data = pcap.write([(1, b"junk"), (2, beacon())], pcap.LINK_DOT11)
        _, st = ingest.ingest_capture(data)
        self.assertEqual((st["parsed"], sum(st["errors"].values())), (1, 1))

class Integrity(unittest.TestCase):
    def test_t066_signatures(self):
        items = [obs(f"aa:00:00:00:00:0{i}", radio__channel=37) for i in range(4)] + [obs("bb:00:00:00:00:01", radio__channel=38)]
        sig = sg.environment_signature(items)
        self.assertEqual(len(sig["distribution"]), 1); self.assertNotIn("aa:00", str(sig))
    def test_t067_asset_registry(self):
        s = scope(AP)
        self.assertTrue(s.enrolled(AP.upper().replace(":", "-"))); self.assertFalse(s.enrolled(TAG))
    def test_t068_ledger(self):
        s = Store(scope()); s.add(obs()); self.assertTrue(s.verify()["ok"])
        s.db.execute("UPDATE obs SET body=replace(body,'ble','BLE')")
        self.assertFalse(s.verify()["ok"])
    def test_t069_access_retention(self):
        with self.assertRaises(Denied):
            require("viewer", "export")
        s = Store(scope()); s.add(obs()); self.assertEqual(s.apply_retention(T0 + 40 * 86400)["purged"], 1)
        self.assertTrue(s.verify()["ok"])
    def test_t070_query_language(self):
        s = Store(scope()); s.add_all([wifi(), obs(radio__rssi=-90.0)])
        self.assertEqual(len(s.query("radio.rssi>-60 and (sec.mode=WPA3-SAE or protocol=ble)")), 1)
        self.assertEqual(len(s.query("not protocol=ble")), 1)
    def test_t071_benchmark(self):
        r = verify.benchmark(lambda d: ble.parse_ll(d, T0), [ll(ADV)] * 200)
        self.assertEqual(r["items"], 200); self.assertGreater(r["per_second"], 100)
    def test_t072_completion_gates(self):
        s = Store(scope()); s.add(obs(adv__name="x", adv__addr_type="public"))
        f = pv.audit(s.query())
        self.assertTrue(verify.validate_evidence(s, f)["ok"])
        f[0]["evidence"] = ["made-up"]; self.assertFalse(verify.validate_evidence(s, f)["ok"])
