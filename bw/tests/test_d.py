"""tasks 117-156"""
import asyncio, json, threading, types, unittest, urllib.request, urllib.error
from aureonwx import api, verify
from aureonwx.authz import Denied, Scope
from aureonwx.store import Store
from aureonwx.parsers import pcap, radiotap as rt, dot11, ble, sigmf, vendor, ingest, ieee802154
from aureonwx.collect import live
from aureonwx.intel import temporal as tm, graph as gr, control as ct, privacy as pv, signal as sg
from .fx import *

class Wifi(unittest.TestCase):
    def test_t117_radiotap_capture(self):
        meta, body = rt.parse(radiotap(beacon()))
        self.assertEqual((meta["signal"], meta["channel"][0], body), (-48, 2437, beacon()))
        ts, link, frame, _ = next(pcap.read(capture()))
        self.assertEqual((ts, link), (T0, 127))
    def test_t118_frame_control(self):
        o = wifi(data_frame(retry=True))
        self.assertEqual((o.get("frame.type"), o.get("frame.retry"), o.get("frame.protected"), o.get("net.bssid"), o.get("frame.seq")),
                         ("data", True, True, AP, 2))
    def test_t119_ie_registry(self):
        self.assertEqual((dot11.IE_NAMES[48], dot11.EXT_NAMES[108]), ("rsn", "eht_cap"))
        with self.assertRaises(ValueError):
            list(dot11.elements(b"\x00\x09ab"))
    def test_t120_phy_capabilities(self):
        o = wifi(beacon(extra=ie(45, b"\x02" + bytes(25)) + ie(191, bytes(12)) + ext(35, bytes(20)) + ext(108, b"\0\0\x02" + bytes(10)), sec=rsn()))
        self.assertEqual((o.get("cap.phy"), o.get("cap.max_width")), (["HT", "VHT", "HE", "EHT"], 320))
    def test_t121_security(self):
        r = dot11.parse_rsn(rsn(akm=(2, 8), caps=0x80))
        self.assertEqual((r["akm"], r["pmf_capable"], r["pmf_required"]), (["PSK", "SAE"], True, False))
        self.assertEqual(wifi(beacon(sec=rsn(akm=(18,)))).get("sec.mode"), "OWE")
        self.assertEqual(wifi(beacon()).get("sec.mode"), "WEP")
    def test_t122_multilink(self):
        self.assertTrue(wifi(beacon(extra=ext(107, struct.pack("<H", 0) + b"\x07" + mb(AP)), sec=rsn())).get("cap.multi_link"))
    def test_t123_link_telemetry(self):
        o = live.link_telemetry(scope(), "wlan0", run=lambda c: f"Connected to {AP} (on wlan0)\n signal: -55 dBm\n tx bitrate: 866.7 MBit/s\n")
        self.assertEqual((o.get("link.signal"), o.get("link.tx_bitrate")), (-55.0, 866.7))
        self.assertIsNone(live.parse_iw_link("Not connected.", T0))
    def test_t124_wifi_conformance(self):
        full = beacon(sec=rsn(), extra=ie(221, b"\x00\x50\xf2\x04\x10\x4a\x00\x01\x10"))
        for cut in range(10, len(full)):
            dot11.parse(full[:cut], T0)
        self.assertTrue(dot11.parse(full, T0).get("sec.wps"))

class Bluetooth(unittest.TestCase):
    def test_t125_ad_registry(self):
        self.assertEqual(ble.AD_TYPES[0xFF], "manufacturer")
        self.assertEqual(ble.parse_ll(ll(ad(0x77, b"z")), T0).unknown[0]["id"], "77")
    def test_t126_extended(self):
        o = ble.parse_ll(ll_ext(extended()), T0)
        self.assertEqual((o.kind, o.subject, o.get("adv.sid"), o.get("adv.secondary_phy"), o.get("adv.name")),
                         ("extended", TAG, 5, "2M", "Lab Tag"))
    def test_t127_periodic(self):
        o = ble.parse_extended(extended(sync=True), T0, periodic=True)
        self.assertEqual((o.kind, o.get("adv.periodic_interval")), ("periodic", 100.0))
    def test_t128_scan_response(self):
        a = ble.parse_ll(ll(ad(1, b"\x06")), T0); b = ble.parse_ll(ll(ad(9, b"late name"), ptype=4), T0 + .01)
        merged = ble.merge_scan_responses([a, b])
        self.assertEqual((len(merged), merged[0].get("adv.name"), merged[0].get("adv.ad_types")), (1, "late name", [1, 9]))
    def test_t129_plugins(self):
        vendor.company(0x1234)(lambda d: 1 / 0)
        try:
            self.assertEqual(vendor.decode(vendor.COMPANY, 0x1234, b"")["format"], "error")
        finally:
            del vendor.COMPANY[0x1234]
        ib = vendor.apple(b"\x02\x15" + bytes(range(16)) + b"\x00\x01\x00\x02\xc5")
        self.assertEqual((ib["format"], ib["major"], ib["minor"], ib["power"]), ("ibeacon", 1, 2, -59))
    def test_t130_eir(self):
        o = ble.parse_eir(STA, ad(9, b"headset") + bytes(20), T0, cod=0x240404)
        self.assertEqual((o.get("adv.name"), ble.class_of_device(o.get("cap.class_of_device"))["major"]), ("headset", "audio_video"))
    def test_t131_gatt(self):
        class Client:
            def __init__(self, a):
                ch = types.SimpleNamespace(uuid="00002a26-0000-1000-8000-00805f9b34fb", properties=["read"])
                self.services = [types.SimpleNamespace(uuid="0000180a-0000-1000-8000-00805f9b34fb", characteristics=[ch])]
            async def __aenter__(self): return self
            async def __aexit__(self, *a): pass
            async def read_gatt_char(self, c): return bytearray(b"3.1")
        o = asyncio.run(live.read_gatt(scope(), TAG, Client))
        self.assertEqual(o.get("x.firmware"), "3.1")
        with self.assertRaises(PermissionError):
            asyncio.run(live.read_gatt(scope(AP), TAG, Client))
    def test_t132_bt_conformance(self):
        full = ll_ext(extended())
        for cut in range(len(full)):
            try:
                ble.parse_ll(full[:cut], T0)
            except ValueError:
                pass
        self.assertTrue(ble.parse_ll(ll(b"\x05\x09a"), T0).errors)

