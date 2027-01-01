"""pcap / pcapng reader and writer (117, capture metadata)."""
from __future__ import annotations
import struct

LINK_DOT11, LINK_RADIOTAP, LINK_BLE, LINK_BLE_PHDR, LINK_154_FCS, LINK_154 = 105, 127, 251, 256, 195, 230
MAX_PACKET = 262144

def read(data: bytes):
    """yields (timestamp, linktype, frame, wire_length). stops cleanly on truncation."""
    if data[:4] == b"\x0a\x0d\x0d\x0a":
        yield from _pcapng(data)
        return
    for e in "<>":
        if len(data) >= 24 and struct.unpack(e + "I", data[:4])[0] in (0xA1B2C3D4, 0xA1B23C4D):
            break
    else:
        raise ValueError("not a pcap or pcapng file")
    scale = 1e-9 if struct.unpack(e + "I", data[:4])[0] == 0xA1B23C4D else 1e-6
    link = struct.unpack_from(e + "I", data, 20)[0] & 0xFFFF
    off = 24
    while off + 16 <= len(data):
        sec, frac, incl, orig = struct.unpack_from(e + "IIII", data, off); off += 16
        if incl > MAX_PACKET or off + incl > len(data):
            return
        yield sec + frac * scale, link, data[off:off + incl], orig
        off += incl

def _pcapng(data):
    off, e, ifaces = 0, "<", []
    while off + 12 <= len(data):
        if data[off:off + 4] == b"\x0a\x0d\x0d\x0a":
            e = "<" if data[off + 8:off + 12] == b"\x4d\x3c\x2b\x1a" else ">"; ifaces = []
        btype, blen = struct.unpack_from(e + "II", data, off)
        if blen < 12 or blen % 4 or off + blen > len(data):
            return
        body = data[off + 8:off + blen - 4]
        if btype == 1 and len(body) >= 8:
            link, res, o = struct.unpack_from(e + "H", body)[0], 1e-6, 8
            while o + 4 <= len(body):
                code, ln = struct.unpack_from(e + "HH", body, o)
                if code == 0:
                    break
                if code == 9 and ln >= 1 and o + 4 < len(body):
                    v = body[o + 4]; res = 2.0 ** -(v & 0x7F) if v & 0x80 else 10.0 ** -v
                o += 4 + ((ln + 3) & ~3)
            ifaces.append((link, res))
        elif btype == 6 and len(body) >= 20:
            iface, hi, lo, cap, orig = struct.unpack_from(e + "IIIII", body)
            if iface < len(ifaces) and cap <= min(MAX_PACKET, len(body) - 20):
                link, res = ifaces[iface]
                yield ((hi << 32) | lo) * res, link, body[20:20 + cap], orig
        off += blen

def write(packets, linktype: int) -> bytes:
    out = [struct.pack("<IHHiIII", 0xA1B2C3D4, 2, 4, 0, 0, MAX_PACKET, linktype)]
    for ts, frame in packets:
        sec = int(ts); usec = int(round((ts - sec) * 1e6))
        out.append(struct.pack("<IIII", sec, usec, len(frame), len(frame)) + frame)
    return b"".join(out)
