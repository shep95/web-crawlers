"""hand-built fixtures: every byte here is synthetic."""
import struct, math, json, cmath
from aureonwx.schema import Observation
from aureonwx.authz import Scope
from aureonwx.store import Store
from aureonwx.parsers import pcap, ble, dot11

AP = "02:aa:bb:cc:dd:01"
STA = "02:aa:bb:cc:dd:02"
TAG = "c4:11:22:33:44:55"
T0 = 1_700_000_000.0
mb = lambda s: bytes.fromhex(s.replace(":", ""))
ie = lambda i, b: bytes([i, len(b)]) + b
ext = lambda i, b: ie(255, bytes([i]) + b)

def rsn(akm=(8,), pairwise=(4,), caps=0x00C0):
    s = lambda n: b"\x00\x0f\xac" + bytes([n])
    return (struct.pack("<H", 1) + s(4) + struct.pack("<H", len(pairwise)) + b"".join(map(s, pairwise))
            + struct.pack("<H", len(akm)) + b"".join(map(s, akm)) + struct.pack("<H", caps))

def beacon(ssid=b"labnet", channel=6, extra=b"", privacy=True, sec=None, bssid=AP):
    body = struct.pack("<QHH", 12345, 100, 0x0010 if privacy else 0) + ie(0, ssid) + ie(1, b"\x82\x84\x8b\x96") + ie(3, bytes([channel]))
    if sec is not None:
        body += ie(48, sec)
    return struct.pack("<HH", 0x0080, 0) + b"\xff" * 6 + mb(bssid) + mb(bssid) + struct.pack("<H", 16) + body + extra

def data_frame(sta=STA, ap=AP, retry=False):
    flags = 0x01 | (0x08 if retry else 0) | 0x40
    return bytes([0x08, flags, 0, 0]) + mb(ap) + mb(sta) + mb(ap) + struct.pack("<H", 32) + b"\x00" * 8

def probe(ssid=b"homenet", sta=STA):
    return struct.pack("<HH", 0x0040, 0) + b"\xff" * 6 + mb(sta) + b"\xff" * 6 + struct.pack("<H", 48) + ie(0, ssid)

def radiotap(frame, signal=-48, noise=-95, freq=2437):
    present = (1 << 1) | (1 << 3) | (1 << 5) | (1 << 6)
    body = struct.pack("<BxHHbb", 0, freq, 0x00A0, signal, noise)
    return struct.pack("<BBHI", 0, 0, 8 + len(body), present) + body + frame

def ad(t, b):
    return bytes([len(b) + 1, t]) + b

ADV = ad(1, b"\x06") + ad(9, b"Lab Tag") + ad(3, b"\x0f\x18") + ad(0x0A, b"\x04") + ad(0xFF, b"\xff\xff\x01\x02\x03")

def ll(payload, addr=TAG, ptype=0, txadd=True):
    pdu = mb(addr)[::-1] + payload
    return struct.pack("<I", ble.ADV_AA) + bytes([ptype | (0x40 if txadd else 0), len(pdu)]) + pdu + b"\0\0\0"

def extended(data=ADV, sync=False, addr=TAG):
    flags = 0x01 | 0x08 | 0x40 | (0x20 if sync else 0x10)
    head = bytes([flags]) + mb(addr)[::-1] + struct.pack("<H", 5 << 12 | 7)
    head += struct.pack("<HH", 0, 80) + bytes(14) if sync else bytes([10, 0, 1 << 5])
    head += struct.pack("b", -4)
    return bytes([len(head)]) + head + data

def obs(subject=TAG, ts=T0, protocol="ble", sensor="local", kind="advertisement", **f):
    o = Observation(protocol, subject, ts, sensor=sensor, kind=kind, raw_sha256=f"{abs(hash((subject, ts, sensor, str(f)))):064x}")
    for k, v in f.items():
        o.set(k.replace("__", "."), v)
    return o

def scope(*ids, **extra):
    s = Scope({"owner": "tester", "capture_allowed": True, "subnets": ["192.168.50.0/24"], **extra})
    for i in ids or (AP, STA, TAG):
        s.enroll(i, "lab")
    return s

def wifi(frame=None, ts=T0, **rt):
    from aureonwx.parsers import radiotap as r
    meta, body = r.parse(radiotap(frame or beacon(sec=rsn()), **rt))
    return dot11.parse(body, ts, "local", meta)

def capture():
    return pcap.write([(T0, radiotap(beacon(sec=rsn()))), (T0 + 1, radiotap(data_frame())), (T0 + 2, radiotap(probe()))], pcap.LINK_RADIOTAP)

def iq(n=2048, tone=0.125):
    return b"".join(struct.pack("<ff", math.cos(2 * math.pi * tone * i), math.sin(2 * math.pi * tone * i)) for i in range(n))

def sigmf_meta(data, sha=True):
    import hashlib
    g = {"core:datatype": "cf32_le", "core:sample_rate": 1_000_000, "core:hw": "lab-sdr", "core:recorder": "fixture", "core:version": "1.0.0"}
    if sha:
        g["core:sha512"] = hashlib.sha512(data).hexdigest()
    return json.dumps({"global": g, "captures": [{"core:sample_start": 0, "core:frequency": 2.44e9, "core:datetime": "2026-01-01T00:00:00Z"}]})
