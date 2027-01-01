"""001/046/123/149: live adapters. every entry point checks capture permission first (150)."""
from __future__ import annotations
import asyncio, ipaddress, os, re, shutil, socket, struct, subprocess, sys, time
from ..schema import Observation
from ..parsers import dot11, ble, radiotap

def capabilities(which=shutil.which, sys_root="/sys/class") -> dict:
    """what this machine can actually do. nothing is assumed."""
    def ls(p):
        try:
            return sorted(os.listdir(os.path.join(sys_root, p)))
        except OSError:
            return []
    wifi = [i for i in ls("net") if os.path.exists(os.path.join(sys_root, "net", i, "wireless"))]
    try:
        import bleak  # noqa: F401
        has_bleak = True
    except ImportError:
        has_bleak = False
    windows = sys.platform == "win32"
    if windows and which("netsh"):
        try:
            wifi = re.findall(r"^\s*Name\s*:\s*(.+?)\s*$", _run(["netsh", "wlan", "show", "interfaces"]), re.M)
        except (OSError, RuntimeError, subprocess.SubprocessError):
            wifi = []
    return {"platform": sys.platform, "wifi_interfaces": wifi, "bluetooth_adapters": ls("bluetooth"),
            "wifi_scan": bool(wifi and (which("netsh") if windows else which("iw") or which("nmcli"))),
            "ble_scan": bool(has_bleak and (ls("bluetooth") or sys.platform != "linux")),
            "classic_scan": bool(which("bluetoothctl") and ls("bluetooth")),
            "monitor_mode_tool": bool(which("iw")), "sdr_tool": bool(which("rtl_sdr") or which("hackrf_transfer"))}

def negotiate(wanted, caps=None) -> dict:
    caps = caps or capabilities()
    keys = {"wifi": "wifi_scan", "ble": "ble_scan", "bt_classic": "classic_scan", "sdr": "sdr_tool"}
    return {"granted": [w for w in wanted if caps.get(keys.get(w, ""))],
            "unavailable": [w for w in wanted if not caps.get(keys.get(w, ""))]}

def _run(cmd, timeout=30):
    r = subprocess.run(cmd, capture_output=True, text=True, errors="replace", timeout=timeout)
    if r.returncode:
        raise RuntimeError(f"{cmd[0]} failed: {(r.stdout + r.stderr).strip()[:300]}")
    return r.stdout

def _iface(name):
    if not re.fullmatch(r"[A-Za-z0-9_.:-]{1,15}", name) or name.startswith("-"):
        raise ValueError("invalid interface name")
    return name

def parse_iw_scan(text: str, ts: float, sensor="local"):
    out, o, akm = [], None, {}
    def done():
        if o is not None:
            rsn = {"akm": akm["akm"]} if "akm" in akm else None
            wpa = {} if akm.get("wpa") else None
            mode = "WPA" if rsn is None and wpa is not None else dot11.security_mode(akm.get("privacy", False), rsn, None)
            o.set("sec.mode", mode, layer="derived", confidence=0.9)
            if rsn:
                o.set("sec.akm", akm["akm"])
            out.append(o)
    for line in text.splitlines():
        m = re.match(r"BSS ([0-9a-fA-F:]{17})", line)
        if m:
            done(); akm = {}
            o = Observation("wifi", m.group(1).lower(), ts, sensor=sensor, kind="scan")
            o.set("net.bssid", m.group(1).lower()).set("frame.subtype", "beacon")
            continue
        if o is None:
            continue
        s = line.strip()
        if s.startswith("freq:"):
            f = float(s.split()[1]); ch, band = radiotap.freq_to_channel(int(f))
            o.set("radio.freq", f).set("radio.channel", ch).set("radio.band", band)
        elif s.startswith("signal:"):
            o.set("radio.rssi", float(s.split()[1]))
        elif s.startswith("SSID:") and len(s) > 6:
            o.set("net.ssid", s[6:])
        elif s.startswith("capability:"):
            akm["privacy"] = "Privacy" in s
        elif s.startswith(("RSN:", "WPA:")):
            akm["section"] = s[:3]
            if s.startswith("WPA:"):
                akm["wpa"] = True
        elif "Authentication suites:" in s and akm.get("section") != "WPA":
            names = s.split(":", 1)[1].replace("IEEE 802.1X", "802.1X").split()
            akm["akm"] = names
    done()
    return out

# --- windows: netsh (english output) -----------------------------------
def _netsh_mode(auth: str, cipher: str) -> str:
    a = auth.lower()
    if "wpa3" in a:
        return "WPA3-Enterprise" if "enterprise" in a else "WPA3-SAE"
    if "wpa2" in a:
        return "Enterprise" if "enterprise" in a else "WPA2-PSK"
    if "wpa" in a:
        return "WPA"
    if "owe" in a or "opportunistic" in a:
        return "OWE"
    return "WEP" if cipher.lower() == "wep" else "open"

def _netsh_radio(o, key, value):
    if key == "signal":                       # netsh gives quality in percent; dBm here is an estimate
        o.set("radio.rssi", int(value.rstrip("%")) / 2 - 100, layer="derived", confidence=0.5)
    elif key == "channel":
        o.set("radio.channel", int(value))
    elif key == "band":
        o.set("radio.band", value.split()[0])

