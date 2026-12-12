#!/usr/bin/env python3
"""Authorized, one-shot origin/public controls. These are NOT GPT calls.
Run as an operator with a private JSON state file. Each lane runs once.
Always expires its own experiment and restores only the proxy config it owns.
"""
import asyncio
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import pathlib
import shutil
import sqlite3
import subprocess
import sys
import time
import urllib.request

DURATIONS = dict(A=120, B=360, C=600, D=1800, E=3600)


def emit(**data):
    print(json.dumps(dict(time=time.time(), **data), ensure_ascii=False), flush=True)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def request(cfg, base, path, data, timeout):
    # No implicit proxy, especially for the loopback origin control.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(base + path, json.dumps(data).encode(),
                                 headers={"Content-Type": "application/json", "Authorization": "Bearer " + cfg["token"]})
    with opener.open(req, timeout=timeout) as response:
        return json.load(response)


def control(cfg, kind, lane, seconds):
    base = "http://127.0.0.1:18787" if kind == "origin" else "https://mcp.bubuzi.cc"
    started = time.monotonic()
    emit(kind=kind, lane=lane, phase="start", seconds=seconds)
    try:
        value = request(cfg, base, "/wait-matrix-control/wait", dict(kind=kind, lane=lane), seconds + 120)
        elapsed = round((time.monotonic() - started) * 1000)
        ack = request(cfg, base, "/wait-matrix-control/confirm",
                      dict(kind=kind, id=value["id"], receipt=value["receipt"]), 30)
        emit(kind=kind, lane=lane, phase="end", status=value["status"], serverMs=value["elapsedMs"],
             clientMs=elapsed, confirmed=ack.get("confirmed", False))
    except Exception as error:
        # Exception class/status only, never credentials, request bodies or receipt tokens.
        emit(kind=kind, lane=lane, phase="error", error=type(error).__name__,
             http=getattr(error, "code", None), clientMs=round((time.monotonic()-started)*1000))


async def main(cfg, db_path):
    asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(max_workers=10, thread_name_prefix='matrix-control'))
    emit(phase="begin", run=cfg["run"], note="origin/public controls only; real GPT calls are separate")
    await asyncio.gather(*(asyncio.to_thread(control, cfg, kind, lane, seconds)
                           for kind in ("origin", "public") for lane, seconds in DURATIONS.items()))
    # Do not restore while an already-started real GPT lane is still waiting.
    # The run has an explicit expiry, so this is never an unbounded daemon.
    while time.time()*1000 < cfg["expires"]:
        with sqlite3.connect(db_path) as db:
            waiting = db.execute("SELECT count(*) FROM matrix_samples WHERE run=? AND kind='dot' AND status='waiting'", (cfg["run"],)).fetchone()[0]
        if not waiting:
            break
        await asyncio.sleep(5)
    emit(phase="controls_finished")


def cleanup(cfg, db_path):
    with sqlite3.connect(db_path, timeout=10) as db:
        if not db.execute("SELECT 1 FROM matrix_runs WHERE run=?", (cfg["run"],)).fetchone():
            raise RuntimeError("Experiment ownership changed; do not alter another run")
        db.execute("UPDATE matrix_runs SET expires=0 WHERE run=?", (cfg["run"],))
    emit(phase="experiment_expired")
    target = pathlib.Path("/etc/nginx/conf.d/workspace-relay.conf")
    backup = pathlib.Path(cfg["restoreFrom"]).resolve()
    allowed = pathlib.Path.cwd().resolve() / "backups"
    if not backup.is_relative_to(allowed) or backup.name != "nginx.conf":
        raise RuntimeError("Unexpected restore source; manual restoration required")
    if digest(backup) != cfg["restoreSha256"]:
        raise RuntimeError("Backup mismatch; manual restoration required")
    if digest(target) == cfg["restoreSha256"]:
        emit(phase="proxy_already_restored")
        if cfg.get("cleanupUnit"):
            subprocess.run(["systemctl", "stop", cfg["cleanupUnit"] + ".timer"], check=False)
        return
    if digest(target) != cfg["experimentalSha256"]:
        raise RuntimeError("Proxy changed; manual restoration required")
    shutil.copyfile(backup, target)
    subprocess.run(["nginx", "-t"], check=True)
    subprocess.run(["systemctl", "reload", "nginx"], check=True)
    emit(phase="proxy_restored", sha256=digest(target))
    if cfg.get("cleanupUnit"):
        subprocess.run(["systemctl", "stop", cfg["cleanupUnit"] + ".timer"], check=False)


if __name__ == "__main__":
    cleanup_only = len(sys.argv) == 3 and sys.argv[1] == '--cleanup'
    if not cleanup_only and len(sys.argv) != 2:
        raise SystemExit("Usage: wait-matrix-control.py [--cleanup] PRIVATE_STATE_JSON")
    state = pathlib.Path(sys.argv[2] if cleanup_only else sys.argv[1]).resolve()
    cfg = json.loads(state.read_text())
    database = state.parent / "bindings.sqlite"
    if cleanup_only:
        cleanup(cfg, database)
        raise SystemExit(0)
    if cfg["expires"] <= time.time()*1000:
        raise SystemExit("Experiment expired; do not repeat a run")
    try:
        asyncio.run(main(cfg, database))
    finally:
        cleanup(cfg, database)
