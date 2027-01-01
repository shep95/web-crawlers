"""64/71/102/154-156: fuzzing, benchmarks, parser regression and end-to-end evidence validation."""
from __future__ import annotations
import hashlib, random, struct, time, tracemalloc
from .schema import canonical

ALLOWED = (ValueError, struct.error, IndexError)

def mutate(data: bytes, rng: random.Random) -> bytes:
    b = bytearray(data)
    for _ in range(rng.randint(1, 8)):
        op = rng.randrange(4)
        if op == 0 and b:
            b[rng.randrange(len(b))] = rng.randrange(256)
        elif op == 1 and b:
            del b[rng.randrange(len(b)):]
        elif op == 2:
            i = rng.randrange(len(b) + 1); b[i:i] = bytes(rng.randrange(256) for _ in range(rng.randint(1, 16)))
        elif b:
            b[rng.randrange(len(b))] = 0xFF
    return bytes(b)

def fuzz(parser, corpus, rounds=1000, seed=0):               # 154
    rng, crashes = random.Random(seed), []
    for i in range(rounds):
        case = mutate(rng.choice(corpus), rng)
        try:
            parser(case)
        except ALLOWED:
            pass
        except Exception as exc:
            crashes.append({"round": i, "error": repr(exc), "input": case.hex()})
    return {"rounds": rounds, "crashes": crashes}

def golden(parser, cases):                                   # 64
    """cases: {name: (input, expected_digest|None)} -> (current digests, names that changed)."""
    now, changed = {}, []
    for name, (data, expected) in cases.items():
        o = parser(data)
        d = hashlib.sha256(canonical({k: f.value for k, f in o.fields.items()}).encode()).hexdigest()
        now[name] = d
        if expected and expected != d:
            changed.append(name)
    return now, changed

def benchmark(fn, items):                                    # 71 / 155
    tracemalloc.start()
    t = time.perf_counter()
    for x in items:
        fn(x)
    dt = time.perf_counter() - t
    _, peak = tracemalloc.get_traced_memory(); tracemalloc.stop()
    return {"items": len(items), "seconds": dt, "per_second": len(items) / dt if dt else 0.0, "peak_bytes": peak}

def validate_evidence(store, findings):                      # 156 / 72
    """every finding must point at a stored record, and the chain must be intact."""
    known = set()
    for o in store.query():
        known.add(o.raw_sha256 or f"{o.sensor}@{o.ts}")
    orphan = [f["rule"] for f in findings if not f["evidence"] or not all(e in known for e in f["evidence"])]
    chain = store.verify()
    return {"ok": chain["ok"] and not orphan, "chain": chain, "unsupported_findings": orphan}
