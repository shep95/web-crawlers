"""windows netsh reading, against sample text in netsh's layout (not captured from a real machine)."""
import sys, unittest
from unittest import mock
from aureonwx.collect import live
from .fx import scope

NETS = """
Interface name : Wi-Fi
There are 2 networks currently visible.

SSID 1 : home
    Authentication          : WPA2-Personal
    Encryption              : CCMP
    BSSID 1                 : AA:BB:CC:00:11:22
         Signal             : 80%
         Radio type         : 802.11ax
         Band               : 5 GHz
         Channel            : 36
    BSSID 2                 : aa:bb:cc:00:11:23
         Signal             : 40%
         Channel            : 6

SSID 2 : 
    Authentication          : Open
    Encryption              : None
    BSSID 1                 : de:ad:be:ef:00:01
         Signal             : 20%
         Channel            : 11
"""
LINK = """
    Name                   : Wi-Fi
    State                  : connected
    AP BSSID               : aa:bb:cc:00:11:22
    Receive rate (Mbps)    : 866.7
    Transmit rate (Mbps)   : 780
    Signal                 : 90%
"""

class Windows(unittest.TestCase):
    def test_networks(self):
        a, b, c = live.parse_netsh_networks(NETS, 1.0)
        self.assertEqual((a.subject, a.get("net.ssid"), a.get("radio.rssi"), a.get("radio.channel"), a.get("sec.mode")),
                         ("aa:bb:cc:00:11:22", "home", -60.0, 36, "WPA2-PSK"))
        self.assertEqual(b.get("sec.mode"), "WPA2-PSK")
        self.assertEqual((c.get("net.ssid"), c.get("sec.mode")), (None, "open"))

    def test_platform_switch(self):
        with mock.patch.object(sys, "platform", "win32"):
            self.assertEqual(len(live.scan_wifi(scope(), "x", run=lambda c: NETS, now=1.0)), 3)
            self.assertEqual(live.link_telemetry(scope(), "x", run=lambda c: LINK, now=1.0).get("link.signal"), -55.0)
            with self.assertRaises(RuntimeError):
                live.scan_wifi(scope(), "x", run=lambda c: "Location permission is required", now=1.0)
