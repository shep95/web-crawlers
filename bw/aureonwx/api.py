"""30/152/153: token-authenticated read API with a JSONL event stream. binds to loopback by default."""
from __future__ import annotations
import hmac, json, queue
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs
from .authz import require, Denied
from .intel import privacy, graph
from .engine import Organism
from .query import QueryError
from .schema import canonical

def event(oid, obs) -> str:                                  # 153
    return canonical({"type": "observation", "version": 1, "id": oid, "ts": obs.ts, "data": obs.to_dict()}) + "\n"

def serve(store, tokens: dict, host="127.0.0.1", port=8787):
    """tokens: {token: role}."""
    if not tokens or any(len(t) < 16 for t in tokens):
        raise ValueError("tokens of 16+ characters are required")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, code, body, ctype="application/json"):
            data = body.encode() if isinstance(body, str) else json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def _role(self):
            got = self.headers.get("Authorization", "").removeprefix("Bearer ").encode()
            return next((r for t, r in tokens.items() if hmac.compare_digest(t.encode(), got)), None)

        def do_GET(self):
            role = self._role()
            if not role:
                return self._send(401, {"error": "missing or bad token"})
            url = urlparse(self.path)
            q = {k: v[0] for k, v in parse_qs(url.query).items()}
            try:
                require(role, "read")
                if url.path == "/observations":
                    limit = max(1, min(int(q.get("limit", 100)), 1000))
                    return self._send(200, [o.to_dict() for o in store.query(q.get("q", ""), limit)])
                if url.path == "/findings":
                    return self._send(200, privacy.audit(store.query(q.get("q", ""))))
                if url.path == "/graph":
                    return self._send(200, graph.build(store.query(), store.scope).to_dict())
                if url.path == "/picture":
                    return self._send(200, json.dumps(Organism(store).picture(), default=str))
                if url.path == "/verify":
                    return self._send(200, store.verify())
                if url.path == "/export":
                    require(role, "export")
                    return self._send(200, store.export(q.get("format", "jsonl"), q.get("q", "")), "text/plain; charset=utf-8")
                if url.path == "/stream":
                    return self._stream(int(q.get("max", 100)), float(q.get("timeout", 30)))
                return self._send(404, {"error": "unknown path"})
            except Denied as exc:
                return self._send(403, {"error": str(exc)})
            except (QueryError, ValueError) as exc:
                return self._send(400, {"error": str(exc)})

        def _stream(self, count, timeout):
            box = queue.Queue(maxsize=1000)
            def push(oid, obs):
                try:
                    box.put_nowait(event(oid, obs))
                except queue.Full:
                    pass                                  # a slow reader never blocks ingestion
            store.listeners.append(push)
            try:
                self.send_response(200)
                self.send_header("Content-Type", "application/x-ndjson")
                self.end_headers()
                self.wfile.flush()
                for _ in range(min(count, 10000)):
                    self.wfile.write(box.get(timeout=min(timeout, 300)).encode())
                    self.wfile.flush()
            except (queue.Empty, OSError):
                pass
            finally:
                store.listeners.remove(push)

    return ThreadingHTTPServer((host, port), Handler)
