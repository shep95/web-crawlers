"""command line:  python -m aureonwx <command>. every command goes through the same organism."""
import argparse, json, os, secrets, sys, time
from .authz import Scope, Denied, encrypt
from .store import Store
from .engine import Organism, selftest
from .intel import privacy, graph, temporal
from .collect import live
from . import api

SECTIONS = ("inventory", "topology", "radio", "sensors", "coverage", "privacy", "history", "next", "integrity", "sharing")

def main(argv=None):
    ap = argparse.ArgumentParser(prog="aureonwx", description="passive, scope-gated wireless metadata crawler")
    ap.add_argument("--scope", default="scope.json")
    ap.add_argument("--db", default="aureon.db")
    sub = ap.add_subparsers(dest="cmd", required=True)
    cmd = lambda name, help="": sub.add_parser(name, help=help)
    cmd("init", "create a scope file").add_argument("owner")
    p = cmd("enroll", "register a device you own"); p.add_argument("id"); p.add_argument("label")
    p.add_argument("--asset"); p.add_argument("--product"); p.add_argument("--firmware")
    p = cmd("allow-capture", "turn live capture on"); p.add_argument("--hours", type=float, default=8)
    p.add_argument("--subnet", action="append", default=[], help="network allowed for service discovery")
    cmd("doctor", "what this machine's radios can do")
    p = cmd("ingest", "import pcap/pcapng"); p.add_argument("files", nargs="+"); p.add_argument("--sensor", default="local")
    p = cmd("sigmf", "import an sdr capture"); p.add_argument("meta"); p.add_argument("data")
    for name in ("scan", "run"):
        p = cmd(name, "one live pass" if name == "scan" else "keep crawling")
        p.add_argument("radio", nargs="?", choices=["wifi", "ble", "classic", "services"], help="default: every usable one")
        p.add_argument("--iface", default="wlan0"); p.add_argument("--seconds", type=float, default=8)
        p.add_argument("--interval", type=float, default=30)
        if name == "run":
            p.add_argument("--cycles", type=int, default=0, help="0 = until ctrl-c")
    cmd("analyze", "the whole joined picture").add_argument("--section", choices=SECTIONS + ("report",))
    cmd("query").add_argument("q", nargs="?", default="")
    p = cmd("export"); p.add_argument("--format", default="jsonl", choices=["jsonl", "json", "csv"])
    p.add_argument("--encrypt-to", help="file to write; passphrase from AUREON_PASSPHRASE")
    for name in ("audit", "report", "changes", "graph", "coverage", "retention", "verify", "demo", "selftest"):
        cmd(name)
    p = cmd("survey", "a measured signal at a known distance"); p.add_argument("metres", type=float); p.add_argument("rssi", type=float)
    p = cmd("mitigate", "record a fix you made"); p.add_argument("subject"); p.add_argument("rule"); p.add_argument("action")
    p = cmd("calibrate"); p.add_argument("sensor"); p.add_argument("offset_db", type=float); p.add_argument("std_db", type=float)
    p = cmd("pair", "declare a pairing you own"); p.add_argument("a"); p.add_argument("b")
    p.add_argument("--legacy", action="store_true"); p.add_argument("--no-mitm", action="store_true"); p.add_argument("--key-size", type=int, default=16)
    cmd("advisories", "load a json list of {id,product,fixed_in,source}").add_argument("file")
    cmd("randomization", "test your own device's address rotation").add_argument("capture")
    sub.choices["randomization"].add_argument("--marker", required=True, help="the name your enrolled test device advertises")
    cmd("serve").add_argument("--port", type=int, default=8787)
    a = ap.parse_args(argv)
    out = lambda x: print(json.dumps(x, indent=2, default=str))

    if a.cmd == "init":
        if os.path.exists(a.scope):
            sys.exit(f"{a.scope} already exists")
        Scope.new(a.owner, a.scope); return out({"scope": a.scope})
    if a.cmd == "doctor":
        return out(live.capabilities())
    if a.cmd == "selftest":
        return out(selftest())
    if a.cmd == "demo":
        scope = Scope({"owner": "demo"}); org = Organism(Store(scope))
        obs, truth = privacy.synthesize(20)
        for o in obs:
            scope.enroll(o.subject, "lab")
        org.absorb(obs); org.cycle()
        return out({"synthetic": True, "evaluation": privacy.evaluate(org.store.query(), truth), **org.picture()["report"]})
    if not os.path.exists(a.scope):
        sys.exit("no scope file. run: python -m aureonwx init <your-name>")
    scope = Scope.load(a.scope)
    if a.cmd == "enroll":
        scope.enroll(a.id, a.label, **{k: v for k, v in (("asset", a.asset), ("product", a.product), ("firmware", a.firmware)) if v})
        scope.save(a.scope); return out({"enrolled": len(scope.assets)})
    if a.cmd == "allow-capture":
        scope.capture_allowed, scope.expires = True, time.time() + a.hours * 3600
        scope.subnets = sorted(set(scope.subnets) | set(a.subnet))
        scope.save(a.scope); return out({"capture_allowed_until": scope.expires})
    if a.cmd == "randomization":
        if not scope.enrolled(a.marker):
            sys.exit("enroll the marker first: this test only runs on your own device")
        from .parsers.ingest import ingest_capture
        with open(a.capture, "rb") as fh:
            obs, _ = ingest_capture(fh.read())
        return out(privacy.randomization_test([o for o in obs if o.get("adv.name") == a.marker]))
    store = Store(scope, a.db)
    os.chmod(a.db, 0o600)
    org = Organism(store)
    if a.cmd == "ingest":
        for path in a.files:
            with open(path, "rb") as fh:
                out({"file": path, **org.ingest(fh.read(), a.sensor), **store.counts()})
    elif a.cmd == "sigmf":
        with open(a.meta) as m, open(a.data, "rb") as d:
            out(org.ingest_sdr(m.read(), d.read()))
    elif a.cmd in ("scan", "run"):
        scope.require_capture()
        senses = org.sensors(a.iface, a.seconds)
        if a.radio:
            senses = {k: v for k, v in senses.items() if k == a.radio or (a.radio == "wifi" and k == "link")}
        try:
            org.run(senses, 1 if a.cmd == "scan" else a.cycles, a.interval, report=out)
        except KeyboardInterrupt:
            pass
    elif a.cmd == "analyze":
        picture = org.picture()
        out(picture[a.section] if a.section else picture)
    elif a.cmd == "query":
        out([o.to_dict() for o in store.query(a.q, 100)])
    elif a.cmd == "export":
        text = store.export(a.format)
        if not a.encrypt_to:
            sys.stdout.write(text)
        else:
            phrase = os.environ.get("AUREON_PASSPHRASE", "")
            if len(phrase) < 12:
                sys.exit("set AUREON_PASSPHRASE (12+ characters)")
            with open(a.encrypt_to, "wb") as fh:
                fh.write(encrypt(text.encode(), phrase))
            out({"written": a.encrypt_to})
    elif a.cmd == "audit":
        out(privacy.audit(store.query()))
    elif a.cmd == "report":
        out(privacy.report(store.query(), scope, time.time()))
    elif a.cmd == "changes":
        out(temporal.changes(store.query()))
    elif a.cmd == "graph":
        out(graph.build(store.query(), scope).to_dict())
    elif a.cmd == "coverage":
        out(org.picture()["coverage"])
    elif a.cmd == "retention":
        out(org.retain())
    elif a.cmd == "verify":
        out(store.verify())
    elif a.cmd == "survey":
        org.note("survey", [a.metres, a.rssi]); out({"points": len(store.get_state("survey"))})
    elif a.cmd == "mitigate":
        subject = a.subject.lower()
        org.note("mitigations", [time.time(), subject, a.rule, a.action]); out({"recorded": a.rule})
    elif a.cmd == "calibrate":
        org.calibrate(a.sensor, a.offset_db, a.std_db); out({"calibrated": a.sensor})
    elif a.cmd == "pair":
        if not (scope.enrolled(a.a) and scope.enrolled(a.b)):
            sys.exit("enroll both devices first")
        org.note("pairs", [a.a, a.b, {"secure_connections": not a.legacy, "authenticated": not a.no_mitm, "key_size": a.key_size}])
        out({"paired": [a.a, a.b]})
    elif a.cmd == "advisories":
        with open(a.file) as fh:
            rows = json.load(fh)
        if not all({"id", "product", "fixed_in"} <= set(r) for r in rows):
            sys.exit("each advisory needs id, product, fixed_in")
        store.put_state("advisories", rows); out({"loaded": len(rows)})
    elif a.cmd == "serve":
        token = os.environ.get("AUREON_TOKEN") or secrets.token_urlsafe(24)
        if "AUREON_TOKEN" not in os.environ:
            print(f"token: {token}", file=sys.stderr)
        api.serve(store, {token: "analyst"}, port=a.port).serve_forever()

def run():
    try:
        main()
    except (Denied, PermissionError, ValueError, OSError) as exc:
        sys.exit(f"error: {exc}")

if __name__ == "__main__":
    run()
