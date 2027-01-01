"""the whole thing as one body: three days of captures go in, one joined picture comes out."""
import ast, asyncio, contextlib, io, json, os, pathlib, sys, tempfile, threading, types, unittest, urllib.request
from unittest import mock
from aureonwx import api
from aureonwx.__main__ import main
from aureonwx.authz import decrypt
from aureonwx.engine import Organism
from aureonwx.store import Store
from aureonwx.parsers import pcap, ble
from aureonwx.collect import live
from .fx import *

NEIGHBOR = "02:99:99:99:99:99"
DAY = 86400.0

def day(n, secure):
    """your router (open unless secure), your client, your tag, and one stranger."""
    at = T0 + n * DAY
    wifi_rows = []
    for i in range(6):
        sec = rsn() if secure else None
        wifi_rows += [(at + i * 2, radiotap(beacon(sec=sec, privacy=secure), noise=-80)),
                      (at + i * 2 + .3, radiotap(data_frame(retry=i % (2 if n else 6) == 0))),
                      (at + i * 2 + .6, radiotap(beacon(ssid=b"theirs", bssid=NEIGHBOR, sec=rsn(akm=(2,))), signal=-70))]
    tag = [(at + i, ll(ADV)) for i in range(8)]
    tag.append((at + 9, ll(ad(1, b"\x06") + ad(9, b"Lab Tag"), addr="4a:00:00:00:00:01")))
    return pcap.write(wifi_rows, pcap.LINK_RADIOTAP), pcap.write(tag, pcap.LINK_BLE)

def cli(*args):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
        main(list(args))
    return buf.getvalue()

