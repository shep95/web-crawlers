"""tasks 073-116"""
import unittest
from aureonwx import schema
from aureonwx.schema import Observation
from aureonwx.parsers import ble
from aureonwx.intel import temporal as tm, graph as gr, privacy as pv, signal as sg
from .fx import *

def finding(o):
    return {f["rule"] for f in pv.audit([o])}

class Leakage(unittest.TestCase):
    def test_t073_taxonomy(self):
        self.assertTrue(all(r[0] in pv.TAXONOMY for r in pv.RULES.values()))
    def test_t074_ble_audit(self):
        self.assertTrue({"ble-static-address", "ble-name", "ble-mfg-data", "ble-tx-power"} <= finding(ble.parse_ll(ll(ADV), T0)))
    def test_t075_wifi_audit(self):
        self.assertIn("wifi-open", finding(wifi(beacon(privacy=False))))
        self.assertIn("wifi-pmf-off", finding(wifi(beacon(sec=rsn(akm=(2,), caps=0)))))
        self.assertIn("wifi-probe-ssid", finding(wifi(probe())))
        self.assertIn("wifi-legacy-crypto", finding(wifi(beacon(sec=rsn(akm=(2,), pairwise=(2,))))))
    def test_t076_stable_fields(self):
        r = pv.field_stability([obs(ts=T0 + i, adv__name="same", radio__rssi=-50.0 - i) for i in range(5)], scope())
        self.assertIn((TAG, "adv.name"), r); self.assertNotIn((TAG, "radio.rssi"), r)
    def test_t077_capability_inventory(self):
        self.assertIn("adv.services", pv.disclosure_inventory([ble.parse_ll(ll(ADV), T0)])[TAG]["disclosed"])
    def test_t078_unknown_fields(self):
        r = pv.classify_unknown([ble.parse_ll(ll(ADV), T0), ble.parse_ll(ll(ADV), T0 + 1)])
        self.assertEqual(r[("manufacturer", "ffff")]["looks"], "constant")

class SideChannel(unittest.TestCase):
    def test_t079_timing(self):
        self.assertEqual(pv.timing_leakage([i * .1 for i in range(20)])["verdict"], "regular")
    def test_t080_rssi(self):
        self.assertEqual(pv.rssi_risk([-45] * 10)["risk"], "high")
    def test_t081_behavior(self):
        items = [obs(s, T0 + b * 10 + k * .1) for b, n in enumerate([1, 5, 2, 8, 3, 9]) for s in (TAG, STA) for k in range(n)]
        self.assertAlmostEqual(pv.behavior_correlation(items, scope())[0]["correlation"], 1.0)
        self.assertEqual(pv.behavior_correlation(items, scope(TAG)), [])
    def test_t082_paired_audit(self):
        r = pv.paired_audit([(TAG, STA, {"secure_connections": False, "authenticated": True})], scope())
        self.assertEqual(r[0]["issues"], ["legacy pairing"])
        with self.assertRaises(PermissionError):
            pv.paired_audit([(TAG, "00:00:00:00:00:01", {})], scope())
    def test_t083_randomization(self):
        bad = [obs(f"4{i}:00:00:00:00:01", T0 + i * 600, adv__name="my-watch") for i in range(4)]
        good = [obs(f"4{i}:00:00:00:00:01", T0 + i * 600) for i in range(4)]
        self.assertFalse(pv.randomization_test(bad)["effective"]); self.assertTrue(pv.randomization_test(good)["effective"])
    def test_t084_uncertainty(self):
        u = sg.fuse([(0.8, 0.1), (0.6, 0.2)])
        self.assertTrue(0.6 < u["value"] < 0.8 and u["std"] < 0.1)

A = lambda ts, *r: (ts, TAG, [{"rule": x} for x in r])

