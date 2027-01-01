"""one-click live test: passive wi-fi and bluetooth scan of this computer's surroundings."""
import os, subprocess, sys, venv
here = os.path.dirname(os.path.abspath(__file__))
os.chdir(here)
log = open("results.txt", "w", encoding="utf-8")

def step(title, *cmd):
    print(f"- {title} ...", flush=True)
    log.write(f"\n===== {title} =====\n")
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, errors="replace", timeout=240,
                           env={**os.environ, "PYTHONIOENCODING": "utf-8"})
        log.write(r.stdout[-40000:] + r.stderr[-8000:] + f"\n[exit {r.returncode}]\n")
    except Exception as exc:
        log.write(f"[could not run: {exc!r}]\n")
    log.flush()

if not os.path.isdir("env"):
    print("- setting up a private python environment ...", flush=True)
    venv.create("env", with_pip=True)
py = os.path.join("env", "Scripts" if os.name == "nt" else "bin", "python")
step("install libraries", py, "-m", "pip", "install", "--quiet", "bleak", "cryptography")
aw = (py, "-m", "aureonwx")
if not os.path.exists("scope.json"):
    step("init", *aw, "init", "owner")
step("allow capture for one hour", *aw, "allow-capture", "--hours", "1")
step("doctor", *aw, "doctor")
step("wifi scan", *aw, "scan", "wifi")
step("bluetooth scan (20 seconds)", *aw, "scan", "ble", "--seconds", "20")
step("analysis", *aw, "analyze")
step("integrity", *aw, "verify")
step("test suite on this computer", py, "-m", "unittest", "discover", "-s", "tests", "-t", ".")
print("\ndone. results are in results.txt")
