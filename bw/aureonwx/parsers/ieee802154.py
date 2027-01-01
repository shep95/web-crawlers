"""13: 802.15.4 MAC plus zigbee / thread classification."""
import hashlib, struct
from ..schema import Observation

FRAME_TYPES = {0: "beacon", 1: "data", 2: "ack", 3: "mac_command"}

def parse(frame: bytes, ts, sensor="local", has_fcs=False):
    if has_fcs:
        frame = frame[:-2]
    if len(frame) < 3:
        raise ValueError("802.15.4 frame too short")
    fcf = struct.unpack_from("<H", frame)[0]
    ftype, secured, compress = fcf & 7, bool(fcf & 8), bool(fcf & 0x40)
    dmode, smode = fcf >> 10 & 3, fcf >> 14 & 3
    off = 3

    def take(n):
        nonlocal off
        if off + n > len(frame):
            raise ValueError("truncated 802.15.4 addressing")
        off += n
        return frame[off - n:off]

    def address(mode):
        return take(2 if mode == 2 else 8)[::-1].hex() if mode in (2, 3) else None

    pan = dst = src = None
    if dmode:
        pan = struct.unpack("<H", take(2))[0]
        dst = address(dmode)
    if smode:
        if not (compress and dmode):
            pan = struct.unpack("<H", take(2))[0]
        src = address(smode)
    payload = frame[off:]
    proto = "ieee802154"
    if not secured and payload:
        if ftype == 1 and len(payload) >= 8 and (payload[0] >> 2 & 0x0F) == 2 and payload[0] & 3 in (0, 1):
            proto = "zigbee"
        elif ftype == 1 and (payload[0] & 0xE0 == 0x60 or payload[0] & 0xC0 == 0x80):
            proto = "thread"          # 6LoWPAN IPHC or mesh header
        elif ftype == 0 and len(payload) >= 7 and payload[4] == 0:
            proto = "zigbee"          # zigbee beacon protocol id
    o = Observation(proto, src or "broadcast-source", ts, sensor=sensor, kind="frame",
                    raw_sha256=hashlib.sha256(frame).hexdigest())
    o.set("frame.type", FRAME_TYPES.get(ftype, "reserved")).set("frame.seq", frame[2])
    o.set("frame.protected", secured).set("net.pan_id", pan).set("net.peer", dst)
    if proto != "ieee802154":
        o.fields["frame.type"].confidence = 0.8
    return o
