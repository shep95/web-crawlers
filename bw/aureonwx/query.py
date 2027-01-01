"""70/152: small safe query language.  example:  protocol=wifi and radio.rssi>-60 and not sec.mode=WPA3"""
import re

_TOK = re.compile(r"\s*(\(|\)|>=|<=|!=|=|>|<|~|\"[^\"]*\"|[^\s()<>=!~\"]+)")

class QueryError(ValueError):
    pass

def compile_query(text: str):
    text = text.strip()
    if not text:
        return lambda o: True
    if len(text) > 2000:
        raise QueryError("query too long")
    toks, pos = [], 0
    while pos < len(text):
        m = _TOK.match(text, pos)
        if not m:
            raise QueryError(f"bad token at {pos}")
        toks.append(m.group(1)); pos = m.end()
    i, depth = 0, 0

    def peek():
        return toks[i].lower() if i < len(toks) else None

    def take():
        nonlocal i
        if i >= len(toks):
            raise QueryError("unexpected end of query")
        i += 1
        return toks[i - 1]

    def expr():
        parts = [term()]
        while peek() == "or":
            take(); parts.append(term())
        return lambda o: any(p(o) for p in parts)

    def term():
        parts = [factor()]
        while peek() == "and":
            take(); parts.append(factor())
        return lambda o: all(p(o) for p in parts)

    def factor():
        nonlocal depth
        depth += 1
        if depth > 50:
            raise QueryError("query nested too deeply")
        t = take()
        if t.lower() == "not":
            inner = factor(); fn = lambda o: not inner(o)
        elif t == "(":
            fn = expr()
            if take() != ")":
                raise QueryError("missing )")
        else:
            op, want = take(), take().strip('"')
            if op not in (">=", "<=", "!=", "=", ">", "<", "~"):
                raise QueryError(f"bad operator {op}")
            fn = _compare(t, op, want)
        depth -= 1
        return fn

    result = expr()
    if i != len(toks):
        raise QueryError(f"unexpected {toks[i]!r}")
    return result

def _compare(name, op, want):
    def run(o):
        have = getattr(o, name) if name in ("protocol", "subject", "sensor", "ts", "kind") else o.get(name)
        if have is None:
            return False
        if op == "~":
            return want.lower() in str(have).lower()
        if op in ("=", "!="):
            if isinstance(have, list):
                hit = want.lower() in [str(x).lower() for x in have]
            else:
                hit = str(have).lower() == want.lower()
                if not hit and isinstance(have, (int, float)):
                    try:
                        hit = float(have) == float(want)
                    except ValueError:
                        pass
            return hit if op == "=" else not hit
        try:
            a, b = float(have), float(want)
        except (TypeError, ValueError):
            return False
        return {">": a > b, "<": a < b, ">=": a >= b, "<=": a <= b}[op]
    return run
