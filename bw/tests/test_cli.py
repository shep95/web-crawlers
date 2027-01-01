"""the command line, run for real in a clean folder."""
import json, os, subprocess, sys, tempfile, unittest
from pathlib import Path
from .fx import capture, AP

class Cli(unittest.TestCase):
    def test_full_run(self):
        root = str(Path(__file__).resolve().parent.parent)
        with tempfile.TemporaryDirectory() as d:
            def run(*a, ok=True):
                r = subprocess.run([sys.executable, "-m", "aureonwx", *a], cwd=d, capture_output=True, text=True,
                                   env={**os.environ, "PYTHONPATH": root}, timeout=60)
                self.assertEqual(r.returncode == 0, ok, r.stderr)
                return r.stdout + r.stderr
            run("init", "tester")
            self.assertIn("not authorized", run("scan", "ble", ok=False))
            run("enroll", AP, "router")
            Path(d, "c.pcap").write_bytes(capture())
            run("ingest", "c.pcap")
            for cmd in ("audit", "report", "changes", "graph", "coverage", "retention", "analyze", "export", "query"):
                run(cmd)
            self.assertTrue(json.loads(run("verify"))["ok"])
            if os.name != "nt":                      # windows has no posix file modes
                self.assertEqual(os.stat(Path(d, "scope.json")).st_mode & 0o777, 0o600)
