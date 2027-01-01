"""117: radiotap header parser."""
import struct

# bit: (name, size, alignment, struct format)
FIELDS = {0: ("tsft", 8, 8, "<Q"), 1: ("flags", 1, 1, "<B"), 2: ("rate", 1, 1, "<B"), 3: ("channel", 4, 2, "<HH"),
          4: ("fhss", 2, 2, "<H"), 5: ("signal", 1, 1, "<b"), 6: ("noise", 1, 1, "<b"), 7: ("lock", 2, 2, "<H"),
          8: ("tx_atten", 2, 2, "<H"), 9: ("db_tx_atten", 2, 2, "<H"), 10: ("tx_power", 1, 1, "<b"),
          11: ("antenna", 1, 1, "<B"), 12: ("db_signal", 1, 1, "<B"), 13: ("db_noise", 1, 1, "<B"),
          14: ("rx_flags", 2, 2, "<H")}

def parse(data: bytes):
    """returns (metadata, payload). raises ValueError on a malformed header."""
    if len(data) < 8 or data[0] != 0:
        raise ValueError("bad radiotap header")
    length = struct.unpack_from("<H", data, 2)[0]
    if length < 8 or length > len(data):
        raise ValueError("bad radiotap length")
    words, off = [], 4
    while True:
        if off + 4 > length:
            raise ValueError("truncated radiotap bitmap")
        word = struct.unpack_from("<I", data, off)[0]; words.append(word); off += 4
        if not word & 0x80000000:
            break
    meta = {}
    for bit in range(29):
        if not words[0] >> bit & 1:
            continue
        if bit not in FIELDS:
            meta["unparsed_from_bit"] = bit
            break
        name, size, align, fmt = FIELDS[bit]
        off = (off + align - 1) // align * align
        if off + size > length:
            raise ValueError("truncated radiotap field")
        vals = struct.unpack_from(fmt, data, off); off += size
        meta[name] = vals if len(vals) > 1 else vals[0]
    payload = data[length:]
    if meta.get("flags", 0) & 0x10:      # frame includes FCS
        payload = payload[:-4]
    return meta, payload

def freq_to_channel(mhz: int):
    if mhz == 2484:
        return 14, "2.4"
    if 2412 <= mhz <= 2472:
        return (mhz - 2407) // 5, "2.4"
    if mhz == 5935:
        return 2, "6"
    if 5955 <= mhz <= 7115:
        return (mhz - 5950) // 5, "6"
    if 5000 <= mhz <= 5895:
        return (mhz - 5000) // 5, "5"
    return None, None