class HistoricalLeakage(unittest.TestCase):
    def test_t085_timeline(self):
        t = tm.exposure_timeline([A(1, "ble-name"), A(2), A(3, "ble-name")])
        self.assertEqual([(e["opened"], e["closed"]) for e in t], [(1, 2), (3, None)])
    def test_t086_firmware(self):
        r = tm.compare_firmware({"1.10": [{"rule": "b"}], "1.9": [{"rule": "a"}]})
        self.assertEqual(r[0], {"from": "1.9", "to": "1.10", "added": ["b"], "fixed": ["a"]})
    def test_t087_regression(self):
        r = tm.regressions(tm.exposure_timeline([A(1, "x"), A(2), A(3, "x")]))
        self.assertEqual(r[0]["returned_at"], 3)
    def test_t088_clusters(self):
        c = tm.cluster_patterns({"a": ["1", "2"], "b": ["1", "2"], "c": ["9"]})
        self.assertEqual([x["members"] for x in c], [["a", "b"], ["c"]])
    def test_t089_trend(self):
        self.assertEqual(tm.trend([(i, 10 - i) for i in range(6)])["verdict"], "falling")
        self.assertEqual(tm.trend([(0, 1)])["verdict"], "insufficient data")
    def test_t090_mitigation_history(self):
        t = tm.exposure_timeline([A(1, "x"), A(5)])
        self.assertEqual(tm.mitigation_history(t, [(3, TAG, "x", "renamed")])[0]["status"], "held")

class CrossLeakage(unittest.TestCase):
    def test_t091_classic_ble(self):
        r = pv.compare_classic_ble(pv.audit([ble.parse_eir(STA, ad(9, b"car"), T0), ble.parse_ll(ll(b""), T0)]))
        self.assertLessEqual(r["bt_classic"]["score"], 100); self.assertIn("classic-discoverable", r["bt_classic"]["rules"])
    def test_t092_wifi_bt(self):
        items = [obs(TAG, T0 + 60 * i) for i in range(3)] + [obs(AP, T0 + 60 * i, "wifi") for i in range(3)]
        self.assertEqual(gr.co_presence(items, {TAG, AP})[0]["layer"], "inferred")
    def test_t093_iot_inventory(self):
        o = obs("192.168.50.9", protocol="matter", svc__txt={"VP": "1+2"})
        self.assertIn("svc.txt", pv.disclosure_inventory([o])["192.168.50.9"]["disclosed"])
    def test_t094_inconsistency(self):
        s = scope(); s.enroll(TAG, "a", asset="cam"); s.enroll(AP, "b", asset="cam")
        r = pv.config_inconsistency([obs(TAG, x__firmware="1"), obs(AP, protocol="wifi", x__firmware="2")], s)
        self.assertEqual(r[0]["field"], "x.firmware")
    def test_t095_shared_infra(self):
        g = gr.build([wifi(data_frame()), wifi(data_frame(sta="02:aa:bb:cc:dd:03"))])
        self.assertEqual(len(gr.shared_infrastructure(g)[AP]), 2)
    def test_t096_posture(self):
        self.assertEqual(pv.score([]), 100); self.assertLess(pv.score(pv.audit([wifi(beacon(privacy=False))])), 70)

class Lab(unittest.TestCase):
    def test_t097_synthetic(self):
        self.assertEqual(pv.synthesize(6, seed=4)[1], pv.synthesize(6, seed=4)[1])
    def test_t098_harness(self):
        o, t = pv.synthesize(40)
        r = pv.evaluate(o, t); self.assertEqual((r["precision"], r["recall"]), (1.0, 1.0))
    def test_t099_randomized_benchmark(self):
        r = pv.randomization_test([obs("40:00:00:00:00:01", T0), obs("40:00:00:00:00:01", T0 + 4000)])
        self.assertEqual((r["rotations"], r["effective"]), (0, False))
    def test_t100_recommendations(self):
        r = pv.recommend(pv.audit([wifi(beacon(privacy=False)), ble.parse_ll(ll(ADV), T0)]))
        self.assertEqual(r[0]["rule"], "wifi-open"); self.assertTrue(r[0]["advice"])
    def test_t101_aggregation_experiment(self):
        import random
        errs = [abs(sg.private_counts({"a": 100}, e, rng=random.Random(i))["a"] - 100) for e in (0.1, 10) for i in range(50)]
        self.assertGreater(sum(errs[:50]), sum(errs[50:]))
    def test_t102_reproducibility(self):
        self.assertEqual(pv.evaluate(*pv.synthesize(9, 2))["digest"], pv.evaluate(*pv.synthesize(9, 2))["digest"])

