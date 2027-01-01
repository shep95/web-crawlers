"""125-131: BLE advertising (legacy, extended, periodic), scan responses, classic EIR and GATT."""
from __future__ import annotations
import hashlib, struct
from ..schema import Observation
from . import vendor
from .dot11 import mac

AD_TYPES = {0x01: "flags", 0x02: "uuid16_partial", 0x03: "uuid16", 0x04: "uuid32_partial", 0x05: "uuid32",
            0x06: "uuid128_partial", 0x07: "uuid128", 0x08: "short_name", 0x09: "name", 0x0A: "tx_power",
            0x0D: "class_of_device", 0x10: "device_id", 0x14: "solicit16", 0x15: "solicit128",
            0x16: "service_data16", 0x19: "appearance", 0x1A: "adv_interval", 0x1B: "le_address",
            0x20: "service_data32", 0x21: "service_data128", 0x24: "uri", 0x2C: "big_info", 0xFF: "manufacturer"}
PDU = {0: "ADV_IND", 1: "ADV_DIRECT_IND", 2: "ADV_NONCONN_IND", 3: "SCAN_REQ", 4: "SCAN_RSP",
       5: "CONNECT_IND", 6: "ADV_SCAN_IND", 7: "ADV_EXT_IND"}
PHYS = {0: "1M", 1: "2M", 2: "coded"}
ADV_AA = 0x8E89BED6

def addr_type(address: str, random: bool) -> str:
    if not random:
        return "public"
    return {3: "random_static", 1: "resolvable_private", 0: "non_resolvable_private"}.get(
        int(address.split(":")[0], 16) >> 6, "reserved")

def structures(data: bytes):
    off = 0
    while off < len(data):
        ln = data[off]
        if ln == 0:              # zero padding ends the significant part
            return
        if off + 1 + ln > len(data):
            raise ValueError("truncated AD structure")
        yield data[off + 1], data[off + 2:off + 1 + ln]
        off += 1 + ln

def _u128(b):
    return vendor._uuid(b[::-1])

def apply_ad(o: Observation, data: bytes):
    """decompose AD structures into fields (40)."""
    types, services, sdata, extra = [], [], {}, []
    try:
        for t, b in structures(data):
            types.append(t)
            if t == 1 and b:
                o.set("adv.flags", b[0])
            elif t in (2, 3, 4, 5):
                w = 2 if t < 4 else 4
                services += [b[i:i + w][::-1].hex() for i in range(0, len(b) - w + 1, w)]
            elif t in (6, 7):
                services += [_u128(b[i:i + 16]) for i in range(0, len(b) - 15, 16)]
            elif t in (8, 9):
                o.set("adv.name", b.decode("utf-8", "replace"))
            elif t == 0x0A and b:
                o.set("adv.tx_power", float(struct.unpack("b", b[:1])[0]))
            elif t == 0x0D and len(b) >= 3:
                o.set("cap.class_of_device", int.from_bytes(b[:3], "little"))
            elif t == 0x19 and len(b) >= 2:
                o.set("adv.appearance", struct.unpack_from("<H", b)[0])
            elif t in (0x16, 0x20, 0x21):
                w = {0x16: 2, 0x20: 4, 0x21: 16}[t]
                if len(b) >= w:
                    uid = b[:w][::-1].hex() if w < 16 else _u128(b[:w])
                    sdata[uid] = b[w:].hex()
                    decoded = vendor.decode(vendor.SERVICE, uid, b[w:])
                    if decoded:
                        extra.append(decoded)
            elif t == 0xFF and len(b) >= 2:
                cid = struct.unpack_from("<H", b)[0]
                o.set("adv.company", cid).set("adv.mfg_data", b[2:].hex())
                decoded = vendor.decode(vendor.COMPANY, cid, b[2:])
                if decoded:
                    extra.append(decoded)
                else:
                    o.unknown.append({"kind": "manufacturer", "id": f"{cid:04x}", "hex": b[2:].hex()})
            elif t not in AD_TYPES:
                o.unknown.append({"kind": "ad", "id": f"{t:02x}", "hex": b.hex()})
    except ValueError as exc:
        o.errors.append(str(exc))
    if types:
        o.set("adv.ad_types", types)
    if services:
        o.set("adv.services", services)
    if sdata:
        o.set("adv.service_data", sdata)
    for d in extra:
        if d.get("format") == "matter":
            o.set("x.matter_discriminator", d["discriminator"]).set("x.matter_vendor", d["vendor"])
            o.set("x.matter_product", d["product"])
        o.unknown.append({"kind": "decoded", "id": d["format"]})
    return o

def _new(address, random, ts, sensor, raw, rssi=None, kind="advertisement"):
    o = Observation("ble", address, ts, sensor=sensor, kind=kind, raw_sha256=hashlib.sha256(raw).hexdigest())
    o.set("adv.addr_type", addr_type(address, random))
    o.set("radio.rssi", None if rssi is None else float(rssi))
    return o

