#!/usr/bin/env python3
"""Contract checks for the network sources daemon (payload/smb) built for the host
(make -C payload/smb -f Makefile.host), against a real FTP, WebDAV or SFTP server.

Opt-in, not part of `make test-payload`: it needs a server. Example with Docker:

  python3 payload/tests/smbd_contract.py --daemon payload/smb/build/host/ps5upload-smb-host \
      --data /tmp/smbd-contract --proto ftp --host 127.0.0.1 --port 2121 --user t --password t \
      --folder games --many many --big games/big.bin --big-local /srv/ftp/games/big.bin

The daemon gets a fresh key in --data and is stopped at the end. Checks: probe, a paged listing of
--many (every entry once), stat, ranged-read equivalence through a copy down (sha256 of --big
against --big-local), a copy back up and its rename, the library scan of --folder, and removal.
For a TLS or SFTP server, the first probe must answer host_key_unknown with a fingerprint; the run then
trusts it (or --host-key) and goes on. Passwords are never printed.
"""
import argparse
import hashlib
import json
import os
import secrets
import socket
import subprocess
import sys
import time

KEY = ""
PORT = 19183


def ask(req, timeout=60):
    req = dict(req, key=KEY)
    with socket.create_connection(("127.0.0.1", PORT), timeout=timeout) as s:
        s.sendall(json.dumps(req).encode() + b"\n")
        buf = b""
        while not buf.endswith(b"\n"):
            chunk = s.recv(1 << 20)
            if not chunk:
                break
            buf += chunk
    return json.loads(buf)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def wait_job(job, what):
    t0 = time.time()
    while True:
        st = ask({"op": "job", "job": job})
        if st.get("state") != "running":
            secs = time.time() - t0
            mib = st.get("bytes_done", 0) / 1048576 / max(secs, 0.001)
            print(f"  {what}: {st.get('state')} {st.get('error') or ''} {st.get('bytes_done')} bytes "
                  f"{secs:.1f} s {mib:.1f} MiB/s reconnects {st.get('reconnects')} ({st.get('info')})")
            return st
        time.sleep(0.5)


def main():
    global KEY, PORT
    ap = argparse.ArgumentParser()
    ap.add_argument("--daemon", required=True)
    ap.add_argument("--data", required=True)
    ap.add_argument("--daemon-port", type=int, default=19183)
    ap.add_argument("--proto", required=True)
    ap.add_argument("--host", required=True)
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--user", default="")
    ap.add_argument("--password", default="")
    ap.add_argument("--base", default="")
    ap.add_argument("--host-key", default="")
    ap.add_argument("--ssh-key", default="", help="SFTP: a private key file for public-key sign-in")
    ap.add_argument("--folder", default="")
    ap.add_argument("--many", default="")
    ap.add_argument("--big", default="")
    ap.add_argument("--big-local", default="")
    ap.add_argument("--upload-to", default="w")
    a = ap.parse_args()
    PORT = a.daemon_port
    os.makedirs(a.data, exist_ok=True)
    KEY = secrets.token_hex(32)
    with open(os.path.join(a.data, "daemon.key"), "w") as f:
        f.write(KEY + "\nhost\n")
    proc = subprocess.Popen([a.daemon])
    failures = 0

    def check(cond, what):
        nonlocal failures
        print(("ok   " if cond else "FAIL ") + what)
        if not cond:
            failures += 1

    try:
        for _ in range(50):
            try:
                if ask({"op": "ping"}, 2).get("ok"):
                    break
            except OSError:
                time.sleep(0.1)
        conn = {"proto": a.proto, "host": a.host, "user": a.user, "password": a.password, "base": a.base}
        if a.port:
            conn["port"] = a.port
        if a.host_key:
            conn["host_key"] = a.host_key
        if a.ssh_key:
            with open(a.ssh_key) as f:
                conn["ssh_key"] = f.read()
        r = ask(dict(conn, op="probe", path=a.folder))
        if r.get("error") == "host_key_unknown":
            check(r.get("fingerprint", "").startswith("SHA256:"), f"first contact asks to trust {r.get('fingerprint')} ({r.get('subject')})")
            conn["host_key"] = r["fingerprint"]
            wrong = dict(conn, host_key="SHA256:" + "A" * 43)
            r2 = ask(dict(wrong, op="probe", path=a.folder))
            check(r2.get("error") == "host_key_changed", "another fingerprint is refused as changed")
            r = ask(dict(conn, op="probe", path=a.folder))
        check(r.get("ok") is True, f"probe: {r.get('info')} free={r.get('free')}")
        if a.many:
            t0 = time.time()
            names, off, total = [], 0, None
            while True:
                p = ask(dict(conn, op="list", path=a.many, offset=off, limit=256))
                names += [e["name"] for e in p.get("entries", [])]
                total = p.get("total")
                if not p.get("more"):
                    break
                off = p["next"]
            check(len(names) == total == len(set(names)), f"paged listing of {a.many}: {len(names)} entries in {time.time() - t0:.2f} s")
        if a.big:
            st = ask(dict(conn, op="stat", path=a.big))
            check(st.get("kind") == "file", f"stat {a.big}: {st.get('size')} bytes")
            dest = os.path.join(a.data, "down.bin")
            if os.path.exists(dest):
                os.remove(dest)
            j = ask(dict(conn, op="copy", dir="down", src=a.big, dest=os.path.abspath(dest), overwrite=True, read_ahead=True))
            s = wait_job(j["job"], "copy down")
            check(s.get("state") == "done", "copy down finished")
            if a.big_local:
                check(sha256(dest) == sha256(a.big_local), "copy down: sha256 matches the source")
            up = f"{a.upload_to}/contract-up.bin"
            j = ask(dict(conn, op="copy", dir="up", src=os.path.abspath(dest), dest=up, overwrite=True))
            s = wait_job(j["job"], "copy up")
            check(s.get("state") == "done", "copy up finished")
            st2 = ask(dict(conn, op="stat", path=up))
            check(st2.get("size") == st.get("size"), "uploaded size matches")
            r = ask(dict(conn, op="rename", path=up, to=f"{a.upload_to}/contract-up2.bin"))
            check(r.get("ok") is True, "rename in one folder")
            j = ask(dict(conn, op="remove", path=f"{a.upload_to}/contract-up2.bin"))
            check(wait_job(j["job"], "remove").get("state") == "done", "remove")
            os.remove(dest)
        if a.folder:
            j = ask(dict(conn, op="scan", source="contract", path=a.folder))
            s = wait_job(j["job"], "library scan")
            check(s.get("state") == "done", f"library scan: {s.get('files_total')} games in {s.get('files_done')} entries")
            res = os.path.join(a.data, "library", "contract.json")
            if os.path.exists(res):
                items = json.load(open(res)).get("items", [])
                print("  found: " + ", ".join(f"{i.get('kind')}:{i.get('title') or i.get('name')}" for i in items))
    finally:
        try:
            ask({"op": "quit"}, 5)
        except OSError:
            pass
        proc.wait(timeout=20)
    print("contract: " + ("ok" if not failures else f"{failures} failure(s)"))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
