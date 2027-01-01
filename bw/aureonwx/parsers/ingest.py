"""one entry point for capture files. a bad packet is counted, never fatal (65)."""
from . import pcap, radiotap, dot11, ble, ieee802154
import struct

def ingest_capture(data: bytes, sensor="local"):
    observations, stats = [], {"packets": 0, "parsed": 0, "skipped": 0, "errors": {}}
    for ts, link, frame, _wire in pcap.read(data):
        stats["packets"] += 1
        try:
            if link == pcap.LINK_RADIOTAP:
                meta, body = radiotap.parse(frame)
                o = dot11.parse(body, ts, sensor, meta)
            elif link == pcap.LINK_DOT11:
                o = dot11.parse(frame, ts, sensor)
            elif link == pcap.LINK_BLE:
                o = ble.parse_ll(frame, ts, sensor)
            elif link == pcap.LINK_BLE_PHDR:
                if len(frame) < 10:
                    raise ValueError("short BLE pseudo header")
                flags = struct.unpack_from("<H", frame, 8)[0]
                rssi = struct.unpack_from("b", frame, 1)[0] if flags & 2 else None
                o = ble.parse_ll(frame[10:], ts, sensor, rssi)
            elif link in (pcap.LINK_154, pcap.LINK_154_FCS):
                o = ieee802154.parse(frame, ts, sensor, link == pcap.LINK_154_FCS)
            else:
                raise ValueError(f"unsupported link type {link}")
        except (ValueError, struct.error, IndexError) as exc:
            stats["errors"][str(exc)] = stats["errors"].get(str(exc), 0) + 1
            continue
        if o is None:
            stats["skipped"] += 1
        else:
            stats["parsed"] += 1; observations.append(o)
    return ble.merge_scan_responses(observations), stats
