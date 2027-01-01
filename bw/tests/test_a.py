"""tasks 001-037"""
import math, random, unittest
from aureonwx.schema import Observation, completeness
from aureonwx.authz import Denied, encrypt, decrypt
from aureonwx.store import Store
from aureonwx.parsers import ble, ieee802154, ingest
from aureonwx.collect import live
from aureonwx.intel import signal as sg, temporal as tm, graph as gr, control as ct
from .fx import *

class Core(unittest.TestCase):
    def test_t001_discovery(self):
        text = f"BSS {AP}(on wlan0)\n\tfreq: 2437\n\tsignal: -50.00 dBm\n\tcapability: ESS Privacy (0x0411)\n\tSSID: labnet\n\tRSN:\t * Version: 1\n\t\t * Authentication suites: PSK SAE\n"
        o, = live.scan_wifi(scope(), "wlan0", run=lambda c: text)
        self.assertEqual((o.get("radio.channel"), o.get("sec.mode")), (6, "WPA2/WPA3-transition"))
        c, = live.parse_bluetoothctl("[NEW] Device AA:BB:CC:00:11:22 Speaker\n[CHG] Device AA:BB:CC:00:11:22 RSSI: -60", T0)
        self.assertEqual((c.get("adv.name"), c.get("radio.rssi")), ("Speaker", -60.0))
        with self.assertRaises(ValueError):
            live.scan_wifi(scope(), "-evil;rm", run=lambda c: "")
    def test_t001_legacy_wpa_not_mislabelled(self):
        text = f"BSS {AP}(on wlan0)\n\tcapability: ESS Privacy (0x0411)\n\tWPA:\t * Version: 1\n\t\t * Authentication suites: PSK\n"
        self.assertEqual(live.parse_iw_scan(text, T0)[0].get("sec.mode"), "WPA")
    def test_t002_protocol(self):
        o = wifi()
        self.assertEqual((o.get("frame.subtype"), o.get("net.ssid"), o.get("sec.mode")), ("beacon", "labnet", "WPA3-SAE"))
    def test_t003_metadata(self):
        o = wifi()
        self.assertEqual((o.get("radio.snr"), o.get("time.tsf"), o.get("net.beacon_interval")), (47.0, 12345, 100))
        self.assertEqual(len(o.raw_sha256), 64)
    def test_t004_temporal(self):
        a = tm.Archive(); a.take([wifi()], T0); a.take([wifi(), wifi(beacon(channel=11, sec=rsn()), ts=T0 + 10)], T0 + 20)
        self.assertEqual(a.diff(0, 1)["changed"][AP]["radio.channel"], [6, 11])
    def test_t005_relational(self):
        g = gr.build([wifi(), wifi(data_frame(), ts=T0 + 1)])
        self.assertIn(AP, g.neighbors(STA, "associated_with"))
    def test_t006_signal(self):
        load = sg.channel_load([wifi(), wifi(data_frame(retry=True), ts=T0 + 1)])
        self.assertEqual(load[("2.4", 6)]["retry_rate"], 0.5)
        self.assertEqual(sg.stats([1, 2, 3])["median"], 2)
    def test_t007_patterns(self):
        b = tm.Baseline()
        for v in [-50, -51, -49, -50, -52, -48, -50, -51]:
            b.learn("ap", v)
        self.assertTrue(b.anomalous("ap", -80)); self.assertFalse(b.anomalous("ap", -50))
    def test_t008_predictive(self):
        m = sg.Holt()
        for v in range(30):
            m.update(float(v))
        self.assertAlmostEqual(m.forecast()["mean"], 30, delta=1.0)
    def test_t009_spatial(self):
        m = sg.fit_path_loss([(d, -40 - 25 * math.log10(d)) for d in (1, 2, 5, 10)])
        self.assertAlmostEqual(m["n"], 2.5)
    def test_t010_infrastructure(self):
        s = Store(scope()); s.add_all([wifi(), wifi(data_frame(), ts=T0 + 5)])
        seen = []; s.replay(seen.append)
        self.assertEqual(len(seen), 2); self.assertEqual(len(s.query("frame.type=data")), 1)
        with self.assertRaises(ValueError):
            s.query("protocol=wifi or (")
    def test_t011_automation(self):
        now = [0.0]; sch = ct.Scheduler(clock=lambda: now[0]); calls = []
        def flaky():
            calls.append(1)
            if len(calls) < 3:
                raise OSError("busy")
            return "ok"
        sch.add("wifi", flaky)
        out = []
        for now[0] in (0, 1, 3):
            out += sch.run_due()
        self.assertEqual(out, [("wifi", "ok")])
    def test_t012_security(self):
        s = scope(AP); o = s.minimize(obs(TAG, adv__name="Alice phone"))
        self.assertTrue(o.subject.startswith("anon-")); self.assertEqual(o.get("adv.name"), "[redacted]")
        self.assertNotEqual(s.pseudonym(TAG, T0), s.pseudonym(TAG, T0 + 86400 * 2))
        blob = encrypt(b"secret", "a long passphrase")
        self.assertNotIn(b"secret", blob); self.assertEqual(decrypt(blob, "a long passphrase"), b"secret")
    def test_t012_stranger_on_my_network(self):
        s = scope(AP); o = s.minimize(wifi(data_frame(sta="02:de:ad:be:ef:01")))
        self.assertTrue(o.subject.startswith("anon-")); self.assertEqual(o.get("net.bssid"), AP)
        self.assertNotIn("02:de:ad:be:ef:01", str(o.to_dict()))
    def test_t013_radio_expansion(self):
        frame = struct.pack("<HBHHH", 0x8841, 1, 0x1a62, 0x0000, 0x1234) + bytes([0x08, 0x00]) + bytes(8)
        o = ieee802154.parse(frame, T0)
        self.assertEqual((o.protocol, o.subject, o.get("net.pan_id")), ("zigbee", "1234", 0x1a62))
        thread = struct.pack("<HBHHH", 0x8841, 1, 0x1a62, 0, 0x1234) + bytes([0x7a, 0x33]) + bytes(6)
        self.assertEqual(ieee802154.parse(thread, T0).protocol, "thread")
        m = ble.parse_ll(ll(ad(0x16, b"\xf6\xff" + struct.pack("<BHHHB", 0, 3840, 0xFFF1, 0x8000, 0))), T0)
        self.assertEqual((m.get("x.matter_discriminator"), m.get("x.matter_vendor")), (3840, 0xFFF1))
    def test_t014_validation(self):
        got, st = ingest.ingest_capture(capture())
        self.assertEqual((st["packets"], st["parsed"], st["errors"]), (3, 3, {}))

