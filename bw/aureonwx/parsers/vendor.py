"""129: manufacturer and service-data plugins.  add one with @company(id) or @service("uuid")."""
import struct

COMPANY, SERVICE = {}, {}

def company(cid):
    def deco(fn):
        COMPANY[cid] = fn
        return fn
    return deco

def service(uuid):
    def deco(fn):
        SERVICE[uuid] = fn
        return fn
    return deco

def _uuid(b):
    h = b.hex()
    return f"{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:]}"

@company(0x004C)
def apple(data):
    if len(data) >= 23 and data[:2] == b"\x02\x15":
        return {"format": "ibeacon", "uuid": _uuid(data[2:18]), "major": struct.unpack_from(">H", data, 18)[0],
                "minor": struct.unpack_from(">H", data, 20)[0], "power": struct.unpack_from("b", data, 22)[0]}
    return {"format": "apple", "message_type": data[0] if data else None}   # payload is not interpreted

@company(0x0006)
def microsoft(data):
    return {"format": "microsoft", "scenario": data[0] if data else None}

@service("feaa")
def eddystone(data):
    kinds = {0x00: "uid", 0x10: "url", 0x20: "tlm", 0x30: "eid"}
    return {"format": "eddystone", "frame": kinds.get(data[0], "unknown") if data else None}

@service("fff6")
def matter(data):
    if len(data) < 8:
        raise ValueError("short matter advertisement")
    op, disc, vid, pid, flags = struct.unpack_from("<BHHHB", data)
    return {"format": "matter", "opcode": op, "discriminator": disc & 0x0FFF, "version": disc >> 12,
            "vendor": vid, "product": pid, "additional_data": bool(flags & 1)}

def decode(table, key, data):
    fn = table.get(key)
    if not fn:
        return None
    try:
        return fn(data)
    except Exception as exc:          # a faulty plugin must never stop ingestion
        return {"format": "error", "error": str(exc)}