class Radio(unittest.TestCase):
    def test_t133_sigmf(self):
        d = iq(); o, = sigmf.ingest(sigmf_meta(d), d)
        self.assertEqual((o.protocol, o.get("sig.center_freq")), ("sdr", 2.44e9))
        with self.assertRaises(ValueError):
            sigmf.ingest(sigmf_meta(d), d[:-8])
    def test_t134_provenance(self):
        d = iq(); o, = sigmf.ingest(sigmf_meta(d), d)
        self.assertEqual(o.get("sig.features")["recorder"], "fixture"); self.assertEqual(len(o.get("sig.sha512")), 128)
        self.assertEqual(o.lineage("sig.occupancy")["parents"][0]["field"], "sig.features")
    def test_t135_calibration(self):
        c = sigmf.Calibration(); c.register("rx", 3.0, 0.5, valid_from=10)
        self.assertEqual(c.apply("rx", -50, 20), (-47.0, 0.5, True)); self.assertFalse(c.apply("rx", -50, 5)[2])
    def test_t136_spectral(self):
        f = sigmf.features(sigmf.samples(iq(), "cf32_le"), 1e6)
        self.assertAlmostEqual(f["peak_hz"], 125000, delta=4000); self.assertLess(f["bandwidth_hz"], 30000)
    def test_t137_uncertainty(self):
        a, b = sigmf.quality_uncertainty([-50] * 4, 1), sigmf.quality_uncertainty([-50] * 400, 1)
        self.assertGreaterEqual(a["std_uncertainty"], b["std_uncertainty"]); self.assertEqual(sigmf.quality_uncertainty([])["n"], 0)
    def test_t138_occupancy(self):
        self.assertEqual(sigmf.occupancy([1.0] * 90 + [1000.0] * 10), 0.1)
    def test_t139_modulation(self):
        r = sigmf.modulation_family(sigmf.samples(iq(), "cf32_le"))
        self.assertEqual((r["family"], r["layer"]), ("unmodulated_carrier", "inferred"))
    def test_t140_sdr_compat(self):
        self.assertEqual(sigmf.samples(b"\xff\x7f", "cu8"), [complex(127.5 / 128, -0.5 / 128)])
        self.assertEqual(sigmf.samples(struct.pack("<hh", 16384, 0), "ci16_le"), [0.5 + 0j])
        with self.assertRaises(ValueError):
            sigmf.samples(b"", "rf64_be")