class Advanced(unittest.TestCase):
    def test_t015_families(self):
        o = wifi(beacon(extra=ie(45, b"\x02" + bytes(25)) + ext(35, bytes(20)), sec=rsn()))
        self.assertTrue({"wifi6", "wifi4"} <= set(sg.families(o)))
    def test_t016_baseline(self):
        b = tm.Baseline(); b.learn("k", 1.0)
        self.assertIsNone(b.anomalous("k", 100.0))
    def test_t017_interference(self):
        top = sg.interference_hypotheses({"noise_dbm": -70, "occupancy": 0.7})[0]
        self.assertEqual((top["cause"], top["layer"]), ("non_wifi_interference", "inferred"))
    def test_t018_events(self):
        ev = [(t, "microwave") for t in range(0, 500, 100)] + [(t + 2, "retry_spike") for t in range(0, 500, 100)]
        self.assertEqual(sg.correlate_events(ev)[0]["first"], "microwave")
    def test_t019_topology(self):
        self.assertEqual(gr.build([wifi(data_frame())]).topology(), {AP: [STA]})
    def test_t020_causal(self):
        d = [{"mw": i % 2 == 0, "retry": 0.5 if i % 2 == 0 else 0.1} for i in range(40)]
        self.assertEqual(sg.causal_test(d, "mw", "retry")["verdict"], "associated")
        flat = [{"mw": i % 2 == 0, "retry": 0.2} for i in range(40)]
        self.assertEqual(sg.causal_test(flat, "mw", "retry")["verdict"], "not supported")
    def test_t021_fusion(self):
        f = sg.fuse([(-50, 1), (-52, 1)]); self.assertEqual(f["value"], -51); self.assertTrue(f["consistent"])
    def test_t022_uncertainty(self):
        self.assertFalse(sg.fuse([(-50, 1), (-80, 1)])["consistent"])
    def test_t023_change(self):
        c = tm.changes([obs(ts=T0, x__firmware="1.0"), obs(ts=T0 + 9, x__firmware="1.1")])
        self.assertEqual((c[0]["before"], c[0]["after"]), ("1.0", "1.1"))
    def test_t024_resources(self):
        self.assertLess(ct.duty_cycle(0.5, 1.0, battery=0.1), 0.5)
        self.assertGreater(ct.duty_cycle(0.5, 1.0), 0.5)
    def test_t025_evolution(self):
        p = ct.field_phylogeny([obs(ts=1, adv__name="a"), obs(ts=9, adv__name="a")])
        self.assertEqual(p[("ble", "adv.name")], {"first": 1, "last": 9, "count": 2})
    def test_t026_knowledge_graph(self):
        g = gr.build([wifi()]); d = g.to_dict()
        self.assertEqual(g.explain(AP, "advertises", "ssid:labnet")["layer"], "observed"); self.assertTrue(d["edges"][0]["evidence"])
        with self.assertRaises(ValueError):
            g.edge("a", "advertises", "b", [])
    def test_t027_simulation(self):
        r = sg.plan_channels(["x", "y", "z"], [(1, -85)])
        self.assertEqual(set(r["plan"].values()), {1, 6, 11}); self.assertEqual(r["layer"], "hypothetical")
    def test_t028_self_audit(self):
        rng = random.Random(1)
        s = [10 + rng.gauss(0, .1) for _ in range(40)] + [10 + rng.gauss(0, 8) for _ in range(40)]
        self.assertTrue(sg.backtest(s)["drift"])
    def test_t029_privacy_aggregation(self):
        r = sg.private_counts({"big": 500, "tiny": 1}, epsilon=2, rng=random.Random(3))
        self.assertIn("big", r); self.assertNotIn("tiny", r)
    def test_t030_exports(self):
        s = Store(scope()); s.add(obs(adv__name="=HYPERLINK(1)"))
        self.assertIn("'=HYPERLINK", s.export("csv")); self.assertTrue(s.export("jsonl").endswith("\n"))

