"""118-122: 802.11 frame control, information elements, capabilities, security and multi-link."""
from __future__ import annotations
import hashlib, struct
from ..schema import Observation
from . import radiotap

TYPES = ("management", "control", "data", "extension")
MGMT = {0: "assoc_req", 1: "assoc_resp", 2: "reassoc_req", 3: "reassoc_resp", 4: "probe_req", 5: "probe_resp",
        8: "beacon", 9: "atim", 10: "disassoc", 11: "auth", 12: "deauth", 13: "action", 14: "action_noack"}
FIXED = {0: 4, 1: 6, 2: 10, 3: 6, 4: 0, 5: 12, 8: 12, 10: 2, 11: 6, 12: 2}
IE_NAMES = {0: "ssid", 1: "rates", 3: "ds_param", 5: "tim", 7: "country", 11: "bss_load", 45: "ht_cap",
            48: "rsn", 50: "ext_rates", 54: "mobility_domain", 61: "ht_op", 70: "rm_cap", 127: "ext_cap",
            191: "vht_cap", 192: "vht_op", 221: "vendor", 244: "rsnx", 255: "extension"}
EXT_NAMES = {35: "he_cap", 36: "he_op", 106: "eht_op", 107: "multi_link", 108: "eht_cap"}
CIPHERS = {1: "WEP-40", 2: "TKIP", 4: "CCMP-128", 5: "WEP-104", 8: "GCMP-128", 9: "GCMP-256", 10: "CCMP-256"}
AKMS = {1: "802.1X", 2: "PSK", 3: "FT-802.1X", 4: "FT-PSK", 5: "802.1X-SHA256", 6: "PSK-SHA256", 8: "SAE",
        9: "FT-SAE", 11: "SUITE-B", 12: "SUITE-B-192", 18: "OWE", 24: "SAE-EXT", 25: "FT-SAE-EXT"}
RSN_OUI, MS_OUI = b"\x00\x0f\xac", b"\x00\x50\xf2"

def mac(b: bytes) -> str:
    return ":".join(f"{x:02x}" for x in b)

def elements(data: bytes):
    """yields (id, ext_id, body). a truncated tail raises ValueError."""
    off = 0
    while off < len(data):
        if off + 2 > len(data) or off + 2 + data[off + 1] > len(data):
            raise ValueError("truncated information element")
        eid, body = data[off], data[off + 2:off + 2 + data[off + 1]]
        off += 2 + len(body)
        if eid == 255 and body:
            yield 255, body[0], body[1:]
        else:
            yield eid, None, body

def parse_rsn(body: bytes, wpa=False) -> dict:
    oui, off = (MS_OUI if wpa else RSN_OUI), 0

    def u16():
        nonlocal off
        if off + 2 > len(body):
            raise ValueError("truncated RSN")
        off += 2
        return struct.unpack_from("<H", body, off - 2)[0]

    def suite(table):
        nonlocal off
        if off + 4 > len(body):
            raise ValueError("truncated RSN suite")
        s = body[off:off + 4]; off += 4
        return table.get(s[3], f"type-{s[3]}") if s[:3] == oui else f"vendor-{s.hex()}"

    out = {"version": u16(), "group": None, "pairwise": [], "akm": [], "pmf_required": False, "pmf_capable": False}
    if off < len(body):
        out["group"] = suite(CIPHERS)
    for key, table in (("pairwise", CIPHERS), ("akm", AKMS)):
        if off < len(body):
            out[key] = [suite(table) for _ in range(min(u16(), 32))]
    if not wpa and off < len(body):
        caps = u16()
        out["pmf_required"], out["pmf_capable"] = bool(caps & 0x40), bool(caps & 0x80)
    return out

def parse_wps(body: bytes) -> dict:
    out, off = {}, 0
    while off + 4 <= len(body):
        t, ln = struct.unpack_from(">HH", body, off)
        if off + 4 + ln > len(body):
            break
        out[t] = body[off + 4:off + 4 + ln]; off += 4 + ln
    return out