class Body(unittest.TestCase):
    def setUp(self):
        self.old = os.getcwd(); self.tmp = tempfile.TemporaryDirectory(); os.chdir(self.tmp.name)

    def tearDown(self):
        os.chdir(self.old); self.tmp.cleanup()

    def scenario(self):
        cli("init", "tester")
        for ident, label in ((AP, "router"), (STA, "laptop"), (TAG, "tag")):
            cli("enroll", ident, label, "--asset", "desk" if ident != AP else "net", "--product", "kit", "--firmware", "1.0")
        cli("pair", STA, TAG, "--legacy")
        Path("adv.json").write_text(json.dumps([{"id": "LAB-1", "product": "kit", "fixed_in": "2.0"}]))
        cli("advisories", "adv.json")
        for d, s in ((1, -45), (2, -52), (5, -63), (10, -70)):
            cli("survey", str(d), str(s))
        cli("calibrate", "north", "1.5", "0.5")
        for n, secure in ((0, False), (1, True), (2, False)):
            w, b = day(n, secure)
            Path("w.pcap").write_bytes(w); Path("b.pcap").write_bytes(b)
            cli("ingest", "w.pcap", "--sensor", "north"); cli("ingest", "b.pcap", "--sensor", "north")
            if n == 0:
                org = Organism(Store(__import__("aureonwx.authz").authz.Scope.load("scope.json"), "aureon.db"))
                org.note("mitigations", [T0 + 100, AP, "wifi-open", "turned on wpa3"])
        w, _ = day(2, False)
        Path("w.pcap").write_bytes(w); cli("ingest", "w.pcap", "--sensor", "south")
        d = iq(); Path("s.meta").write_text(sigmf_meta(d)); Path("s.data").write_bytes(d)
        cli("sigmf", "s.meta", "s.data")

    def test_three_days_become_one_picture(self):
        self.scenario()
        p = json.loads(cli("analyze"))
        pr = p["privacy"]
        self.assertIn((AP, "wifi-open"), {(e["subject"], e["rule"]) for e in pr["timeline"] if e["closed"]})
        self.assertIn((AP, "wifi-open"), {(e["subject"], e["rule"]) for e in pr["came_back"]})
        self.assertEqual([m["status"] for m in pr["mitigations"]], ["regressed"])
        self.assertEqual(pr["pairings"][0]["issues"], ["legacy pairing"])
        self.assertTrue(pr["advisories"] and pr["fix_first"] and pr["never_changes"])
        self.assertEqual(pr["timing"][TAG]["verdict"], "regular")
        self.assertEqual(p["topology"]["clients_by_ap"], {AP: [STA]})
        self.assertTrue(p["sensors"]["fused_signal"] and "south->north" in p["sensors"]["clocks"])
        self.assertTrue(p["radio"]["channels"] and p["radio"]["spectrum"] and p["radio"]["channel_plan"])
        self.assertGreaterEqual(p["history"]["snapshots"], 6)
        self.assertIsNotNone(p["coverage"]["reach_m"])
        self.assertIn(AP, p["next"]["inspect"]); self.assertNotIn(NEIGHBOR, p["next"]["inspect"])
        self.assertTrue(p["integrity"]["ok"], p["integrity"])
        # nothing belonging to the stranger survives anywhere on disk
        blob = Path("aureon.db").read_bytes() + (Path("aureon.db-wal").read_bytes() if Path("aureon.db-wal").exists() else b"")
        for secret in (NEIGHBOR.encode(), b"theirs", b"4a:00:00:00:00:01"):
            self.assertNotIn(secret, blob)

    def test_time_series_survives_deduplication(self):
        s = Store(scope()); s.add_all([obs(ts=T0 + i * .5, adv__name="x") for i in range(240)])
        self.assertEqual(s.counts(), {"stored": 120, "received": 240})

    def test_strangers_do_not_merge_into_one_network(self):
        s = Store(scope(STA))
        s.add_all([wifi(beacon(ssid=b"n1", bssid="02:00:00:00:00:11", sec=rsn())), wifi(beacon(ssid=b"n2", bssid="02:00:00:00:00:22", sec=rsn()))])
        from aureonwx.intel import graph
        self.assertEqual(graph.build(s.query()).edges, {})

    def test_live_loop_with_fake_radios(self):
        org = Organism(Store(scope()))
        seen = []
        async def reader(sc, address):
            return ble.from_gatt(address, {"180a": {"00002a26-0000-1000-8000-00805f9b34fb": b"1.4"}}, time.time(), sc)
        def broken():
            raise OSError("adapter busy")
        adapters = {"ble": lambda: [ble.parse_ll(ll(ADV), time.time())], "wifi": broken}
        org.run(adapters, cycles=3, interval=0, sleep=lambda s: None, report=seen.append, reader=reader)
        self.assertEqual([r["cycle"] for r in seen], [1, 2, 3])
        self.assertEqual(seen[0]["failing"], {"wifi": "adapter busy"})       # a dead radio is said out loud
        self.assertTrue(org.store.query("x.firmware=1.4"))
        with self.assertRaises(PermissionError):
            Organism(Store(Scope({}))).run(adapters, cycles=1)

    def test_retention_reaches_the_memory_too(self):
        org = Organism(Store(scope())); org.absorb([obs(adv__name="secret-name")]); org.cycle()
        org.retain(T0 + 40 * DAY)
        self.assertEqual((org.audits, org.archive.snapshots, org.timing, org.store.counts()["stored"]), ([], [], {}, 0))

    def test_every_function_is_connected(self):
        """trace the real command line, api and live loop. anything never called is a disconnected part."""
        root = pathlib.Path(__file__).resolve().parent.parent / "aureonwx"
        defined = {(str(p), n.name): f"{p.stem}.{n.name}" for p in root.rglob("*.py")
                   for n in ast.walk(ast.parse(p.read_text())) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}
        hit = set()
        def prof(frame, event, arg):
            if event == "call":
                hit.add((frame.f_code.co_filename, frame.f_code.co_name))
        threading.setprofile(prof); sys.setprofile(prof)
        try:
            self.scenario(); cli("analyze"); self.tour()
        finally:
            sys.setprofile(None); threading.setprofile(None)
        at_import = {"schema.register", "privacy.rule", "privacy.deco", "vendor.company", "vendor.service", "vendor.deco"}
        missing = sorted(name for key, name in defined.items() if key not in hit and name not in at_import)
        self.assertEqual(missing, [], f"{len(missing)} of {len(defined)} never called")

    def tour(self):
        """every other door into the program, with hardware replaced by canned answers."""
        os.environ["AUREON_PASSPHRASE"] = "a long test passphrase"
        for c in (["audit"], ["report"], ["changes"], ["graph"], ["verify"], ["demo"], ["selftest"], ["doctor"], ["query", "protocol=wifi and radio.rssi>-90"],
                  ["export", "--format", "csv"], ["export", "--encrypt-to", "x.enc"], ["mitigate", AP, "wifi-open", "again"],
                  ["allow-capture", "--subnet", "192.168.50.0/24"], ["retention"]):
            cli(*c)
        self.assertIn(b"protocol", decrypt(Path("x.enc").read_bytes(), "a long test passphrase"))
        cli("enroll", "Lab Tag", "marker"); Path("b.pcap").write_bytes(day(0, True)[1])
        cli("randomization", "b.pcap", "--marker", "Lab Tag")

        s = scope(AP, STA, TAG); org = Organism(Store(s))
        answers = {"scan": f"BSS {AP}(on wlan0)\n\tfreq: 2437\n\tsignal: -50.00 dBm\n\tSSID: labnet\n", "link": f"Connected to {AP}\n signal: -50 dBm\n"}
        class Scanner:
            def __init__(self, detection_callback): self.cb = detection_callback
            async def __aenter__(self):
                self.cb(types.SimpleNamespace(address=TAG), types.SimpleNamespace(rssi=-40, local_name="t", tx_power=0,
                        service_uuids=["0000180f-0000-1000-8000-00805f9b34fb", "12345678-1234-1234-1234-123456789abc"], manufacturer_data={0x004C: b"\x02\x15" + bytes(21), 6: b"\x01"},
                        service_data={"0000feaa-0000-1000-8000-00805f9b34fb": b"\x10", "0000fff6-0000-1000-8000-00805f9b34fb": bytes(8)}))
            async def __aexit__(self, *a): pass
        class Client:
            def __init__(self, a): self.services = []
            async def __aenter__(self): return self
            async def __aexit__(self, *a): pass
        class Sock:
            sent = False
            def settimeout(self, t): pass
            def sendto(self, *a): pass
            def close(self): pass
            def recvfrom(self, n):
                if self.sent:
                    raise __import__("socket").timeout
                self.sent = True
                q = live.mdns_query("_http._tcp.local")
                return struct.pack(">6H", 0, 0x8400, 1, 1, 0, 0) + q[12:] + b"\xc0\x0c" + struct.pack(">HHIH", 12, 1, 9, 5) + b"\x02ab\xc0\x0c", ("192.168.50.7", 5353)
        org.absorb(live.scan_wifi(s, "wlan0", run=lambda c: answers["scan"]))
        org.absorb([live.link_telemetry(s, "wlan0", run=lambda c: answers["link"])])
        with mock.patch.object(sys, "platform", "win32"):
            from .test_windows import NETS, LINK
            org.absorb(live.scan_wifi(s, "x", run=lambda c: NETS))
            org.absorb([live.link_telemetry(s, "x", run=lambda c: LINK)])
        org.absorb(asyncio.run(live.scan_ble(s, 0, scanner_cls=Scanner)))
        org.absorb(live.scan_classic(s, 1, run=lambda c, t=0: "[NEW] Device AA:BB:CC:00:11:22 Speaker\n"))
        org.absorb(live.discover_services(s, 0.05, Sock()))
        asyncio.run(live.read_gatt(s, TAG, Client))
        org.absorb([ble.parse_eir(STA, ad(9, b"car"), T0, cod=0x240404)])
        org.absorb([ble.parse_extended(extended(sync=True), T0, periodic=True)])
        from aureonwx.parsers import ieee802154
        from aureonwx.authz import Scope, require
        from aureonwx import schema
        org.absorb([ieee802154.parse(struct.pack("<HBHHH", 0x8841, 1, 2, 3, 4) + bytes([8, 0]) + bytes(8), T0)])
        ng = pathlib.Path("n.pcapng")
        blk = lambda t, body: struct.pack("<II", t, len(body) + 12) + body + struct.pack("<I", len(body) + 12)
        ng.write_bytes(blk(0x0A0D0D0A, struct.pack("<IHHq", 0x1A2B3C4D, 1, 0, -1)) + blk(1, struct.pack("<HHI", 105, 0, 0))
                       + blk(6, struct.pack("<IIIII", 0, 0, 1, len(probe()), len(probe())) + probe() + bytes(-len(probe()) % 4)))
        cli("ingest", "n.pcapng")
        wifi(beacon(extra=ext(107, struct.pack("<H", 0) + b"\x07" + mb(AP)) + ie(221, b"\x00\x50\xf2\x04\x10\x4a\x00\x01\x10"), sec=rsn()))
        schema.convert(1, "TU", "ms"); require("admin", "purge"); ble.class_of_device(0x240404)
        Observation = schema.Observation
        Observation.from_dict({"schema": 1, "protocol": "ble", "subject": "a", "ts": 5}).digest()
        o = obs(radio__rssi=-40.0); o.derive("radio.snr", 2.0, ["radio.rssi"]); o.lineage("radio.snr"); o.missingness("adv.name")
        ct_mod = __import__("aureonwx.intel.control", fromlist=["x"]); ct_mod.concept_of("radio.rssi")
        g = __import__("aureonwx.intel.graph", fromlist=["x"]).build([wifi(data_frame())]); g.explain(STA, "associated_with", AP)
        g.edge(STA, "depends_on", AP, ["e"], .9); g.impact(AP)
        from aureonwx.intel import privacy
        privacy.Alerts("low", lambda f: None).feed(wifi(beacon(privacy=False)))
        live._run(["true"])
        org.absorb([obs(ts=T0 + 20, sensor="a", sec__mode="open"), obs(ts=T0 + 21, sensor="b", sec__mode="WPA3-SAE")])
        for i, fw in enumerate(("1.0", "2.0")):           # same device before and after an update
            org.absorb([obs(ts=T0 + 100 + i * 100, x__firmware=fw, adv__addr_type="public")]); org.cycle()
        joined = org.picture()
        self.assertEqual(joined["privacy"]["firmware"][TAG][0]["to"], "2.0")
        self.assertTrue(joined["topology"]["resolved"] and joined["history"]["firmware_revisions"][TAG])
        org.absorb([wifi(beacon(extra=ext(35, bytes(20)) + ext(107, struct.pack("<H", 0) + b"\x07" + mb(AP)), sec=rsn()), ts=T0 + 500)])
        again = org.picture()                                  # a second look can be compared with the first
        self.assertIsNotNone(again["history"]["moved_since_last_look"])
        self.assertEqual(again["inventory"]["version_conflicts"], [AP])
        from aureonwx.__main__ import run
        argv, sys.argv = sys.argv, ["aureonwx", "doctor"]
        try:
            with contextlib.redirect_stdout(io.StringIO()):
                run()
        finally:
            sys.argv = argv
        org.store.add_all([obs(ts=T0 + 999)])
        org.store.replay(lambda o: None); org.store.close()
        st = Store(s); srv = api.serve(st, {"t" * 20: "analyst"}, port=0)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        def get(path):
            req = urllib.request.Request(f"http://127.0.0.1:{srv.server_address[1]}{path}", headers={"Authorization": "Bearer " + "t" * 20})
            with urllib.request.urlopen(req, timeout=5) as r:
                return r.read()
        try:
            feeder = threading.Timer(0.3, lambda: st.add(obs())); feeder.start()
            self.assertIn(b"observation", get("/stream?max=1&timeout=3"))
            for path in ("/observations", "/findings", "/graph", "/picture", "/verify", "/export"):
                get(path)
        finally:
            srv.shutdown(); srv.server_close()
        live_org = Organism(Store(scope()))
        live_org.sensors(caps={"wifi_scan": True, "ble_scan": True, "classic_scan": True, "wifi_interfaces": ["wlp1"]})
        async def reader(sc, a):
            raise OSError("no radio")
        live_org.run({"ble": lambda: [obs()]}, cycles=1, sleep=lambda s: None, reader=reader)

from pathlib import Path
from aureonwx.authz import Scope
import time, struct