class Governance(unittest.TestCase):
    def test_t103_rules_engine(self):
        pv.rule("test-appearance", "capability", "low", ("ble",), "x")(lambda o: o.get("adv.appearance") == 1)
        try:
            self.assertIn("test-appearance", finding(obs(adv__appearance=1)))
        finally:
            del pv.RULES["test-appearance"]
    def test_t104_risk_classification(self):
        f = pv.audit([wifi(beacon(privacy=False))])[0]
        self.assertEqual(f["severity"], "critical"); self.assertTrue(f["evidence"])
    def test_t105_vulnerability(self):
        s = scope(); s.enroll(TAG, "t", product="tag", firmware="1.2")
        adv = [{"id": "LAB-1", "product": "tag", "fixed_in": "1.10", "source": "fixture"}]
        self.assertEqual(len(pv.correlate_vulnerabilities([obs(), obs(ts=T0 + 1)], adv, s)), 1)
        self.assertEqual(pv.correlate_vulnerabilities([obs(x__firmware="2.0")], adv, s), [])
    def test_t106_alerts(self):
        got = []; a = pv.Alerts("high", got.append)
        a.feed(wifi(beacon(privacy=False))); a.feed(wifi(beacon(privacy=False), ts=T0 + 1))
        self.assertEqual([f["rule"] for f in got], ["wifi-open"])
    def test_t107_mitigation_verify(self):
        self.assertEqual(pv.verify_mitigation("ble-name", TAG, [])["status"], "unverified")
        self.assertEqual(pv.verify_mitigation("ble-name", TAG, [obs(adv__name="n")])["status"], "still exposed")
        self.assertEqual(pv.verify_mitigation("ble-name", TAG, [obs()])["status"], "not observed")
    def test_t108_reports(self):
        r = pv.report([wifi()], scope(), 1.0)
        self.assertEqual(r["sha256"], pv.report([wifi()], scope(), 1.0)["sha256"]); self.assertIn("limits", r)

class Foundations(unittest.TestCase):
    def test_t109_canonical_schema(self):
        o = wifi(); self.assertEqual(Observation.from_dict(o.to_dict()).digest(), o.digest())
        with self.assertRaises(TypeError):
            obs().set("radio.rssi", "loud")
    def test_t110_namespaces(self):
        with self.assertRaises(ValueError):
            schema.register("bogus.field", int)
    def test_t111_types_units(self):
        self.assertAlmostEqual(schema.convert(schema.convert(-30, "dBm", "mW"), "mW", "dBm"), -30)
        with self.assertRaises(ValueError):
            schema.register("radio.rssi", int, "dB")
    def test_t112_versions(self):
        self.assertTrue(schema.compatible("wifi", "802.11be", "cap.mld")); self.assertFalse(schema.compatible("wifi", "802.11ax", "cap.mld"))
    def test_t113_provenance(self):
        o = obs(radio__rssi=-40.0, radio__noise=-90.0)
        o.derive("radio.snr", 50.0, ["radio.rssi", "radio.noise"])
        self.assertEqual(len(o.lineage("radio.snr")["parents"]), 2)
        with self.assertRaises(KeyError):
            o.derive("radio.freq", 1.0, ["radio.channel"])
    def test_t114_unknown_preserved(self):
        o = wifi(beacon(extra=ie(200, b"\xde\xad"), sec=rsn()))
        self.assertEqual(o.unknown, [{"kind": "ie", "id": "200", "hex": "dead"}])
    def test_t115_migration(self):
        o = Observation.from_dict({"schema": 1, "protocol": "ble", "subject": "a", "ts": 5, "extra": [1]})
        self.assertEqual((o.schema, o.unknown, o.observed_ts), (3, [1], 5))
        with self.assertRaises(ValueError):
            Observation.from_dict({"schema": 99, "protocol": "ble", "subject": "a", "ts": 5})
    def test_t116_quality_score(self):
        self.assertTrue(0 <= obs().quality() < ble.parse_ll(ll(ADV), T0, rssi=-40).quality() <= 1)