def parse_multilink(body: bytes) -> dict:              # 122
    if len(body) < 2:
        raise ValueError("truncated multi-link element")
    ctrl = struct.unpack_from("<H", body)[0]
    out = {"type": ctrl & 7, "mld": None, "links": []}
    off = 2
    if out["type"] == 0 and len(body) >= off + 7:
        clen = body[off]
        out["mld"] = mac(body[off + 1:off + 7]); off += max(clen, 7)
    while off + 2 <= len(body):
        sid, ln = body[off], body[off + 1]
        sub = body[off + 2:off + 2 + ln]; off += 2 + ln
        if sid == 0 and len(sub) >= 2:
            out["links"].append(sub[0] & 0x0F)
    return out

def security_mode(privacy: bool, rsn: dict | None, wpa: dict | None) -> str:   # 121
    if rsn:
        akm = set(rsn["akm"])
        sae = akm & {"SAE", "FT-SAE", "SAE-EXT", "FT-SAE-EXT"}
        psk = akm & {"PSK", "FT-PSK", "PSK-SHA256"}
        if sae and psk:
            return "WPA2/WPA3-transition"
        if sae:
            return "WPA3-SAE"
        if "OWE" in akm:
            return "OWE"
        if psk:
            return "WPA2-PSK"
        if akm & {"SUITE-B-192", "SUITE-B"}:
            return "WPA3-Enterprise"
        return "Enterprise"
    if wpa:
        return "WPA"
    return "WEP" if privacy else "open"

def parse(frame: bytes, ts: float, sensor="local", rt: dict | None = None) -> Observation:
    if len(frame) < 10:
        raise ValueError("802.11 frame too short")
    fc, flags = frame[0], frame[1]
    if fc & 3:
        raise ValueError("unsupported 802.11 protocol version")
    ftype, sub = fc >> 2 & 3, fc >> 4
    to_ds, from_ds = bool(flags & 1), bool(flags & 2)
    a1 = mac(frame[4:10])
    a2 = mac(frame[10:16]) if len(frame) >= 16 else None
    a3 = mac(frame[16:22]) if len(frame) >= 22 and ftype != 1 else None
    if ftype == 2:
        bssid = a1 if to_ds and not from_ds else a2 if from_ds and not to_ds else a3
    else:
        bssid = a3
    o = Observation("wifi", a2 or a1, ts, sensor=sensor, kind="frame", raw_sha256=hashlib.sha256(frame).hexdigest())
    o.set("frame.type", TYPES[ftype]).set("frame.subtype", MGMT.get(sub, str(sub)) if ftype == 0 else str(sub))
    o.set("frame.to_ds", to_ds).set("frame.from_ds", from_ds).set("frame.retry", bool(flags & 8))
    o.set("frame.pwr_mgmt", bool(flags & 16)).set("frame.protected", bool(flags & 64))
    o.set("net.bssid", bssid if bssid != "ff:ff:ff:ff:ff:ff" else None).set("net.peer", a1)
    if ftype != 1 and len(frame) >= 24:
        o.set("frame.seq", struct.unpack_from("<H", frame, 22)[0] >> 4)
    if rt:
        _radio(o, rt)
    if ftype != 0 or sub not in FIXED or flags & 64:
        return o
    off = 24 + (4 if flags & 0x80 else 0)
    if len(frame) < off + FIXED[sub]:
        o.errors.append("truncated management fixed fields")
        return o
    privacy = False
    if sub in (5, 8):
        tsf, interval, cap = struct.unpack_from("<QHH", frame, off)
        o.set("time.tsf", tsf).set("net.beacon_interval", interval)
        privacy = bool(cap & 0x10)
    elif sub in (0, 1, 2, 3):
        privacy = bool(struct.unpack_from("<H", frame, off)[0] & 0x10)
    try:
        _elements(o, frame[off + FIXED[sub]:], privacy, sub)
    except (ValueError, struct.error) as exc:
        o.errors.append(str(exc))
    return o

