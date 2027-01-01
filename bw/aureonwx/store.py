"""10: sqlite storage with dedupe, hash-chained evidence, retention, replay and export."""
from __future__ import annotations
import hashlib, hmac, json, sqlite3, threading, time
from .schema import Observation, canonical
from .query import compile_query

class Store:
    def __init__(self, scope, path=":memory:", dedupe_window=1.0):
        self.scope, self.window = scope, dedupe_window
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.lock = threading.RLock()
        self.listeners = []
        self.db.executescript("""
          PRAGMA journal_mode=WAL;
          CREATE TABLE IF NOT EXISTS obs(id INTEGER PRIMARY KEY AUTOINCREMENT, protocol TEXT, subject TEXT, sensor TEXT,
              ts REAL, last_ts REAL, count INTEGER, sig TEXT, body TEXT);
          CREATE INDEX IF NOT EXISTS obs_subject ON obs(subject, ts);
          CREATE INDEX IF NOT EXISTS obs_sig ON obs(sig, last_ts);
          CREATE TABLE IF NOT EXISTS chain(seq INTEGER PRIMARY KEY, obs_id INTEGER, action TEXT, content TEXT,
              prev TEXT, mac TEXT);
          CREATE TABLE IF NOT EXISTS state(key TEXT PRIMARY KEY, value TEXT);
        """)

    def close(self):
        self.db.close()

    def __del__(self):
        db = getattr(self, "db", None)
        if db:
            db.close()

    def head(self) -> str:
        """latest chain mac. note it somewhere else: without it, cutting the newest entries is invisible."""
        with self.lock:
            row = self.db.execute("SELECT mac FROM chain ORDER BY seq DESC LIMIT 1").fetchone()
        return row[0] if row else ""

    # --- evidence chain -------------------------------------------------
    def _mac(self, prev, obs_id, action, content):
        return hmac.new(self.scope.secret, f"{prev}|{obs_id}|{action}|{content}".encode(), hashlib.sha256).hexdigest()

    def _link(self, obs_id, action, content):
        row = self.db.execute("SELECT mac FROM chain ORDER BY seq DESC LIMIT 1").fetchone()
        prev = row[0] if row else ""
        self.db.execute("INSERT INTO chain(obs_id,action,content,prev,mac) VALUES(?,?,?,?,?)",
                        (obs_id, action, content, prev, self._mac(prev, obs_id, action, content)))

    def verify(self) -> dict:                                  # 68 / 156
        prev, latest, problems = "", {}, []
        with self.lock:
            for seq, oid, action, content, p, mac in self.db.execute("SELECT * FROM chain ORDER BY seq"):
                if p != prev or not hmac.compare_digest(mac, self._mac(p, oid, action, content)):
                    problems.append(f"chain broken at {seq}")
                prev, latest[oid] = mac, (action, content)
            seen = set()
            for oid, body in self.db.execute("SELECT id, body FROM obs"):
                seen.add(oid)
                action, content = latest.get(oid, ("", ""))
                if hashlib.sha256(body.encode()).hexdigest() != content:
                    problems.append(f"record {oid} does not match its evidence")
            problems += [f"record {o} vanished without a purge entry"
                         for o, (a, _) in latest.items() if o not in seen and a != "purge"]
        return {"ok": not problems, "problems": problems, "entries": len(latest)}

    # --- ingest ---------------------------------------------------------
    @staticmethod
    def _signature(o):                                          # 63
        vals = {k: f.value for k, f in o.fields.items() if k not in ("frame.seq", "time.tsf", "radio.rssi", "radio.snr")}
        return hashlib.sha256(canonical([o.protocol, o.subject, o.sensor, o.kind, vals]).encode()).hexdigest()

    def add(self, obs: Observation) -> int:
        obs = self.scope.minimize(Observation.from_dict(obs.to_dict()))
        sig, body = self._signature(obs), canonical(obs.to_dict())
        with self.lock, self.db:
            row = self.db.execute("SELECT id FROM obs WHERE sig=? AND ?-ts >= 0 AND ?-ts < ? ORDER BY id DESC LIMIT 1",
                                  (sig, obs.ts, obs.ts, self.window)).fetchone()
            if row:
                self.db.execute("UPDATE obs SET count=count+1, last_ts=MAX(last_ts,?) WHERE id=?", (obs.ts, row[0]))
                return row[0]
            oid = self.db.execute("INSERT INTO obs(protocol,subject,sensor,ts,last_ts,count,sig,body) VALUES(?,?,?,?,?,1,?,?)",
                                  (obs.protocol, obs.subject, obs.sensor, obs.ts, obs.ts, sig, body)).lastrowid
            self._link(oid, "add", hashlib.sha256(body.encode()).hexdigest())
        for fn in list(self.listeners):
            fn(oid, obs)
        return oid

    def add_all(self, items):
        return [self.add(o) for o in items]

    # --- read -----------------------------------------------------------
    def query(self, text="", limit=None, since=None, until=None) -> list[Observation]:
        match = compile_query(text)
        sql, args = "SELECT body, count, id FROM obs WHERE 1", []
        if since is not None:
            sql += " AND ts>=?"; args.append(since)
        if until is not None:
            sql += " AND ts<=?"; args.append(until)
        out = []
        with self.lock:
            for body, count, oid in self.db.execute(sql + " ORDER BY ts, id", args):
                o = Observation.from_dict(json.loads(body))
                o.count, o.row_id = count, oid        # how many sightings this record stands for
                if match(o):
                    out.append(o)
                    if limit and len(out) >= limit:
                        break
        return out

    def get_state(self, key, default=None):
        with self.lock:
            row = self.db.execute("SELECT value FROM state WHERE key=?", (key,)).fetchone()
        return json.loads(row[0]) if row else default

    def put_state(self, key, value):
        with self.lock, self.db:
            self.db.execute("INSERT OR REPLACE INTO state(key,value) VALUES(?,?)", (key, json.dumps(value)))

    def counts(self):
        with self.lock:
            n, raw = self.db.execute("SELECT COUNT(*), COALESCE(SUM(count),0) FROM obs").fetchone()
        return {"stored": n, "received": raw}

    def replay(self, sink, speed=0.0, sleep=time.sleep):
        prev = None
        for o in self.query():
            if speed and prev is not None:
                sleep(max(0.0, (o.ts - prev) / speed))
            prev = o.ts
            sink(o)

    # --- retention (69 / 151) --------------------------------------------
    def apply_retention(self, now=None) -> dict:
        now = time.time() if now is None else now
        rules, removed, redacted = self.scope.retention, 0, 0
        with self.lock, self.db:
            for oid, ts, body in self.db.execute("SELECT id, last_ts, body FROM obs").fetchall():
                age = now - ts
                if age > rules["*"]:
                    self.db.execute("DELETE FROM obs WHERE id=?", (oid,)); self._link(oid, "purge", ""); removed += 1
                    continue
                d = json.loads(body)
                stale = [n for n in d["fields"] if n in rules and age > rules[n]]
                if stale:
                    for n in stale:
                        del d["fields"][n]
                    new = canonical(d)
                    self.db.execute("UPDATE obs SET body=? WHERE id=?", (new, oid))
                    self._link(oid, "redact", hashlib.sha256(new.encode()).hexdigest()); redacted += len(stale)
        return {"purged": removed, "fields_removed": redacted}

    def export(self, fmt="jsonl", text="") -> str:              # 30
        rows = [o.to_dict() for o in self.query(text)]
        if fmt == "jsonl":
            return "".join(canonical(r) + "\n" for r in rows)
        if fmt == "json":
            return json.dumps(rows, indent=2)
        if fmt == "csv":
            import csv, io
            names = sorted({k for r in rows for k in r["fields"]})
            buf = io.StringIO(); w = csv.writer(buf)
            w.writerow(["ts", "protocol", "subject", "sensor"] + names)
            for r in rows:
                w.writerow([_safe_cell(x) for x in [r["ts"], r["protocol"], r["subject"], r["sensor"]]
                            + [r["fields"].get(n, {}).get("value", "") for n in names]])
            return buf.getvalue()
        raise ValueError(f"unknown format {fmt}")

def _safe_cell(v):
    """stop advertised names from becoming spreadsheet formulas."""
    return "'" + v if isinstance(v, str) and v[:1] in "=+-@\t\r" else v
