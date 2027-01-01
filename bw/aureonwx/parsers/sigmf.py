"""133-140: SigMF ingestion, provenance, calibration, spectral features, uncertainty, occupancy, modulation."""
from __future__ import annotations
import cmath, hashlib, json, math, struct
from datetime import datetime
from ..schema import Observation

FORMATS = {"cf32_le": ("<f", 4, 1.0, 0.0), "ci16_le": ("<h", 2, 32768.0, 0.0),
           "ci8": ("b", 1, 128.0, 0.0), "cu8": ("B", 1, 128.0, 127.5)}

def samples(data: bytes, datatype: str, limit=1 << 18):
    if datatype not in FORMATS:
        raise ValueError(f"unsupported datatype {datatype}")
    fmt, size, scale, bias = FORMATS[datatype]
    n = min(len(data) // (2 * size), limit)
    vals = [(v[0] - bias) / scale for v in struct.iter_unpack(fmt, data[:n * 2 * size])]
    return [complex(vals[i], vals[i + 1]) for i in range(0, len(vals), 2)]

def fft(x):
    n = len(x)
    if n & (n - 1) or not n:
        raise ValueError("fft length must be a power of two")
    a, j = list(x), 0
    for i in range(1, n):
        bit = n >> 1
        while j & bit:
            j ^= bit; bit >>= 1
        j |= bit
        if i < j:
            a[i], a[j] = a[j], a[i]
    size = 2
    while size <= n:
        step = cmath.exp(-2j * math.pi / size)
        for s in range(0, n, size):
            w = 1
            for k in range(size // 2):
                u, v = a[s + k], a[s + k + size // 2] * w
                a[s + k], a[s + k + size // 2] = u + v, u - v
                w *= step
        size <<= 1
    return a

def psd(x, nfft=256):
    """welch power spectrum, dc in the middle."""
    if len(x) < nfft:
        raise ValueError("not enough samples")
    win = [0.5 - 0.5 * math.cos(2 * math.pi * i / nfft) for i in range(nfft)]
    norm = sum(w * w for w in win)
    acc, segs = [0.0] * nfft, 0
    for s in range(0, len(x) - nfft + 1, nfft // 2):
        spec = fft([x[s + i] * win[i] for i in range(nfft)])
        for i, v in enumerate(spec):
            acc[i] += abs(v) ** 2 / norm
        segs += 1
        if segs >= 256:
            break
    p = [v / segs for v in acc]
    return p[nfft // 2:] + p[:nfft // 2]

def occupancy(p, floor=None, margin_db=10.0):            # 138
    floor = sorted(p)[len(p) // 10] if floor is None else floor
    thr = max(floor, 1e-20) * 10 ** (margin_db / 10)
    return sum(v > thr for v in p) / len(p)

def features(x, sample_rate, nfft=256) -> dict:          # 136
    p = psd(x, nfft)
    total = sum(p) or 1e-30
    freqs = [(i - nfft / 2) * sample_rate / nfft for i in range(nfft)]
    cum, lo, hi = 0.0, None, None
    for f, v in zip(freqs, p):
        cum += v
        if lo is None and cum >= 0.005 * total:
            lo = f
        if hi is None and cum >= 0.995 * total:
            hi = f
    powers = [abs(v) ** 2 for v in x]
    mean = sum(powers) / len(powers) or 1e-30
    peak = max(range(nfft), key=p.__getitem__)
    return {"power_db": 10 * math.log10(mean), "papr_db": 10 * math.log10((max(powers) or 1e-30) / mean),
            "centroid_hz": sum(f * v for f, v in zip(freqs, p)) / total, "peak_hz": freqs[peak],
            "bandwidth_hz": (hi if hi is not None else freqs[-1]) - (lo if lo is not None else freqs[0]),
            "flatness": math.exp(sum(math.log(v + 1e-30) for v in p) / nfft) / (total / nfft),
            "occupancy": occupancy(p)}

def modulation_family(x) -> dict:                        # 139
    """a coarse hypothesis from envelope and phase statistics. never an identification."""
    amp = [abs(v) for v in x]
    mean = sum(amp) / len(amp) or 1e-30
    cv = math.sqrt(sum((a - mean) ** 2 for a in amp) / len(amp)) / mean
    dphi = [cmath.phase(x[i] * x[i - 1].conjugate()) for i in range(1, len(x))]
    mu = sum(dphi) / len(dphi)
    var = sum((d - mu) ** 2 for d in dphi) / len(dphi)
    if cv < 0.1:
        family = "unmodulated_carrier" if var < 0.01 else "constant_envelope_fsk_or_psk"
    elif 0.4 < cv < 0.65:
        family = "noise_like_or_multicarrier"
    else:
        family = "amplitude_varying"
    return {"family": family, "layer": "inferred", "confidence": 0.5, "envelope_cv": cv, "phase_var": var}

class Calibration:                                       # 135
    def __init__(self):
        self.receivers = {}

    def register(self, rx, offset_db, std_db, valid_from=0.0, reference=""):
        if std_db < 0:
            raise ValueError("std_db must be non-negative")
        self.receivers.setdefault(rx, []).append((valid_from, offset_db, std_db, reference))

    def apply(self, rx, value_db, ts=0.0):
        """returns (corrected value, standard uncertainty, calibrated?)."""
        rows = sorted(r for r in self.receivers.get(rx, []) if r[0] <= ts)
        if not rows:
            return value_db, 6.0, False
        _, off, std, _ = rows[-1]
        return value_db + off, std, True

def quality_uncertainty(values, calibration_std=6.0) -> dict:          # 137
    n = len(values)
    if not n:
        return {"n": 0, "mean": None, "std_uncertainty": None}
    mean = sum(values) / n
    var = sum((v - mean) ** 2 for v in values) / (n - 1) if n > 1 else 36.0
    u = math.sqrt(var / n + calibration_std ** 2)
    return {"n": n, "mean": mean, "std_uncertainty": u, "ci95": (mean - 1.96 * u, mean + 1.96 * u)}

def ingest(meta_text: str, data: bytes, sensor="sdr", calibration: Calibration | None = None):
    """133/134: returns one observation per capture segment, with provenance."""
    meta = json.loads(meta_text)
    g = meta["global"]
    dtype, rate = g["core:datatype"], float(g["core:sample_rate"])
    digest = hashlib.sha512(data).hexdigest()
    if g.get("core:sha512") and g["core:sha512"].lower() != digest:
        raise ValueError("sigmf data does not match core:sha512")
    size = FORMATS.get(dtype, (None, 1))[1] * 2
    caps = sorted(meta.get("captures") or [{}], key=lambda c: c.get("core:sample_start", 0))
    out = []
    for i, cap in enumerate(caps):
        start = cap.get("core:sample_start", 0) * size
        end = caps[i + 1].get("core:sample_start", 0) * size if i + 1 < len(caps) else len(data)
        x = samples(data[start:end], dtype)
        if len(x) < 256:
            continue
        stamp = cap.get("core:datetime")
        ts = datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp() if stamp else 0.0
        o = Observation("sdr", str(g.get("core:hw", sensor)), ts, sensor=sensor, kind="capture",
                        raw_sha256=hashlib.sha256(data[start:end]).hexdigest())
        f = features(x, rate)
        o.set("sig.sample_rate", rate).set("sig.center_freq", float(cap.get("core:frequency", 0)))
        o.set("sig.sha512", digest)
        o.derive("sig.features", {**f, "modulation": modulation_family(x),
                                  "recorder": g.get("core:recorder", ""), "version": g.get("core:version", ""),
                                  "calibrated": bool(calibration and calibration.receivers.get(sensor))},
                 ["sig.sample_rate", "sig.sha512"])
        o.derive("sig.occupancy", f["occupancy"], ["sig.features"])
        out.append(o)
    return out