class History(unittest.TestCase):
    def test_t031_snapshots(self):
        a = tm.Archive(); x = a.take([wifi()], T0); y = a.take([wifi()], T0 + 1)
        self.assertEqual((x["digest"], y["parent"]), (y["digest"], x["digest"]))
    def test_t032_reconstruction(self):
        items = [obs(ts=10, x__firmware="1"), obs(ts=20, x__firmware="2")]
        self.assertEqual(tm.state_at(items, 15)[TAG]["fields"]["x.firmware"], "1")
    def test_t033_time_separation(self):
        o = obs(ts=10, x__firmware="1"); o.observed_ts = 100
        self.assertIn(TAG, tm.state_at([o], 50)); self.assertNotIn(TAG, tm.state_at([o], 50, valid_time=False))
    def test_t034_config_evolution(self):
        c = tm.changes([wifi(), wifi(beacon(channel=1, sec=rsn()), ts=T0 + 1, freq=2412)], names={"radio.channel"})
        self.assertEqual(len(c), 1)
    def test_t035_historical_anomaly(self):
        b = tm.Baseline(min_samples=4)
        for v in (10, 10, 11, 9, 10):
            b.learn((AP, "load"), v)
        self.assertGreater(b.score((AP, "load"), 40), 3.5)
    def test_t036_lineage(self):
        r = tm.revisions([obs(ts=1, x__firmware="1"), obs(ts=2, x__firmware="2")], TAG, "x.firmware")
        self.assertEqual(r[1]["parent"], r[0]["rev"])
    def test_t037_long_baseline(self):
        b = tm.Baseline(window=10)
        for v in range(100):
            b.learn("k", v)
        self.assertEqual(b.data["k"], list(range(90, 100)))
