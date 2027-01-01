"""canonical metadata schema, registries, lineage, quality and migration."""
from __future__ import annotations
import hashlib, json, math, time
from dataclasses import dataclass, field, asdict

SCHEMA_VERSION = 3
PROTOCOLS = ("wifi", "ble", "bt_classic", "ieee802154", "zigbee", "thread", "matter", "sdr", "link")
LAYERS = ("observed", "derived", "inferred")
MISSING = ("present", "absent", "unsupported", "undecoded", "redacted")

# 110: namespaces   111: name -> (type, unit)
NAMESPACES = {"radio": "physical layer measurement", "frame": "link frame header", "net": "network advertisement",
              "sec": "security capability", "cap": "device capability", "adv": "bluetooth advertisement",
              "svc": "service discovery", "time": "timing", "sig": "signal capture", "link": "own-link telemetry",
              "x": "extension or vendor"}
REGISTRY: dict[str, tuple[type, str]] = {}

def register(name: str, typ: type, unit: str = "") -> None:
    ns = name.split(".", 1)[0]
    if ns not in NAMESPACES:
        raise ValueError(f"unknown namespace {ns}")
    if name in REGISTRY and REGISTRY[name] != (typ, unit):
        raise ValueError(f"conflicting registration for {name}")
    REGISTRY[name] = (typ, unit)

for _n, _t, _u in [
    ("radio.rssi", float, "dBm"), ("radio.noise", float, "dBm"), ("radio.snr", float, "dB"),
    ("radio.freq", float, "MHz"), ("radio.channel", int, ""), ("radio.rate", float, "Mbit/s"),
    ("radio.tx_power", float, "dBm"), ("radio.antenna", int, ""), ("radio.flags", int, ""),
    ("radio.band", str, "GHz"), ("frame.type", str, ""), ("frame.subtype", str, ""), ("frame.seq", int, ""),
    ("frame.retry", bool, ""), ("frame.protected", bool, ""), ("frame.to_ds", bool, ""), ("frame.from_ds", bool, ""),
    ("frame.pwr_mgmt", bool, ""), ("net.ssid", str, ""), ("net.bssid", str, ""), ("net.peer", str, ""),
    ("net.beacon_interval", int, "TU"), ("net.country", str, ""), ("net.pan_id", int, ""),
    ("sec.mode", str, ""), ("sec.akm", list, ""), ("sec.pairwise", list, ""), ("sec.group", str, ""),
    ("sec.pmf_required", bool, ""), ("sec.pmf_capable", bool, ""), ("sec.wps", bool, ""),
    ("cap.phy", list, ""), ("cap.rates", list, "Mbit/s"), ("cap.max_width", int, "MHz"), ("cap.mld", str, ""),
    ("cap.multi_link", bool, ""), ("cap.vendor_ouis", list, ""), ("cap.class_of_device", int, ""),
    ("cap.families", list, ""), ("adv.name", str, ""), ("adv.flags", int, ""), ("adv.services", list, ""),
    ("adv.company", int, ""), ("adv.mfg_data", str, "hex"), ("adv.service_data", dict, ""),
    ("adv.appearance", int, ""), ("adv.tx_power", float, "dBm"), ("adv.addr_type", str, ""),
    ("adv.connectable", bool, ""), ("adv.ad_types", list, ""), ("adv.sid", int, ""), ("adv.primary_phy", str, ""),
    ("adv.secondary_phy", str, ""), ("adv.periodic_interval", float, "ms"), ("adv.scan_response", bool, ""),
    ("svc.type", str, ""), ("svc.port", int, ""), ("svc.txt", dict, ""), ("svc.gatt", dict, ""),
    ("time.tsf", int, "us"), ("time.interval", float, "s"), ("sig.sample_rate", float, "Hz"),
    ("sig.center_freq", float, "Hz"), ("sig.occupancy", float, ""), ("sig.features", dict, ""),
    ("sig.sha512", str, ""), ("link.tx_bitrate", float, "Mbit/s"), ("link.rx_bitrate", float, "Mbit/s"),
    ("link.signal", float, "dBm"), ("x.firmware", str, ""), ("x.matter_discriminator", int, ""),
    ("x.matter_vendor", int, ""), ("x.matter_product", int, ""),
]:
    register(_n, _t, _u)

# 38: taxonomy by namespace
def taxonomy() -> dict[str, list[str]]:
    out: dict[str, list[str]] = {ns: [] for ns in NAMESPACES}
    for name in REGISTRY:
        out[name.split(".")[0]].append(name)
    return out

# 112 / 43: which protocol versions carry which fields
COMPAT = {"wifi": {"802.11n": ["cap.max_width"], "802.11ac": ["cap.max_width"], "802.11ax": ["cap.max_width"],
                   "802.11be": ["cap.max_width", "cap.multi_link", "cap.mld"]},
          "ble": {"4.x": ["adv.flags", "adv.services", "adv.mfg_data"],
                  "5.0": ["adv.flags", "adv.services", "adv.mfg_data", "adv.sid", "adv.secondary_phy", "adv.periodic_interval"]}}

def compatible(protocol: str, version: str, name: str) -> bool | None:
    """True/False when the version table knows the field; None when it has no opinion."""
    table = COMPAT.get(protocol)
    if not table or version not in table or not any(name in v for v in table.values()):
        return None
    return name in table[version]