def parse_netsh_networks(text: str, ts: float, sensor="local"):
    out, o, ssid, auth, cipher = [], None, "", "", ""
    for line in text.splitlines():
        key, sep, value = line.partition(":")
        key, value = key.strip().lower(), value.strip()
        if not sep:
            continue
        if re.fullmatch(r"ssid \d+", key):
            ssid, auth, cipher, o = value, "", "", None
        elif key == "authentication":
            auth = value
        elif key == "encryption":
            cipher = value
        elif re.fullmatch(r"bssid \d+", key):
            o = Observation("wifi", value.lower(), ts, sensor=sensor, kind="scan")
            o.set("net.bssid", value.lower()).set("frame.subtype", "beacon")
            if ssid:
                o.set("net.ssid", ssid)
            o.set("sec.mode", _netsh_mode(auth, cipher), layer="derived", confidence=0.9)
            out.append(o)
        elif o is not None:
            _netsh_radio(o, key, value)
    return out

def parse_netsh_link(text: str, ts: float, sensor="local"):
    fields = {}
    for line in text.splitlines():
        key, sep, value = line.partition(":")
        if sep:
            fields.setdefault(key.strip().lower(), value.strip())
    bssid = (fields.get("ap bssid") or fields.get("bssid") or "").lower()
    if not bssid:
        return None
    o = Observation("link", bssid, ts, sensor=sensor, kind="telemetry")
    o.set("net.bssid", bssid)
    for key, name in (("signal", "link.signal"), ("transmit rate (mbps)", "link.tx_bitrate"), ("receive rate (mbps)", "link.rx_bitrate")):
        if key in fields:
            v = float(fields[key].rstrip("%"))
            o.set(name, v / 2 - 100 if key == "signal" else v)
    return o

def scan_wifi(scope, iface, run=_run, now=None, sensor="local"):
    scope.require_capture()
    if sys.platform == "win32":
        text = run(["netsh", "wlan", "show", "networks", "mode=bssid"])
        found = parse_netsh_networks(text, now or time.time(), sensor)
        if not found:
            raise RuntimeError(f"no networks read from netsh: {text.strip()[:300]}")
        return found
    return parse_iw_scan(run(["iw", "dev", _iface(iface), "scan"]), now or time.time(), sensor)

def parse_iw_link(text: str, ts: float, sensor="local"):            # 123
    m = re.search(r"Connected to ([0-9a-fA-F:]{17})", text)
    if not m:
        return None
    o = Observation("link", m.group(1).lower(), ts, sensor=sensor, kind="telemetry")
    o.set("net.bssid", m.group(1).lower())
    for pat, name in ((r"signal:\s*(-?\d+)", "link.signal"), (r"tx bitrate:\s*([\d.]+)", "link.tx_bitrate"),
                      (r"rx bitrate:\s*([\d.]+)", "link.rx_bitrate")):
        hit = re.search(pat, text)
        if hit:
            o.set(name, float(hit.group(1)))
    return o

def link_telemetry(scope, iface, run=_run, now=None):
    scope.require_capture()
    if sys.platform == "win32":
        return parse_netsh_link(run(["netsh", "wlan", "show", "interfaces"]), now or time.time())
    return parse_iw_link(run(["iw", "dev", _iface(iface), "link"]), now or time.time())

def from_advertisement(address, adv, ts, sensor="local"):
    """bleak AdvertisementData -> observation (bleak gives decoded parts, not raw bytes)."""
    o = Observation("ble", address.lower(), ts, sensor=sensor, kind="advertisement")
    o.set("radio.rssi", float(adv.rssi) if adv.rssi is not None else None)
    o.set("adv.name", adv.local_name)
    if adv.tx_power is not None:
        o.set("adv.tx_power", float(adv.tx_power))
    raw = b""
    for uid in adv.service_uuids or []:
        short = uid[4:8] if uid.endswith("-0000-1000-8000-00805f9b34fb") else None
        u = bytes.fromhex(short)[::-1] if short else bytes.fromhex(uid.replace("-", ""))[::-1]
        raw += bytes([len(u) + 1, 0x03 if short else 0x07]) + u
    for cid, data in (adv.manufacturer_data or {}).items():
        body = cid.to_bytes(2, "little") + bytes(data)
        raw += bytes([len(body) + 1, 0xFF]) + body
    for uid, data in (adv.service_data or {}).items():
        short = uid[4:8] if uid.endswith("-0000-1000-8000-00805f9b34fb") else None
        if short:
            body = bytes.fromhex(short)[::-1] + bytes(data)
            raw += bytes([len(body) + 1, 0x16]) + body
    return ble.apply_ad(o, raw)

async def scan_ble(scope, seconds=10.0, sensor="local", scanner_cls=None):
    scope.require_capture()
    if scanner_cls is None:
        from bleak import BleakScanner as scanner_cls
    found = []
    async with scanner_cls(detection_callback=lambda d, a: found.append(from_advertisement(d.address, a, time.time(), sensor))):
        await asyncio.sleep(min(seconds, 300))
    return found