class RecursiveMeta(unittest.TestCase):
    def test_t141_tree(self):
        t = ct.expand_tree({"a": {"b": [1]}})
        self.assertEqual(t, [("a.b[0]", "int", 1)])
        self.assertEqual(len(ct.expand_tree(list(range(5000)), max_nodes=10)), 10)
    def test_t142_ontology(self):
        o = obs(link__signal=-50.0)
        self.assertEqual((ct.concept_of("radio.rssi"), ct.concept_value(o, "signal_strength")), ("signal_strength", -50.0))
    def test_t143_field_changes(self):
        c = tm.changes([obs(ts=1, adv__name="a"), obs(ts=2, adv__name="b"), obs(ts=3, adv__name="a")])
        self.assertEqual(len(c), 2)
    def test_t144_contradictions(self):
        r = gr.contradictions([obs(ts=1, sensor="n", sec__mode="open"), obs(ts=2, sensor="s", sec__mode="WPA3-SAE")])
        self.assertEqual(r[0]["sensors"], ["n", "s"])
    def test_t145_relationships(self):
        s = scope(); s.enroll(TAG, "a", asset="x"); s.enroll(STA, "b", asset="x")
        g = gr.build([obs(TAG), obs(STA)], s)
        self.assertEqual(g.explain(STA, "same_asset", TAG)["evidence"], ["enrollment:x"])
    def test_t146_exposure_classes(self):
        self.assertEqual({f["category"] for f in pv.audit([ble.parse_ll(ll(ADV), T0)])} & {"identity", "capability"}, {"identity", "capability"})
    def test_t147_adaptive_enrichment(self):
        r = ct.Frontier(lambda i: True, min_value=0.5).explore(["s"], lambda i: [("low", 0.1), ("high", 0.9)] if i == "s" else [])
        self.assertEqual(([x for x, _ in r["visited"]], r["stopped"]), (["s", "high"], "remaining items below value threshold"))
    def test_t148_derived_versions(self):
        o = obs(radio__rssi=-40.0); o.derive("radio.snr", 1.0, ["radio.rssi"], version="2")
        self.assertEqual(o.lineage("radio.snr")["version"], "2")

class Operations(unittest.TestCase):
    def test_t149_capability_negotiation(self):
        r = live.negotiate(["wifi", "sdr"], {"wifi_scan": True, "sdr_tool": False})
        self.assertEqual(r, {"granted": ["wifi"], "unavailable": ["sdr"]})
        self.assertEqual(live.capabilities(which=lambda n: None, sys_root="/nonexistent")["wifi_scan"], False)
    def test_t150_permission(self):
        for s in (Scope({}), Scope({"owner": "a"}), scope(expires=1.0)):
            with self.assertRaises(Denied):
                live.scan_wifi(s, "wlan0", run=lambda c: self.fail("ran without permission"))
    def test_t151_field_retention(self):
        s = Store(scope()); s.add(obs(adv__name="n", radio__rssi=-40.0))
        self.assertEqual(s.apply_retention(T0 + 8 * 86400)["fields_removed"], 1)
        o, = s.query(); self.assertEqual((o.get("adv.name"), o.get("radio.rssi")), (None, -40.0)); self.assertTrue(s.verify()["ok"])
    def test_t152_query_api(self):
        s = Store(scope()); s.add(wifi())
        srv = api.serve(s, {"v" * 20: "viewer"}, port=0)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{srv.server_address[1]}"
        get = lambda p, t="v" * 20: urllib.request.urlopen(urllib.request.Request(base + p, headers={"Authorization": "Bearer " + t}), timeout=5)
        try:
            self.assertEqual(len(json.load(get("/observations?q=protocol%3Dwifi"))), 1)
            for path, tok, code in (("/observations", "wrong", 401), ("/export", "v" * 20, 403), ("/observations?q=((", "v" * 20, 400)):
                with self.assertRaises(urllib.error.HTTPError) as e:
                    get(path, tok)
                self.assertEqual(e.exception.code, code); e.exception.close()
        finally:
            srv.shutdown(); srv.server_close()
    def test_t153_event_schema(self):
        s = Store(scope()); got = []
        s.listeners.append(lambda i, o: got.append(json.loads(api.event(i, o))))
        s.add(obs())
        self.assertEqual((got[0]["type"], got[0]["version"], got[0]["data"]["protocol"]), ("observation", 1, "ble"))
    def test_t154_fuzz(self):
        for parser, corpus in ((lambda d: dot11.parse(d, T0), [beacon(sec=rsn()), probe(), data_frame()]),
                               (lambda d: ble.parse_ll(d, T0), [ll(ADV), ll_ext(extended())]),
                               (ingest.ingest_capture, [capture()]),
                               (lambda d: ieee802154.parse(d, T0), [struct.pack("<HBHHH", 0x8841, 1, 2, 3, 4) + bytes(8)]),
                               (lambda d: live.parse_mdns(d, "10.0.0.1", T0), [live.mdns_query()])):
            r = verify.fuzz(parser, corpus, 1500, seed=7)
            self.assertEqual(r["crashes"][:1], [])
    def test_t155_profiling(self):
        s = Store(scope())
        r = verify.benchmark(s.add, [obs(ts=T0 + i * 2) for i in range(300)])
        self.assertLess(r["peak_bytes"], 50_000_000); self.assertGreater(r["per_second"], 50)
    def test_t156_end_to_end(self):
        s = Store(scope()); o, st = ingest.ingest_capture(capture()); s.add_all(o)
        f = pv.audit(s.query()); self.assertTrue(f)
        self.assertTrue(verify.validate_evidence(s, f)["ok"])

def ll_ext(payload):
    return struct.pack("<I", ble.ADV_AA) + bytes([0x47, len(payload)]) + payload + b"\0\0\0"