_UNITS = {("dBm", "mW"): lambda v: 10 ** (v / 10), ("mW", "dBm"): lambda v: 10 * math.log10(v),
          ("MHz", "Hz"): lambda v: v * 1e6, ("Hz", "MHz"): lambda v: v / 1e6,
          ("TU", "ms"): lambda v: v * 1.024, ("ms", "s"): lambda v: v / 1000}

def convert(value: float, src: str, dst: str) -> float:
    if src == dst:
        return value
    if (src, dst) not in _UNITS:
        raise ValueError(f"no conversion {src}->{dst}")
    return _UNITS[(src, dst)](value)

@dataclass
class Field:
    value: object
    layer: str = "observed"
    confidence: float = 1.0
    source: str = ""
    parents: list = field(default_factory=list)   # 41/113: lineage
    version: str = "1"                            # 148: derivation version

@dataclass
class Observation:
    protocol: str
    subject: str
    ts: float                                   # event time
    sensor: str = "local"
    observed_ts: float = 0.0                    # 33: when the sensor recorded it
    valid_from: float = 0.0                     # 33: valid time
    kind: str = "advertisement"
    fields: dict = field(default_factory=dict)
    unknown: list = field(default_factory=list) # 114: preserved verbatim
    errors: list = field(default_factory=list)
    raw_sha256: str = ""
    schema: int = SCHEMA_VERSION

    def __post_init__(self):
        if self.protocol not in PROTOCOLS:
            raise ValueError(f"unknown protocol {self.protocol}")
        self.observed_ts = self.observed_ts or self.ts
        self.valid_from = self.valid_from or self.ts

    def set(self, name, value, **kw):
        if value is None:
            return self
        if name not in REGISTRY:
            raise KeyError(f"unregistered field {name}")
        typ = REGISTRY[name][0]
        if typ is float and isinstance(value, int) and not isinstance(value, bool):
            value = float(value)
        if not isinstance(value, typ):
            raise TypeError(f"{name} expects {typ.__name__}, got {type(value).__name__}")
        kw.setdefault("source", self.raw_sha256[:16])
        self.fields[name] = Field(value, **kw)
        return self

    def get(self, name, default=None):
        f = self.fields.get(name)
        return default if f is None else f.value

    def derive(self, name, value, parents, layer="derived", confidence=0.9, version="1"):
        missing = [p for p in parents if p not in self.fields]
        if missing:
            raise KeyError(f"lineage parents missing: {missing}")
        conf = min([confidence] + [self.fields[p].confidence for p in parents])
        return self.set(name, value, layer=layer, confidence=conf, source="derived", parents=list(parents), version=version)

    def lineage(self, name) -> dict:
        f = self.fields[name]
        return {"field": name, "layer": f.layer, "source": f.source, "version": f.version,
                "parents": [self.lineage(p) for p in f.parents if p in self.fields]}

    def missingness(self, name) -> str:          # 44
        if name in self.fields:
            return "redacted" if self.fields[name].value in ("[redacted]", ["[redacted]"], {"redacted": True}) else "present"
        if name not in REGISTRY:
            return "unsupported"
        return "undecoded" if self.errors else "absent"

    def quality(self, expected=None) -> float:   # 42 / 116
        expected = expected or EXPECTED.get(self.protocol, [])
        complete = sum(n in self.fields for n in expected) / len(expected) if expected else 1.0
        conf = sum(f.confidence for f in self.fields.values()) / len(self.fields) if self.fields else 0.0
        return round(max(0.0, 0.6 * complete + 0.4 * conf - 0.15 * bool(self.errors)), 4)

    def to_dict(self):
        return asdict(self)

    @classmethod
    def from_dict(cls, d):
        d = migrate(dict(d))
        d["fields"] = {k: Field(**v) for k, v in d.get("fields", {}).items()}
        return cls(**d)

    def digest(self) -> str:
        return hashlib.sha256(canonical(self.to_dict()).encode()).hexdigest()

EXPECTED = {"wifi": ["radio.rssi", "radio.channel", "frame.subtype"], "ble": ["radio.rssi", "adv.addr_type", "adv.ad_types"],
            "bt_classic": ["radio.rssi", "cap.class_of_device"], "ieee802154": ["frame.type", "net.pan_id"]}

def canonical(obj) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)

# 115: migrations, each lifts one version
def _m1(d):
    d["observed_ts"] = d.get("observed_ts", d["ts"]); d["schema"] = 2; return d
def _m2(d):
    d["unknown"] = d.pop("extra", []); d["valid_from"] = d.get("valid_from", d["ts"]); d["schema"] = 3; return d
MIGRATIONS = {1: _m1, 2: _m2}

def migrate(d: dict) -> dict:
    v = d.get("schema", SCHEMA_VERSION)
    if v > SCHEMA_VERSION:
        raise ValueError(f"record schema {v} is newer than this build ({SCHEMA_VERSION})")
    while v < SCHEMA_VERSION:
        d = MIGRATIONS[v](d); v = d["schema"]
    return d

def completeness(observations) -> dict:          # theory 15 / 44
    out = {}
    for o in observations:
        for n in EXPECTED.get(o.protocol, []):
            slot = out.setdefault(f"{o.protocol}:{n}", dict.fromkeys(MISSING, 0))
            slot[o.missingness(n)] += 1
    return out