async def read_gatt(scope, address, client_cls=None):
    """read-only GATT metadata from an enrolled device. never writes."""
    scope.require_capture()
    if not scope.enrolled(address):
        raise PermissionError("GATT reads are limited to enrolled devices")
    if client_cls is None:
        from bleak import BleakClient as client_cls
    tree = {}
    async with client_cls(address) as client:
        for svc in client.services:
            chars = tree.setdefault(svc.uuid, {})
            if not svc.uuid.startswith("0000180a"):          # device information only
                continue
            for ch in svc.characteristics:
                if "read" in ch.properties:
                    chars[ch.uuid] = bytes(await client.read_gatt_char(ch))
    return ble.from_gatt(address, tree, time.time(), scope)

def parse_bluetoothctl(text: str, ts: float, sensor="local"):
    seen = {}
    for m in re.finditer(r"Device ([0-9A-F:]{17}) (.+)", text):
        addr, rest = m.group(1).lower(), m.group(2).strip()
        o = seen.setdefault(addr, Observation("bt_classic", addr, ts, sensor=sensor, kind="inquiry"))
        if rest.startswith("RSSI:"):
            v = re.search(r"-\d+", rest)
            if v:
                o.set("radio.rssi", float(v.group()))
        elif rest.startswith("Class:"):
            o.set("cap.class_of_device", int(rest.split()[1], 16))
        elif ":" not in rest:
            o.set("adv.name", rest)
    return list(seen.values())

def scan_classic(scope, seconds=10, run=_run):
    scope.require_capture()
    return parse_bluetoothctl(run(["bluetoothctl", "--timeout", str(int(min(seconds, 120))), "scan", "bredr"], seconds + 15), time.time())

# --- 046: authorized service discovery (mDNS) --------------------------
def mdns_query(name="_services._dns-sd._udp.local") -> bytes:
    q = b"".join(bytes([len(p)]) + p.encode() for p in name.split(".")) + b"\0"
    return struct.pack(">6H", 0, 0, 1, 0, 0, 0) + q + struct.pack(">HH", 12, 0x8001)

def _name(pkt, off, depth=0):
    labels = []
    while True:
        if off >= len(pkt) or depth > 10:
            raise ValueError("bad dns name")
        n = pkt[off]
        if n == 0:
            return ".".join(labels), off + 1
        if n & 0xC0 == 0xC0:
            ptr = (n & 0x3F) << 8 | pkt[off + 1]
            rest, _ = _name(pkt, ptr, depth + 1)
            return ".".join(labels + [rest]), off + 2
        labels.append(pkt[off + 1:off + 1 + n].decode("utf-8", "replace")); off += 1 + n

def parse_mdns(pkt: bytes, source_ip: str, ts: float):
    _, _, qd, an, ns, ar = struct.unpack_from(">6H", pkt)
    off, svcs = 12, {}
    for _ in range(qd):
        _, off = _name(pkt, off); off += 4
    for _ in range(min(an + ns + ar, 200)):
        name, off = _name(pkt, off)
        rtype, _, _, ln = struct.unpack_from(">HHIH", pkt, off); off += 10
        rdata_off, off = off, off + ln
        if rtype == 12:
            target, _ = _name(pkt, rdata_off)
            svcs.setdefault(target, {})["type"] = name
        elif rtype == 33:
            svcs.setdefault(name, {})["port"] = struct.unpack_from(">H", pkt, rdata_off + 4)[0]
        elif rtype == 16:
            txt, p = {}, rdata_off
            while p < off:
                item = pkt[p + 1:p + 1 + pkt[p]].decode("utf-8", "replace"); p += 1 + pkt[p]
                if item:
                    k, _, v = item.partition("="); txt[k] = v
            svcs.setdefault(name, {})["txt"] = txt
    out = []
    for inst, d in svcs.items():
        kind = d.get("type") or ".".join(inst.split(".")[1:])
        proto = "matter" if kind.startswith("_matter") else "link"
        o = Observation(proto, source_ip, ts, kind="service")
        o.set("svc.type", kind).set("svc.port", d.get("port")).set("svc.txt", d.get("txt")).set("adv.name", inst)
        out.append(o)
    return out

def in_scope_ip(scope, ip):
    addr = ipaddress.ip_address(ip)
    return any(addr in ipaddress.ip_network(n, strict=False) for n in scope.subnets)

def discover_services(scope, seconds=3.0, sock=None, name="_services._dns-sd._udp.local"):
    scope.require_capture()
    if not scope.subnets:
        raise PermissionError("no authorized subnets in scope")
    s = sock or socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    out, end = [], time.time() + seconds
    try:
        s.settimeout(0.5)
        s.sendto(mdns_query(name), ("224.0.0.251", 5353))
        while time.time() < end:
            try:
                pkt, (ip, _) = s.recvfrom(9000)
            except socket.timeout:
                continue
            if in_scope_ip(scope, ip):
                try:
                    out += parse_mdns(pkt, ip, time.time())
                except (ValueError, struct.error, IndexError):
                    pass
    finally:
        s.close()
    return out
