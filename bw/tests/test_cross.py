"""independent check: frames built by scapy (not by our fixtures) must decode the same way."""
import unittest
try:
    from scapy.all import RadioTap, Dot11, Dot11Beacon, Dot11Elt, Dot11EltRSN, RSNCipherSuite, AKMSuite, raw
    from scapy.layers.bluetooth4LE import BTLE, BTLE_ADV, BTLE_ADV_IND
    from scapy.layers.bluetooth import EIR_Hdr, EIR_CompleteLocalName, EIR_Flags
except ImportError:
    raw = None
from aureonwx.parsers import radiotap, dot11, ble

@unittest.skipUnless(raw, "scapy not installed")
class Cross(unittest.TestCase):
    def test_wifi_against_scapy(self):
        frame = (RadioTap(present="Rate+Channel+dBm_AntSignal", Rate=2, ChannelFrequency=5180, dBm_AntSignal=-61)
                 / Dot11(type=0, subtype=8, addr1="ff:ff:ff:ff:ff:ff", addr2="02:01:02:03:04:05", addr3="02:01:02:03:04:05")
                 / Dot11Beacon(cap="ESS+privacy", beacon_interval=102) / Dot11Elt(ID="SSID", info=b"scapy-net")
                 / Dot11EltRSN(group_cipher_suite=RSNCipherSuite(cipher=4), pairwise_cipher_suites=[RSNCipherSuite(cipher=4)],
                               akm_suites=[AKMSuite(suite=8)], mfp_capable=1, mfp_required=1))
        meta, body = radiotap.parse(raw(frame))
        o = dot11.parse(body, 1.0, rt=meta)
        self.assertEqual((o.get("net.ssid"), o.get("radio.channel"), o.get("radio.rssi"), o.get("radio.rate"),
                          o.get("net.beacon_interval"), o.get("sec.mode"), o.get("sec.pmf_required"), o.errors),
                         ("scapy-net", 36, -61.0, 2.0, 102, "WPA3-SAE", True, []))

    def test_ble_against_scapy(self):
        pkt = (BTLE(access_addr=0x8E89BED6) / BTLE_ADV(TxAdd=1) / BTLE_ADV_IND(
            AdvA="c1:02:03:04:05:06", data=[EIR_Hdr() / EIR_Flags(flags=6), EIR_Hdr() / EIR_CompleteLocalName(local_name=b"scapy-tag")]))
        o = ble.parse_ll(raw(pkt), 1.0)
        self.assertEqual((o.subject, o.get("adv.name"), o.get("adv.flags"), o.get("adv.addr_type"), o.errors),
                         ("c1:02:03:04:05:06", "scapy-tag", 6, "random_static", []))