def parse_extended(payload: bytes, ts, sensor="local", rssi=None, random=True, periodic=False, address=None):
    """126/127: common extended advertising payload."""
    if not payload:
        raise ValueError("empty extended PDU")
    hlen, mode = payload[0] & 0x3F, payload[0] >> 6
    if 1 + hlen > len(payload):
        raise ValueError("truncated extended header")
    header, data = payload[1:1 + hlen], payload[1 + hlen:]
    flags, off, found = (header[0] if header else 0), 1, {}
    for bit, name, size in ((0, "adva", 6), (1, "target", 6), (2, "cte", 1), (3, "adi", 2), (4, "aux", 3),
                            (5, "sync", 18), (6, "tx", 1)):
        if flags >> bit & 1:
            if off + size > len(header):
                raise ValueError("extended header field overruns")
            found[name] = header[off:off + size]; off += size
    if "adva" in found:
        address = mac(found["adva"][::-1])
    if not address:
        address = "unknown-advertiser"
    o = _new(address, random, ts, sensor, payload, rssi, "periodic" if periodic else "extended")
    o.set("adv.connectable", mode == 1)
    if "adi" in found:
        o.set("adv.sid", struct.unpack("<H", found["adi"])[0] >> 12)
    if "aux" in found:
        o.set("adv.secondary_phy", PHYS.get(found["aux"][2] >> 5, "reserved"))
    if "sync" in found:
        o.set("adv.periodic_interval", struct.unpack_from("<H", found["sync"], 2)[0] * 1.25)
    if "tx" in found:
        o.set("adv.tx_power", float(struct.unpack("b", found["tx"])[0]))
    return apply_ad(o, data)

def parse_ll(frame: bytes, ts, sensor="local", rssi=None):
    """link-layer advertising packet: access address, header, payload, crc."""
    if len(frame) < 9 or struct.unpack_from("<I", frame)[0] != ADV_AA:
        raise ValueError("not a BLE advertising-channel packet")
    h0, ln = frame[4], frame[5]
    ptype, txadd = h0 & 0x0F, bool(h0 & 0x40)
    payload = frame[6:6 + ln]
    if len(payload) != ln:
        raise ValueError("truncated BLE PDU")
    if ptype == 7:
        return parse_extended(payload, ts, sensor, rssi, txadd)
    if ptype not in (0, 1, 2, 4, 6):
        return None                          # scan and connect requests are not collected
    if len(payload) < 6:
        raise ValueError("advertising PDU without address")
    o = _new(mac(payload[:6][::-1]), txadd, ts, sensor, frame, rssi, PDU[ptype])
    o.set("adv.connectable", ptype in (0, 1)).set("adv.scan_response", ptype == 4)
    return apply_ad(o, b"" if ptype == 1 else payload[6:])

def merge_scan_responses(observations, window=1.0):        # 128
    out, last = [], {}
    for o in sorted(observations, key=lambda x: x.ts):
        key = (o.subject, o.sensor)
        if o.get("adv.scan_response") and key in last and o.ts - last[key].ts <= window:
            base = last[key]
            for name, f in o.fields.items():
                if name == "adv.ad_types" and name in base.fields:
                    base.fields[name].value = base.fields[name].value + f.value
                elif name == "adv.scan_response":
                    base.fields[name] = f
                elif name not in base.fields:
                    base.fields[name] = f
            base.unknown += o.unknown
            continue
        out.append(o); last[key] = o
    return out

MAJOR_CLASS = {0: "misc", 1: "computer", 2: "phone", 3: "network", 4: "audio_video", 5: "peripheral",
               6: "imaging", 7: "wearable", 8: "toy", 9: "health"}

def class_of_device(cod: int) -> dict:
    return {"major": MAJOR_CLASS.get(cod >> 8 & 0x1F, "uncategorized"), "minor": cod >> 2 & 0x3F,
            "services": [n for bit, n in ((16, "positioning"), (17, "networking"), (18, "rendering"),
                                          (19, "capturing"), (20, "object_transfer"), (21, "audio"),
                                          (22, "telephony"), (23, "information")) if cod >> bit & 1]}

def parse_eir(address, data: bytes, ts, sensor="local", rssi=None, cod=None):   # 130
    o = Observation("bt_classic", address.lower(), ts, sensor=sensor, kind="inquiry",
                    raw_sha256=hashlib.sha256(data).hexdigest())
    o.set("radio.rssi", None if rssi is None else float(rssi)).set("cap.class_of_device", cod)
    return apply_ad(o, data[:240])

def from_gatt(address, services: dict, ts, scope, sensor="local"):        # 131
    """services: {service_uuid: {char_uuid: bytes}}. only for enrolled devices."""
    if not scope.enrolled(address):
        raise PermissionError("GATT reads are limited to enrolled devices")
    o = Observation("ble", address.lower(), ts, sensor=sensor, kind="gatt")
    tree = {s.lower(): {c.lower(): bytes(v).hex() for c, v in chars.items()} for s, chars in services.items()}
    o.set("svc.gatt", tree)
    for s, chars in services.items():
        for c, v in chars.items():
            if c.lower().startswith("00002a26"):
                o.set("x.firmware", bytes(v).decode("utf-8", "replace"))
    return o
