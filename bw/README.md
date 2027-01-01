# bw: the bluetooth and wi-fi crawler

omnispider crawls the web. this one "crawls" the radios around a computer, passively. from the repo root
`node dist/cli.js bw <command>` (or `npm run dev -- bw <command>`) does the same as `python3 -m aureonwx <command>` inside `bw/`,
except that its `scope.json` and database go in whatever folder you run it from. needs python 3.10+. it is not part of the server image,
which has no radios. not yet proven on real radio hardware. on windows, `scope.json` is protected only by the folder's own permissions.
windows may also require location services for wi-fi scanning.


passive wireless metadata intelligence: wi-fi, bluetooth le and classic, 802.15.4, sdr captures and local services.
python 3.10+. no required dependencies. `bleak` adds live ble, `cryptography` adds encrypted exports, `scapy` is only for one cross-check test.

## start

```
python3 -m aureonwx demo                         # synthetic data, no radio needed
python3 -m aureonwx init yourname                # creates scope.json (keep it private: it holds the key)
python3 -m aureonwx enroll AA:BB:CC:DD:EE:FF "my router" --asset home
python3 -m aureonwx ingest capture.pcapng
python3 -m aureonwx analyze
python3 -m aureonwx report
```

live radios: on windows double-click `RUN-LIVE-TEST.bat`. on linux (wi-fi scan usually needs root):

```
python3 -m aureonwx doctor
python3 -m aureonwx allow-capture --hours 4 --subnet 192.168.1.0/24
python3 -m aureonwx scan wifi --iface wlan0
python3 -m aureonwx scan ble --seconds 30
```

## what it will and will not do

- listens and reads. no injection, deauthentication, cracking, pairing or writing to devices.
- live capture is refused until the scope file names an owner and permits it.
- only devices you enroll keep their address and name. everything else gets a pseudonym that changes daily.
- gatt reads work only on enrolled devices and only read device information.
- capture only where you are allowed to. local law still applies.

## query

`protocol=wifi and radio.rssi>-60 and not sec.mode=WPA3-SAE` . operators `= != > < >= <= ~`, `and or not ( )`.

## api

`python3 -m aureonwx serve` listens on 127.0.0.1:8787 with a bearer token.
`/observations?q=` `/findings` `/graph` `/verify` `/export?format=` `/stream`

## one pipeline

```
capture -> scope filter -> alerts, timing, baselines -> evidence store
        -> cycle: findings, changes, history, snapshots -> picture: everything joined -> what to look at next
```

`engine.py` is that pipeline. every command and live radio goes through it, and it remembers between runs.

```
python3 -m aureonwx run ble --interval 30   # or no radio name for all of them
python3 -m aureonwx run --interval 30            # keep crawling; ctrl-c to stop
python3 -m aureonwx analyze --section privacy    # inventory topology radio sensors coverage privacy history next integrity sharing report
```

things only you can tell it: `survey` (signal at a measured distance), `calibrate`, `pair`, `mitigate`, `advisories`.

## layout

`aureonwx/` engine, schema, authz, store, query, api, verify . `parsers/` capture formats . `collect/` live adapters .
`intel/` temporal, graph, signal, privacy, control . `tools/gate.py` the 156-task completion gate.

## limits

- nothing here has touched a real radio yet. `TASKS.md` marks what still needs one.
- run one writer at a time. `serve` can read alongside, but two `run`/`ingest` processes on one database would
  overwrite each other's memory.
- `run` applies retention every cycle, which also removes imported captures older than the policy (30 days).
- the evidence chain detects edits. cutting the newest entries is only detectable if you keep `chain_head`
  (printed by `analyze`) somewhere else.
- findings are observations, not proof. anything inferred is labelled `inferred`.
