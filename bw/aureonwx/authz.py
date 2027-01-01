"""authorization scope: enrolled assets, capture permission, pseudonyms, roles and field retention."""
from __future__ import annotations
import base64, hashlib, hmac, json, os, secrets, time

ROLES = {"viewer": {"read"}, "analyst": {"read", "export", "ingest"},
         "admin": {"read", "export", "ingest", "capture", "enroll", "purge"}}
# fields that can identify a person or place; dropped for anything not enrolled
IDENTIFYING = ("net.ssid", "adv.name", "net.bssid", "net.peer", "adv.mfg_data", "adv.service_data",
               "svc.txt", "svc.gatt", "cap.mld")
DEFAULT_RETENTION = {"*": 30 * 86400, "net.ssid": 7 * 86400, "adv.name": 7 * 86400, "adv.mfg_data": 7 * 86400,
                     "svc.gatt": 7 * 86400}

class Denied(PermissionError):
    pass

def normalize_id(ident: str) -> str:
    return ident.strip().lower().replace("-", ":")

class Scope:
    def __init__(self, data: dict | None = None):
        d = data or {}
        self.owner = d.get("owner", "")
        self.assets = {normalize_id(k): v for k, v in d.get("assets", {}).items()}   # 67
        self.subnets = d.get("subnets", [])
        self.capture_allowed = bool(d.get("capture_allowed", False))
        self.expires = float(d.get("expires", 0))
        self.retention = {**DEFAULT_RETENTION, **d.get("retention", {})}
        self.secret = bytes.fromhex(d["secret"]) if d.get("secret") else secrets.token_bytes(32)

    @classmethod
    def new(cls, owner: str, path: str) -> "Scope":
        s = cls({"owner": owner})
        s.save(path)
        return s

    @classmethod
    def load(cls, path: str) -> "Scope":
        with open(path) as fh:
            return cls(json.load(fh))

    def save(self, path: str) -> None:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as fh:
            json.dump({"owner": self.owner, "assets": self.assets, "subnets": self.subnets,
                       "capture_allowed": self.capture_allowed, "expires": self.expires,
                       "retention": self.retention, "secret": self.secret.hex()}, fh, indent=2)

    def enroll(self, ident: str, label: str, **meta):
        self.assets[normalize_id(ident)] = {"label": label, **meta}

    def enrolled(self, ident: str) -> bool:
        return normalize_id(ident) in self.assets

    def require_capture(self, now: float | None = None):      # 150
        now = time.time() if now is None else now
        if not (self.owner and self.capture_allowed):
            raise Denied("capture is not authorized: set owner and capture_allowed in the scope file")
        if self.expires and now > self.expires:
            raise Denied("capture authorization has expired")

    def pseudonym(self, ident: str, ts: float = 0.0, rotate=86400) -> str:
        epoch = int(ts // rotate) if rotate else 0
        mac = hmac.new(self.secret, f"{epoch}|{normalize_id(ident)}".encode(), hashlib.sha256)
        return "anon-" + mac.hexdigest()[:16]

    def minimize(self, obs):
        """only enrolled identifiers survive. each one is judged on its own, so a stranger talking to
        your router is still pseudonymized."""
        if obs.protocol == "sdr" or self.enrolled(obs.subject):
            return obs
        for name in IDENTIFYING:
            f = obs.fields.get(name)
            if f and not (name in ("net.bssid", "net.peer") and self.enrolled(f.value)):
                f.value = _redact(f.value)
        obs.subject = self.pseudonym(obs.subject, obs.ts)
        obs.unknown = [{"kind": u.get("kind"), "id": u.get("id"), "len": len(u.get("hex", "")) // 2} for u in obs.unknown]
        return obs

def _redact(v):
    return {list: ["[redacted]"], dict: {"redacted": True}}.get(type(v), "[redacted]")

def require(role: str, action: str):                           # 69
    if action not in ROLES.get(role, ()):
        raise Denied(f"role {role!r} may not {action}")

def encrypt(data: bytes, passphrase: str) -> bytes:
    """authenticated encryption for exports (needs the optional 'cryptography' package)."""
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    salt, nonce = os.urandom(16), os.urandom(12)
    key = hashlib.scrypt(passphrase.encode(), salt=salt, n=2**14, r=8, p=1, dklen=32)
    return b"AWX1" + salt + nonce + AESGCM(key).encrypt(nonce, data, b"awx")

def decrypt(blob: bytes, passphrase: str) -> bytes:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    if blob[:4] != b"AWX1":
        raise ValueError("not an aureon encrypted export")
    salt, nonce = blob[4:20], blob[20:32]
    key = hashlib.scrypt(passphrase.encode(), salt=salt, n=2**14, r=8, p=1, dklen=32)
    return AESGCM(key).decrypt(nonce, blob[32:], b"awx")