def _radio(o, rt):
    for key, name in (("signal", "radio.rssi"), ("noise", "radio.noise"), ("tx_power", "radio.tx_power")):
        if key in rt:
            o.set(name, float(rt[key]))
    if "rate" in rt:
        o.set("radio.rate", rt["rate"] / 2)
    o.set("radio.antenna", rt.get("antenna")).set("radio.flags", rt.get("flags")).set("time.tsf", rt.get("tsft"))
    if "channel" in rt:
        freq = rt["channel"][0]
        ch, band = radiotap.freq_to_channel(freq)
        o.set("radio.freq", float(freq)).set("radio.channel", ch).set("radio.band", band)
    if "radio.rssi" in o.fields and "radio.noise" in o.fields:
        o.derive("radio.snr", o.get("radio.rssi") - o.get("radio.noise"), ["radio.rssi", "radio.noise"])

def _elements(o, data, privacy, sub):
    rsn = wpa = None
    phy, rates, ouis, width = [], [], [], 20
    for eid, ext, body in elements(data):
        if eid == 0:
            if body.strip(b"\x00"):
                o.set("net.ssid", body.decode("utf-8", "replace"))
        elif eid in (1, 50):
            rates += [(b & 0x7F) / 2 for b in body]
        elif eid == 3 and body:
            o.set("radio.channel", body[0])
        elif eid == 7 and len(body) >= 2:
            o.set("net.country", body[:2].decode("ascii", "replace"))
        elif eid == 45 and len(body) >= 2:
            phy.append("HT")
            if body[0] & 2:
                width = max(width, 40)
        elif eid == 191 and len(body) >= 4:
            phy.append("VHT"); width = max(width, 160 if body[0] >> 2 & 3 else 80)
        elif eid == 48:
            rsn = parse_rsn(body)
        elif eid == 255 and ext == 35 and len(body) >= 7:
            phy.append("HE"); b = body[6]
            width = max(width, 160 if b & 0x08 else 80 if b & 0x04 else 40 if b & 0x02 else 20)
        elif eid == 255 and ext == 108 and len(body) >= 3:
            phy.append("EHT")
            if body[2] & 0x02:
                width = 320
        elif eid == 255 and ext == 107:
            ml = parse_multilink(body)
            o.set("cap.multi_link", True).set("cap.mld", ml["mld"])
        elif eid == 221 and len(body) >= 4:
            oui = mac(body[:3])
            if oui not in ouis:
                ouis.append(oui)
            if body[:4] == MS_OUI + b"\x01":
                wpa = parse_rsn(body[4:], wpa=True)
            elif body[:4] == MS_OUI + b"\x04":
                o.set("sec.wps", True); parse_wps(body[4:])
            else:
                o.unknown.append({"kind": "vendor_ie", "id": body[:4].hex(), "hex": body[4:].hex()})
        elif eid not in IE_NAMES or (eid == 255 and ext not in EXT_NAMES):
            o.unknown.append({"kind": "ie", "id": f"{eid}.{ext}" if ext is not None else str(eid), "hex": body.hex()})
    if phy:
        o.set("cap.phy", phy)
        o.set("cap.max_width", width)
    if rates:
        o.set("cap.rates", sorted(set(rates)))
    if ouis:
        o.set("cap.vendor_ouis", ouis)
    if rsn:
        o.set("sec.group", rsn["group"]).set("sec.pairwise", rsn["pairwise"]).set("sec.akm", rsn["akm"])
        o.set("sec.pmf_required", rsn["pmf_required"]).set("sec.pmf_capable", rsn["pmf_capable"])
    if sub in (5, 8):
        o.set("sec.mode", security_mode(privacy, rsn, wpa), layer="derived", confidence=0.95)
