#!/usr/bin/env python3
# PS5Upload Play - the app's guest and companion code (play-cli) against the stand-in engine.
# Usage: e2e_host.py PLAY_CLI WORKDIR
# SPDX-License-Identifier: GPL-3.0-or-later
import json
import os
import subprocess
import sys
import time

here = os.path.dirname(os.path.abspath(__file__))
cli, work = sys.argv[1], sys.argv[2]
os.makedirs(work, exist_ok=True)
failures = 0


def check(cond, what):
    global failures
    print(("ok   " if cond else "FAIL ") + what)
    if not cond:
        failures += 1


def engine(name, *extra):
    report = os.path.join(work, name + ".json")
    port_file = os.path.join(work, name + ".port")
    for f in (report, port_file):
        if os.path.exists(f):
            os.remove(f)
    p = subprocess.Popen([sys.executable, "-I", os.path.join(here, "fake_engine.py"), "--report", report,
                          "--port-file", port_file, *extra])
    for _ in range(100):
        if os.path.exists(port_file) and open(port_file).read():
            break
        time.sleep(0.05)
    return p, int(open(port_file).read()), report


def finish(p, report):
    time.sleep(0.5)
    p.terminate()
    p.wait()
    return json.load(open(report))


def run(*args, timeout=30):
    out = subprocess.run([cli, *args], capture_output=True, text=True, timeout=timeout)
    return out.stdout + out.stderr


# 1. A guest joins by code, gets pictures and sound, sends pads with raw bits, leaves.
p, port, rep = engine("guest", "--seconds", "6")
out = run("join", "127.0.0.1", str(port), "abc-def", "--seconds", "3")
r = finish(p, rep)
check("phase joined" in out and "phase ended left" in out, "guest joins and leaves")
h = r["hellos"][0] if r["hellos"] else {}
check(h.get("code") == "abc-def" and h.get("name") == "play-cli", "hello carries the code and name")
caps = h.get("client", {}).get("caps", {})
check(h.get("client", {}).get("kind") == "ps5" and h.get("client", {}).get("app") == "play", "hello says ps5/play")
check(caps == {"hevc": True, "main10": True, "raw_pad": True, "timing": True}, "hello caps (Main10 shown tone-mapped)")
res = dict(kv.split("=") for kv in out.split("result ", 1)[1].split("\n")[0].split()) if "result " in out else {}
check(int(res.get("pictures", 0)) > 100 and int(res.get("keyframes", 0)) >= 2, "pictures arrive (timed video)")
check(int(res.get("sounds", 0)) > 200, "sound frames arrive")
check(res.get("rumbles") == "1" and res.get("lights") == "1", "rumble and light reach the sinks")
check(r["bad_pads"] == 0 and len(r["pads"]) > 50, "pad frames parse as the engine reads them")
crosses = [x for x in r["pads"] if x["buttons"] == 0x4000]
check(len(crosses) > 0, "raw libScePad bits are sent to a 13.0.0 engine (cross 0x4000)")
check(r["leaves"] == 1, "leave is said")
check(r["pings"] >= 1 and any(s.get("decoder") == "native" for s in r["stats"]), "ping and stats (decoder native)")
check(r["keyframes"] >= 1, "keyframe asked before the first keyframe")
check(int(res.get("delivery_ms", -1)) >= 0, "engine time lines up (delivery_ms)")

# 2. An engine before 13.0.0: the apps' bits (cross = 1).
p, port, rep = engine("old", "--old", "--seconds", "4")
out = run("join", "127.0.0.1", str(port), "--seconds", "2")
r = finish(p, rep)
check(r["hellos"] and "code" not in r["hellos"][0], "a nearby join sends no code")
check(any(x["buttons"] == 1 for x in r["pads"]) and not any(x["buttons"] == 0x4000 for x in r["pads"]),
      "an old engine gets the apps' bits")

# 3. Refused.
p, port, rep = engine("refused", "--refuse", "denied")
out = run("join", "127.0.0.1", str(port), "ABCDEF", "--seconds", "3")
finish(p, rep)
check("phase refused denied" in out, "a refusal reaches the app")

# 4. The socket drops: the app comes back with its token and plays on.
p, port, rep = engine("resume", "--seconds", "8", "--drop-after", "1")
out = run("join", "127.0.0.1", str(port), "ABCDEF", "--seconds", "4")
r = finish(p, rep)
resumes = [x for x in r["hellos"] if x.get("resume") == "tok1"]
check("guest: phase 5" in out and len(resumes) == 1, "resume with the token after a drop")
check(out.count("joined as player 2") == 2, "joined again after the drop")

# 5. The host says bye.
p, port, rep = engine("bye", "--seconds", "1.5", "--bye", "kicked")
out = run("join", "127.0.0.1", str(port), "ABCDEF", "--seconds", "5")
finish(p, rep)
check("phase ended kicked" in out, "bye ends the session")

# 6. Nothing listening.
out = run("join", "127.0.0.1", "9", "ABCDEF", "--seconds", "3")
check("phase failed unreachable" in out, "an engine that is not there")

# 7. Companion: pair, then the status, an invite and an answer to an ask.
p, port, rep = engine("app", "--lifetime", "15")
env_file = os.path.join(work, "token.txt")
os.environ["PLAY_CLI_TOKEN_FILE"] = env_file
out = run("companion", "127.0.0.1", str(port), "--pair", "--seconds", "3", "--invite", "--allow-first")
r = finish(p, rep)
check("phase unpaired" in out and "pair_code PQRSTU" in out and "phase paired" in out, "pairing by code")
check(open(env_file).read() == "apptok", "the token is handed over to be kept")
check("invite=ABC-DEF" in out and "asks=1" in out and "rp=1" in out, "the status document is read")
kinds = [next(k for k in i if k != "req") for i in r["intents"]]
check("app" in kinds and "invite" in kinds and "decide" in kinds, "intents sent: app, invite, decide")
dec = [i for i in r["intents"] if "decide" in i]
check(dec and dec[0]["decide"] == {"ask": 7, "allow": True}, "allow answers the ask by id")
p, port, rep = engine("app2", "--lifetime", "10")
out = run("companion", "127.0.0.1", str(port), "apptok", "--seconds", "1.5")
r = finish(p, rep)
check(r["app_hellos"][0].get("token") == "apptok" and "phase paired" in out, "a kept token goes straight in")
p, port, rep = engine("app3", "--lifetime", "10")
out = run("companion", "127.0.0.1", str(port), "wrong", "--seconds", "1.5")
finish(p, rep)
check("phase unpaired  invalid" in out and "(cleared)" in out, "a token that stopped working is dropped")

# 8. The helper's app API on 127.0.0.1 (stand-in): engines, Remote Play, PIN, Tailscale forward.
p, port, rep = engine("helper", "--lifetime", "10")
out = run("helper", str(port))
r = finish(p, rep)
check("mesh 2" in out and "engine Laptop 100.101.102.103:0 tailnet=1 kind=desktop preferred=0" in out,
      "mesh: engines only, the console left out, the offered one once")
check(out.split("mesh 2\n", 1)[-1].startswith("engine Living room PC 192.168.1.20:19200 tailnet=0 kind=desktop preferred=1"),
      "mesh: the engine the helper offers comes first, on the port its hello gave")
check("rp 1 ready=0 service_on=0 needs_user=1" in out and "enable 1 ready=1" in out, "Remote Play readiness, turned on")
enable = [i["helper"] for i in r["intents"] if "helper" in i and i["helper"][1] == "/v1/rp/enable"]
check(enable and enable[0][2] == {"confirm": True}, "turning Remote Play on says confirm")
check("pin 1 waiting 12345678 300" in out and "pin_get 1 waiting" in out and "pin_cancel 1" in out, "Remote Play PIN")
check("forward 1 9182" in out and "forward_lan 0 not_tailnet_address" in out, "Tailscale forward and its refusal")
check("absent 0" in out, "no helper: calls fail quietly")
check("api 2" in out and "grants 1 Living room PC " + "e1" * 32 + " gggggggg" in out and "grants_again 0" in out,
      "app API 2: a grant is handed out once")
check("intent 1 join" in out and "intent_again 0" in out, "Minion's intent is taken once")
check("mesh_id " + "e1" * 32 in out, "mesh entries carry the engine id")

# 8b. The helper's grant pairs without a code; the hello names this app's id.
p, port, rep = engine("grant", "--lifetime", "10")
out = run("companion", "127.0.0.1", str(port), "--grant", "g" * 64, "--app-id", "ab" * 16, "--seconds", "2")
r = finish(p, rep)
h = r["app_hellos"][0] if r["app_hellos"] else {}
check(h.get("grant") == "g" * 64 and h.get("app_id") == "ab" * 16 and "token" not in h, "a grant in the hello, no token")
check("phase paired" in out and "token 127.0.0.1" in out, "paired by the grant: a token kept, no code shown")
check("pair_code" not in out, "no pairing code needed")

# 8c. Room controls from the TV (docs/ROOMS.md): each as an intent the engine takes.
p, port, rep = engine("room-host", "--lifetime", "10")
out = run("companion", "127.0.0.1", str(port), "apptok", "--room-intents", "--seconds", "2")
r = finish(p, rep)
it = [{k: v for k, v in i.items() if k != "req"} for i in r["intents"]]
check({"room": {"visibility": "public"}} in it and {"room": {"password": "hunter22"}} in it
      and {"room": {"chat": "quick"}} in it and {"room": {"voice": "ptt"}} in it, "room settings")
check({"mute": {"player": 2, "voice": True, "chat": False}} in it and {"kick": {"player": 2, "block": "room"}} in it
      and {"unblock": {"tag": "9C11"}} in it, "mute, remove + block, unblock")
check({"decide": {"ask": 7, "allow": "group"}} in it and {"chat": {"quick": 5, "notice": 1}} in it, "let a PS5's group in; a quick message")

# 8c2. Choose a user (13.1.11): picking on the TV is off, so a waiting player gets a PS5 user from
# My room. The users are read first, the list leaves the host's own out and starts on a free one.
p, port, rep = engine("assign", "--lifetime", "10", "--assign")
out = run("companion", "127.0.0.1", str(port), "apptok", "--assign-first", "--seconds", "3")
r = finish(p, rep)
it = [{k: v for k, v in i.items() if k != "req"} for i in r["intents"]]
check({"users": {}} in it, "the PS5's users are asked for")
check("assign_option Cy why=0 first" in out and "assign_option User2 why=1" in out
      and "assign_option Dee why=2" in out and "assign_option Me" not in out,
      "the list: Cy free first, User2 in use, Dee signed out, never the host's own")
assigns = [i["assign"] for i in it if "assign" in i]
check(assigns == [{"id": 3, "user": 4096}, {"id": 3, "user": 12288}], "assign names the player by id and the user")
check("intent_error host_user" in out, "the host's own user is refused")
check("assign_plays_as player=2 user=Cy" in out, "the status then says who plays as which")

# 8c3. Quick Play (13.1.12): players choose who they are on the PS5's own picker; the host takes a
# controller back, gives one back, a new turn, every controller back at once - each by the player's id.
p, port, rep = engine("quick-play", "--lifetime", "10", "--quick-play")
out = run("companion", "127.0.0.1", str(port), "apptok", "--quick-play", "--seconds", "3")
r = finish(p, rep)
it = [{k: v for k, v in i.items() if k != "req"} for i in r["intents"]]
check("pick player=2 id=3 pick=picking" in out and "pick player=3 id=4 pick=stopped queue=0 quick=0 user=- host_picks=3" in out
      and "pick player=4 id=5 pick=queued queue=1" in out, "each player's pick, place in line and host's-profile count")
check("host_fix user=play-cli" in out, "the host's own controller may need its user again")
qp = [i for i in it if set(i) & {"take_back", "give_back", "retry_pick", "take_back_all"}]
check(qp == [{"take_back": {"id": 3}}, {"give_back": {"id": 4}}, {"retry_pick": {"id": 4}}, {"take_back_all": {}}],
      "take back, give back, try again, take back all: by id, in order")
check("pick player=2 id=3 pick=taken_back" in out and "pick player=3 id=4 pick=playing queue=0 quick=1" in out,
      "the picks follow: taken back, then a Quick Play guest after a new turn")

# 8d. Host a room from the couch (13.0.10): the wizard's one intent starts Remote Play and opens the
# room; the user on the couch is not the one Remote Play signs in.
p, port, rep = engine("host-room", "--lifetime", "10", "--host")
out = run("companion", "127.0.0.1", str(port), "apptok", "--host-room", "--seconds", "3")
r = finish(p, rep)
it = [{k: v for k, v in i.items() if k != "req"} for i in r["intents"]]
hosts = [i["host"] for i in it if "host" in i]
check("host_users n=2 clash=1 other=Bea" in out, "the couch's user would be Remote Play's: another paired user offered")
check(hosts == [{"set": {"visibility": "private", "size": 3, "viewers": 1, "password": "hunter22"}, "user": "Bea",
                 "start_helper": True}],
      "one host intent: who can join, players, viewers, password, the other user, start the helper")
check("hosting starting -" in out and "hosting room -" in out and "hosting open -" in out,
      "the TV follows it: starting, opening the room, open")
check("together=1" in out, "the room is open after")

# 8d2. No helper on the PS5 (13.1.20, #1168): PS5Upload starts it first, then hosting goes on.
p, port, rep = engine("host-helper", "--lifetime", "10", "--host", "--host-helper", "ok")
out = run("companion", "127.0.0.1", str(port), "apptok", "--host-room", "--seconds", "3")
r = finish(p, rep)
check("hosting helper -" in out and "hosting starting -" in out and "hosting open -" in out
      and out.index("hosting helper -") < out.index("hosting starting -"),
      "the TV says the helper is starting, then Remote Play, then the room is open")
check(len([i for i in r["intents"] if "host" in i]) == 1, "one host intent for both")
p, port, rep = engine("host-helper-no", "--lifetime", "10", "--host", "--host-helper", "helper_refused")
out = run("companion", "127.0.0.1", str(port), "apptok", "--host-room", "--seconds", "2")
r = finish(p, rep)
check("hosting helper -" in out and "hosting failed helper_refused" in out and "intent_error" not in out,
      "a helper that could not be started is the wizard's to say")
check(len([i for i in r["intents"] if "host" in i]) == 1, "asked once, never again by itself")

# 8e. Refused (Remote Play not paired here): said once, nothing else sent.
p, port, rep = engine("host-refused", "--lifetime", "10", "--host", "--host-refuse", "no_credentials")
out = run("companion", "127.0.0.1", str(port), "apptok", "--host-room", "--seconds", "2")
r = finish(p, rep)
check("hosting failed no_credentials" in out and "intent_error" not in out,
      "a refusal is the wizard's to say, not the generic error line")
check(len([i for i in r["intents"] if "host" in i]) == 1, "asked once")

# 9. Easy join (docs/EASY_JOIN.md): a pass for Play again, and asking again with it.
p, port, rep = engine("friend", "--seconds", "3")
out = run("join", "127.0.0.1", str(port), "--remember", "--invite", "abcdefgh123", "--seconds", "2")
r = finish(p, rep)
h = r["hellos"][0] if r["hellos"] else {}
check(h.get("remember") is True and h.get("invite") == "abcdefgh123" and "code" not in h,
      "hello asks to be remembered, with the invite's key")
check("friend pass1" in out, "the pass in joined reaches the app")
p, port, rep = engine("again", "--seconds", "3")
out = run("join", "127.0.0.1", str(port), "--again", "pass1", "--seconds", "2")
r = finish(p, rep)
check(r["hellos"] and r["hellos"][0].get("again") == "pass1" and "phase joined" in out, "Play again asks with the pass")
p, port, rep = engine("again2", "--seconds", "3")
out = run("join", "127.0.0.1", str(port), "--again", "stale", "--seconds", "2")
finish(p, rep)
check("phase refused friend" in out, "a pass the engine forgot is refused")


# 10. The waiting room on a (stand-in) hub: a phone hands over an invite.
def ws_client(port, path):
    import base64 as b64
    import socket as s
    import struct
    c = s.create_connection(("127.0.0.1", port), timeout=5)
    key = b64.b64encode(os.urandom(16)).decode()
    c.sendall((f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
               f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        buf += c.recv(4096)
    rest = buf.split(b"\r\n\r\n", 1)[1]

    class C:
        def __init__(self):
            self.buf = rest

        def send(self, obj):
            d = json.dumps(obj).encode()
            m = os.urandom(4)
            h = struct.pack("BB", 0x81, 0x80 | len(d)) if len(d) < 126 else struct.pack(">BBH", 0x81, 0xFE, len(d))
            c.sendall(h + m + bytes(x ^ m[i % 4] for i, x in enumerate(d)))

        def recv(self):
            while True:
                while len(self.buf) < 2:
                    self.buf += c.recv(4096)
                ln = self.buf[1] & 0x7F
                hl = 2
                if ln == 126:
                    while len(self.buf) < 4:
                        self.buf += c.recv(4096)
                    ln = struct.unpack(">H", self.buf[2:4])[0]
                    hl = 4
                while len(self.buf) < hl + ln:
                    self.buf += c.recv(4096)
                d, self.buf = self.buf[hl:hl + ln], self.buf[hl + ln:]
                return json.loads(d)

        def close(self):
            c.close()
    return C()


def phone(port, room, data):
    # A stand-in that does not answer is a failed check below, not the end of the whole run.
    try:
        g = ws_client(port, "/ws")
        g.send({"v": 1, "t": "join", "room": room})
        first = g.recv()
        if first.get("t") != "joined":
            g.close()
            return first
        g.send({"v": 1, "t": "signal", "to": "host", "data": data})
        ans = g.recv()
        g.send({"t": "leave"})
        g.close()
        return ans
    except (OSError, ValueError) as e:
        return {"t": "phone_failed", "why": repr(e)}


# The app is done once the two invites it takes are in (a1 and a3; a2's link isn't one, a4's room
# isn't open), not after a fixed time: on a busy computer one slow answer from the stand-in used
# the 8 s it had (the hub's 6 s connect timeout and 2 s before trying again), and the room never
# opened. --seconds is only the limit now.
p, port, rep = engine("room", "--lifetime", "60")
secret = os.path.join(work, "room.txt")
if os.path.exists(secret):
    os.remove(secret)
room_cli = subprocess.Popen([cli, "room", f"ws://127.0.0.1:{port}/ws", secret, "--seconds", "40", "--invites", "4"],
                            stdout=subprocess.PIPE, text=True)
qr = None
for line in room_cli.stdout:
    if line.startswith("state ready"):
        qr = line.split("qr=", 1)[1].strip()
        break
check(qr is not None and qr.startswith("https://ps5upload.phantomptr.com/join/#ps5="), "the room opens and has a QR link")
frag = dict(kv.split("=", 1) for kv in qr.split("#", 1)[1].split("&")) if qr else {}
check(len(frag.get("ps5", "")) == 22 and frag.get("ps5", "").endswith("h") and frag.get("hub") == f"127.0.0.1:{port}",
      "QR: a bound room, its hub")
check(os.path.exists(secret) and len(open(secret).read().strip()) == 43 and (os.stat(secret).st_mode & 0o777) == 0o600,
      "the room's secret is kept, private")
link = f"http://127.0.0.1:{port}/join#i=abcdefgh123&n=Desk"
a1 = phone(port, frag.get("ps5"), {"invite": {"link": link, "t": frag.get("t")}})
a2 = phone(port, frag.get("ps5"), {"invite": {"link": "http://127.0.0.1:1/nope", "t": frag.get("t")}})
a3 = phone(port, frag.get("ps5"), {"invite": {"link": link, "name": "Host PC"}})
a4 = phone(port, "A" * 21 + "h", {"invite": {"link": link}})
# 13.1.13: a room code typed on the phone page (with a password, and one with none from elsewhere);
# a code that isn't one is refused as a link that isn't one is. The room keeps 2 hand-offs at a
# time (the newest), so the first two are taken before these come.
time.sleep(1)
a5 = phone(port, frag.get("ps5"), {"code": {"code": "k7m-2qx", "password": "sesame", "t": frag.get("t")}})
a6 = phone(port, frag.get("ps5"), {"code": {"code": "K7M2QX"}})
a7 = phone(port, frag.get("ps5"), {"code": {"code": "K7M2Q0", "t": frag.get("t")}})
rest = room_cli.communicate(timeout=60)[0]
r = finish(p, rep)
check(a1.get("data") == {"invite_ok": True}, "the app takes a phone's invite")
check(a2.get("data") == {"invite_ok": False, "why": "link"}, "a link that isn't one is refused")
check(a4.get("why") == "no_room", "a room that isn't open")
check(f"invite key=abcdefgh123 name=Desk routes=1 route=127.0.0.1:{port} path=/api/join/ws from_tv=1" in rest,
      "the invite, its route probed, from the TV's phone")
check("name=Host PC" in rest and "from_tv=0" in rest and a3.get("data") == {"invite_ok": True},
      "a host's push (no nonce) is marked to ask first")
check(a5.get("data") == {"invite_ok": True} and "from_tv=1 internet=0 viewer=0 watch_ok=0 code=K7M2QX pw=1" in rest,
      "a room code from the phone in front of this TV is taken, with its password")
check(a6.get("data") == {"invite_ok": True} and "from_tv=0 internet=0 viewer=0 watch_ok=0 code=K7M2QX pw=0" in rest,
      "a room code from elsewhere is marked to ask first")
check(a7.get("data") == {"invite_ok": False, "why": "link"}, "a code that isn't one is refused")
check(r["hub_hosts"] and r["hub_hosts"][0]["secret_len"] == 43, "hosted with a 43-character secret")
check(any(m.get("t") == "leave" for m in r["hub_host_msgs"]), "the room is left when the app is done with it")
sent = [m for m in r["hub_host_msgs"] if m.get("t") == "signal"]
check(len(sent) == 7 - 1 and all(set(m["data"]) <= {"invite_ok", "why"} for m in sent),
      "the app only ever answers (small messages)")
check(not any(m.get("t") == "ccode" for m in r["hub_host_msgs"]), "no console code to a hub that doesn't offer it")
check(len(frag.get("k", "")) == 87, "the QR carries the console key")


# 10b. The console code and the sealed hand-off (13.1.13): a hub that offers console codes gets one
# (its fingerprint and the console key); the phone that typed it seals the hand-off to the key with
# the code inside. Taken as the phone in front of this TV, then the code is new at once; the old
# one, a blob that doesn't open, are refused. A Play Room link with its password rides sealed too.
def seal_handoff(pk, room, plain):
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF
    import base64 as b64
    pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), b64.urlsafe_b64decode(pk + "=" * (-len(pk) % 4)))
    eph = ec.generate_private_key(ec.SECP256R1())
    key = HKDF(algorithm=hashes.SHA256(), length=16, salt=room.encode(), info=b"ps5upload play handoff v1"
               ).derive(eph.exchange(ec.ECDH(), pub))
    nonce = os.urandom(12)
    box = (b"\x01" + eph.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
           + nonce + AESGCM(key).encrypt(nonce, json.dumps(plain).encode(), None))
    return b64.urlsafe_b64encode(box).decode().rstrip("=")


def console_cc(code):
    import base64 as b64
    import hashlib
    return b64.urlsafe_b64encode(hashlib.sha256(b"ps5upload-console-code/1:" + code.encode()).digest()[:16]).decode().rstrip("=")


try:
    import cryptography  # noqa: F401
    have_crypto = True
except ImportError:
    have_crypto = False
if not have_crypto:
    print("skip 10b: no python cryptography here")
else:
    p, port, rep = engine("room-cc", "--hub-caps", "--lifetime", "60")
    secret = os.path.join(work, "room-cc.txt")
    if os.path.exists(secret):
        os.remove(secret)
    room_cli = subprocess.Popen([cli, "room", f"ws://127.0.0.1:{port}/ws", secret, "--seconds", "40", "--invites", "2"],
                                stdout=subprocess.PIPE, text=True)

    seen = []  # what play-cli said while the code was looked for (its invite lines too)

    def next_code(not_this=None):
        global qr
        for line in room_cli.stdout:
            seen.append(line)
            if line.startswith("state ready"):
                qr = line.split("qr=", 1)[1].strip()
            if line.startswith("code ") and not line.startswith("code -"):
                c = line.split()[1]
                if c != not_this:
                    return c, line.split("show=", 1)[1].strip()
        return None, None
    qr = None
    code1, shown1 = next_code()
    frag = dict(kv.split("=", 1) for kv in qr.split("#", 1)[1].split("&")) if qr else {}
    pk, room = frag.get("k", ""), frag.get("ps5", "")
    check(len(pk) == 87 and len(room) == 22, "QR: the console key beside the room")
    check(code1 is not None and len(code1) == 6 and shown1 == code1[:3] + "-" + code1[3:],
          "the console code shows once the hub took it (XXX-XXX)")
    link = f"http://127.0.0.1:{port}/join#i=abcdefgh123&n=Desk"
    b1 = phone(port, room, {"sealed": seal_handoff(pk, room, {"invite": {"link": link}, "cc": code1.lower()})})
    code2, _ = next_code(code1)
    b2 = phone(port, room, {"sealed": seal_handoff(pk, room, {"invite": {"link": link}, "cc": code1})})
    b3 = phone(port, room, {"sealed": seal_handoff(pk, "B" * 21 + "h", {"invite": {"link": link}, "cc": code2})})
    lobby = "C" * 22
    b4 = phone(port, room, {"sealed": seal_handoff(pk, room, {"invite": {
        "link": f"https://ps5upload.phantomptr.com/join/#lobby={lobby}&pw=1&n=Sam", "password": "sesame"}, "cc": code2})})
    # read on through the same text stream (communicate() with a timeout reads the pipe itself and
    # would miss the lines this stream already buffered)
    seen.extend(room_cli.stdout)
    room_cli.wait(timeout=60)
    rest = "".join(seen)
    r = finish(p, rep)
    cc_msgs = [m for m in r["hub_host_msgs"] if m.get("t") == "ccode"]
    check(len(cc_msgs) >= 3 and cc_msgs[0] == {"v": 1, "t": "ccode", "cc": console_cc(code1), "pk": pk},
          "the hub gets the code's fingerprint and the console key, never the code")
    check(not any(code1 in json.dumps(m) or (code2 and code2 in json.dumps(m)) for m in r["hub_host_msgs"]),
          "no console code in anything sent to the hub")
    check(b1.get("data") == {"invite_ok": True} and "invite key=abcdefgh123 name=Desk routes=1" in rest
          and "from_tv=1" in rest, "a sealed hand-off with the code is taken as the phone in front of this TV")
    check(code2 is not None and code2 != code1 and cc_msgs[1].get("cc") == console_cc(code2),
          "the code is new right after a hand-off it let through")
    check(b2.get("data") == {"invite_ok": False, "why": "code"}, "the old code is refused")
    check(b3.get("data") == {"invite_ok": False, "why": "sealed"}, "a blob that doesn't open is refused")
    check(b4.get("data") == {"invite_ok": True} and f"pw=1 lobby={lobby}" in rest,
          "a Play Room with its password, sealed with the code")
# 11. Ways (docs/ROUTES.md). The stand-in's other ways in (--proxy) add a round trip, or stop
# passing anything (a black hole) from some second on.
def ways(name, *extra):
    p, port, rep = engine(name, *extra)
    return p, port, rep, open(os.path.join(work, name + ".port.ways")).read().split()


def route_line(out):
    line = out.split("route way=", 1)[1].split("\n")[0] if "route way=" in out else ""
    return dict(kv.split("=") for kv in ("way=" + line).split()) if line else {}


# 11a. At connect the better tier wins over the shorter kind: the home network at 150 ms is Poor,
# Tailscale at ~0 ms Excellent. The other way stays a backup, checked gently, no bursts in play.
p, port, rep, (slow,) = ways("ways_pick", "--seconds", "12", "--lifetime", "14", "--proxy", "150")
out = run("join", "127.0.0.1", str(port), "ABCDEF", "--seconds", "8", "--way", f"lan:{slow}",
          "--way", f"tailscale:{port}")
r = finish(p, rep)
rl = route_line(out)
check("picked tailscale" in out and rl.get("way") == "tailscale", "the better tier wins at connect")
st = [s for s in r["stats"] if "route" in s]
check(st and st[-1]["route"] == "tailscale" and st[-1]["tier"] == "excellent"
      and st[-1].get("backups") == 1 and st[-1].get("backup_tier") == "poor", "the host hears the way, tier, backup")
check(len(r["probe_checks"]) <= 10 + 8 // 2 + 2, f"backups checked gently ({len(r['probe_checks'])} checks)")
check(all(b < 2 for b in r["bursts"]) and len(r["bursts"]) <= 2, "bursts only at connect")

# 11b. The way in use goes dark mid-game: the guest joins again on the backup with its token
# beside the old socket, the stand-in hands it the seat, and pictures go on.
p, port, rep, (dark,) = ways("ways_lost", "--seconds", "14", "--lifetime", "16", "--proxy", "0:4")
out = run("join", "127.0.0.1", str(port), "ABCDEF", "--seconds", "10", "--way", f"lan:{dark}",
          "--way", f"tailscale:{port}")
r = finish(p, rep)
rl = route_line(out)
check("picked lan" in out, "both Excellent: the home network first")
check(rl.get("way") == "tailscale" and rl.get("switches") == "1" and rl.get("why") == "lost",
      "a dark way is left for the backup")
check(r["replaced"] == 1 and [("resume" in h) for h in r["hellos"]] == [False, True], "resumed beside the old socket")
check(out.count("joined as player 2") == 2 and "phase reconnecting" not in out, "no reconnect screen on a change of way")
res = dict(kv.split("=") for kv in out.split("result ", 1)[1].split("\n")[0].split()) if "result " in out else {}
# The stand-in sends a picture every 16 ms at most: before the way goes dark (4 s after its start,
# the join takes ~0.5 s) at most ~225 can arrive, so more than 250 means pictures came after the
# change. (A fixed 300 was at the edge: 278-315 measured on a Mac, either side of the line.)
check(int(res.get("pictures", 0)) > 250, "pictures go on after the change")
check(any(s.get("route") == "tailscale" and s.get("route_switches") == 1 for s in r["stats"]), "the host hears the change")

# 11b2. A change of way that fails after the engine moved the seat (13.0.0 audit): the new way's
# socket takes the seat (the old one hears "replaced") and never says joined. The game must not
# end with "replaced": the session comes back with its token, and the failed change is not tried
# again at once.
p, port, rep, (dark,) = ways("ways_switch_fail", "--seconds", "16", "--lifetime", "18", "--proxy", "0:4:7.5",
                             "--resume-mute", "1")
out = run("join", "127.0.0.1", str(port), "ABCDEF", "--seconds", "14", "--way", f"lan:{dark}",
          "--way", f"tailscale:{port}")
r = finish(p, rep)
check(r["muted_resumes"] == 1, "the change of way took the seat and went quiet")
check("phase ended replaced" not in out and "phase ended lost" not in out, "a failed change never ends the game")
check("failed; the way in use stays" in out and "next change in 5 s" in out, "a failed change waits before the next")
resumes = [h for h in r["hellos"] if "resume" in h]
check(len(resumes) == 2, f"one change, then one come-back with the token ({len(resumes)} resumes)")
res = dict(kv.split("=") for kv in out.split("result ", 1)[1].split("\n")[0].split()) if "result " in out else {}
check(int(res.get("pictures", 0)) > 300, f"pictures go on after the come-back ({res.get('pictures')})")

# 11c. Nothing direct answers: through this home's PS5Upload (the bridge) with the invite's room
# and certificate; a bridge that fails says why.
room, fp = "AAAAAAAAAAAAAAAAAAAAAh", "AB:CD:EF"
p, port, rep, (dark,) = ways("ways_bridge", "--seconds", "6", "--lifetime", "9", "--proxy", "0:0.001")
out = run("join", "127.0.0.1", str(port), "ABCDEF", "--seconds", "3", "--way", f"lan:{dark}",
          "--bridge", f"{port}:{room}:{fp}")
r = finish(p, rep)
check(route_line(out).get("way") == "internet" and "phase joined" in out, "the bridge when nothing direct answers")
check(r["bridges"] == [{"v": 1, "room": room, "fp": fp}], "the bridge is asked for the invite's room and certificate")
p, port, rep, (dark,) = ways("ways_bridge_fail", "--lifetime", "8", "--proxy", "0:0.001", "--bridge-fail", "no_direct")
out = run("join", "127.0.0.1", str(port), "ABCDEF", "--seconds", "3", "--way", f"lan:{dark}",
          "--bridge", f"{port}:{room}:{fp}")
finish(p, rep)
check("failed (no_direct)" in out and "phase failed" in out, "a failed bridge ends the try with its reason")

# 11d. An engine without the checks socket: timed by its answer, joined all the same.
p, port, rep = engine("ways_old", "--seconds", "4", "--no-probe")
out = run("join", "127.0.0.1", str(port), "ABCDEF", "--seconds", "2", "--way", f"lan:{port}")
r = finish(p, rep)
check(route_line(out).get("way") == "lan" and "phase joined" in out and r["probe_sockets"] == 0,
      "an engine without the checks socket still joins")

# 12. Easy join's internet invites through the bridge (docs/ROUTES.md §6): what the app does with
# an invite nothing direct reaches, played through this home's PS5Upload (the stand-in is the
# hub, this home's PS5Upload with its bridge, and the host's engine behind it).
room12, fp12, key12 = "B" * 21 + "h", "AB:CD:EF:01", "internetkey12"


def handoff(name, own):
    p, port, rep = engine(name, "--lifetime", "25", "--seconds", "6")
    secret = os.path.join(work, name + ".room.txt")
    if os.path.exists(secret):
        os.remove(secret)
    cmd = [cli, "handoff", f"ws://127.0.0.1:{port}/ws", secret, "--seconds", "3"] + (["--own", str(port)] if own else [])
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    head = ""
    for line in proc.stdout:
        head += line
        if line.startswith("state ready"):
            break
    frag = dict(kv.split("=", 1) for kv in line.strip().split("qr=", 1)[1].split("#", 1)[1].split("&")) \
        if "qr=" in line else {}
    # The one link for everywhere, its home-network page one this PS5 can't reach (port 1).
    link = (f"https://ps5upload.phantomptr.com/join/#room={room12}&k={key12}&fp={fp12}&hub=127.0.0.1:{port}"
            f"&lan=http%3A%2F%2F127.0.0.1%3A1%2Fjoin&n=Alex")
    ans = phone(port, frag.get("ps5"), {"invite": {"link": link, "t": frag.get("t")}}) if frag else {}
    out = head + proc.communicate(timeout=40)[0]
    return ans, out, finish(p, rep)


# 12a. The phone hands over an internet invite: the app says yes, tries its own way across the
# internet first (here it has no hub to signal through, so that way fails at once: "hub"), then
# joins through this home's PS5Upload with the invite's room and certificate, asking with its key.
ans, out, r = handoff("handoff_bridge", True)
check(ans.get("data") == {"invite_ok": True}, "an internet-only invite is taken")
check("way internet :0 rtc" in out and out.index(" rtc") < out.index(" bridge"),
      "the app's own way first, the bridge after it")
check(f"invite key={key12} routes=0 internet=1 room={room12} fp={fp12} home=127.0.0.1:1" in out,
      "the hand-off keeps the room, the certificate and the host's page")
check("way internet" in out and " bridge" in out and route_line(out).get("way") == "internet" and "phase joined" in out,
      "phone hand-off -> bridge -> joined")
check(r["bridges"] == [{"v": 1, "room": room12, "fp": fp12}], "the bridge gets the invite's room and certificate")
bh = [h for h in r["hellos"] if h.get("_via") == "bridge"]
check(bh and bh[0].get("invite") == key12 and "friend " not in out, "the hello asks with the key; no pass over the internet")

# 12b. No PS5Upload on this network: the phone still hears yes (the app plays it over the
# internet itself); when its own way can't get through, the join fails with that way's reason.
ans, out, r = handoff("handoff_none", False)
check(ans.get("data") == {"invite_ok": True} and "phase failed rtc_hub" in out and r["bridges"] == [],
      "no PS5Upload here: taken, tried from this PS5, and its own reason when that fails")

# 12c. Play again over the bridge: the remembered host's address doesn't answer, so its last
# internet invite goes through this home's PS5Upload; there the key asks (no pass from an internet room).
p, port, rep, (dark,) = ways("again_bridge", "--seconds", "5", "--lifetime", "9", "--proxy", "0:0.001",
                             "--key", key12)
out = run("again", "127.0.0.1", str(dark), "pass1", "--link", f"{room12},{fp12},{key12}", "--own", str(port),
          "--seconds", "3")
r = finish(p, rep)
check(route_line(out).get("way") == "internet" and "phase joined" in out, "play again over the bridge")
bh = [h for h in r["hellos"] if h.get("_via") == "bridge"]
check(r["bridges"] == [{"v": 1, "room": room12, "fp": fp12}] and bh and bh[0].get("invite") == key12
      and bh[0].get("again") == "pass1", "play again: the bridge with the kept room, the key and the pass")

# 12d. Play again whose host answers: the home network, the pass alone (the key stays off it).
p, port, rep = engine("again_direct", "--seconds", "4", "--lifetime", "8")
out = run("again", "127.0.0.1", str(port), "pass1", "--link", f"{room12},{fp12},{key12}", "--own", str(port),
          "--seconds", "2")
r = finish(p, rep)
check(route_line(out).get("way") == "lan" and r["bridges"] == [] and r["hellos"]
      and r["hellos"][0].get("again") == "pass1" and "invite" not in r["hellos"][0],
      "play again directly: the pass, no key, no bridge")

# 12e. A kept invite that ended: the bridge says so, or the host's engine no longer takes its key.
p, port, rep, (dark,) = ways("again_gone", "--lifetime", "8", "--proxy", "0:0.001", "--bridge-fail", "no_room")
out = run("again", "127.0.0.1", str(dark), "pass1", "--link", f"{room12},{fp12},{key12}", "--own", str(port),
          "--seconds", "3")
finish(p, rep)
check("phase failed bridge_no_room" in out, "an ended internet invite: failed with the bridge's reason")
p, port, rep, (dark,) = ways("again_stale", "--lifetime", "8", "--proxy", "0:0.001", "--key", "anotherkey12")
out = run("again", "127.0.0.1", str(dark), "pass1", "--link", f"{room12},{fp12},{key12}", "--own", str(port),
          "--seconds", "3")
finish(p, rep)
check("phase refused key" in out, "a key the host's engine no longer takes is refused")

# 12f. The way changes mid-game in a join with a friend pass: the seat is resumed beside the old
# socket with the token (the pass goes only on a new ask: proto::hello_ex), no reconnect screen,
# no new pass, nothing refused.
p, port, rep, (dark,) = ways("again_switch", "--seconds", "14", "--lifetime", "16", "--proxy", "0:4")
out = run("join", "127.0.0.1", str(port), "--again", "pass1", "--remember", "--seconds", "10",
          "--way", f"lan:{dark}", "--way", f"tailscale:{port}")
r = finish(p, rep)
rl = route_line(out)
check(rl.get("way") == "tailscale" and rl.get("switches") == "1" and rl.get("why") == "lost", "a friend-pass join changes way")
hs = r["hellos"]
check(len(hs) == 2 and hs[0].get("again") == "pass1" and "resume" not in hs[0] and hs[1].get("resume") == "tok1"
      and "again" not in hs[1] and r["replaced"] == 1, "the change of way resumes with the token, not a new ask")
check(out.count("joined as player 2") == 2 and "phase reconnecting" not in out and "phase refused" not in out
      and "friend " not in out, "no reconnect screen, no refusal, no second pass")

# ---- Play Rooms (docs/ROOMS.md) ----------------------------------------------------------------
def chat_line(out):
    for line in out.splitlines():
        if line.startswith("chat lines="):
            return dict(kv.split("=", 1) for kv in line.split() if "=" in kv)
    return {}


# R1. A room's knock with a password (sealed to the room key), then chat, voice and the room push.
p, port, rep = engine("room", "--room-pw", "hunter22", "--seconds", "5", "--lifetime", "15")
out = run("join", "127.0.0.1", str(port), "--via", "rooms", "--password", "hunter22", "--quick", "3",
          "--text", "hello https://x.io there", "--talk", "12", "--notice", "--seconds", "4")
r = finish(p, rep)
h = r["hellos"][0] if r["hellos"] else {}
check(h.get("knock") == {"via": "rooms"} and h.get("device") == "AAECAwQFBgcICQoLDA0ODw" and h.get("proto") == 2
      and "voice" in h.get("caps", []), "a rooms hello: knock, device tag, protocol 2 and features")
check(r["knocks"] == [{"sealed": True, "ok": True, "gid": ""}], "the password goes sealed and opens on the host")
check("phase joined" in out and "room name=Couch chaos players=3" in out, "the room push is read")
check(r["notices"] == [1], "the accepted notice reaches the engine once")
check(r["chats"] == [{"quick": 3}, {"text": "hello https://x.io there"}], "a quick message by id and a typed line")
check("text now 0" in out and "note=slow" in out, "a second line within 2 s: Slow down, nothing sent")
check(r["mics"][:2] == ["on", "ptt_down"] and r["mics"][-1:] == ["ptt_up"], "the mic on, then push-to-talk edges")
check(len(r["voice_up"]) == 12 and all(v["len"] == 40 and v["level"] == 180 for v in r["voice_up"])
      and [v["seq"] for v in r["voice_up"]] == list(range(12)), "voice frames up: [6][seq][level][Opus]")
cl = chat_line(out)
check(cl.get("lines") == "4" and cl.get("unread") == "1", "chat: history, Mia's line, ours (echoed, not twice)")
check("chat Fake host q=1 t= mine=0 id=1" in out and "chat Mia q=3 t= mine=0 id=2" in out
      and "chat play-cli q=3 t= mine=1 id=11" in out, "lines keep the engine's ids")
check(cl.get("people") == "3" and cl.get("you") == "2" and cl.get("kbps") == "24", "the voice state: people, you, the pace")
check(int(cl.get("voice_in", 0)) >= 10 and cl.get("speakers") == "9", "voice bundles from two speakers (host 0 and 3)")
check(cl.get("lobby") == "lobbyF", "joined names the host's lobby (Your friends' rooms)")

# R1b. Chat before the notice is accepted: the engine refuses with "notice" (the app shows it).
p, port, rep = engine("room-notice", "--seconds", "4", "--lifetime", "12")
out = run("join", "127.0.0.1", str(port), "--via", "rooms", "--quick", "2", "--seconds", "3")
r = finish(p, rep)
check("refused chat notice" in out and r["notices"] == [], "no notice yet: chat refused, the notice asked for")

# R2. A wrong password: refused with the tries left; no password at all: the app asks for it.
p, port, rep = engine("room-bad", "--room-pw", "hunter22", "--lifetime", "10")
out = run("join", "127.0.0.1", str(port), "--via", "rooms", "--password", "wrong", "--seconds", "3")
r = finish(p, rep)
check("phase refused password" in out and chat_line(out).get("tries_left") == "4", "wrong password: refused, 4 tries left")
p, port, rep = engine("room-none", "--room-pw", "hunter22", "--lifetime", "10")
out = run("join", "127.0.0.1", str(port), "--via", "rooms", "--seconds", "2")
finish(p, rep)
check("phase password" in out, "no password given: the app asks for it")

# R3. A name already in the room: the host's suggestion.
p, port, rep = engine("room-name", "--name-taken", "Sam", "--lifetime", "10")
out = run("join", "127.0.0.1", str(port), "--via", "rooms", "--name", "Sam", "--seconds", "2")
finish(p, rep)
check("phase name_taken" in out and "suggest Sam (2)" in out, "name taken: Join as Sam (2)")

# R4. A public room through this home's PS5Upload: the bridge knocks on the lobby, the app seals.
p, port, rep = engine("room-lobby", "--room-pw", "pw4lobby", "--seconds", "3", "--lifetime", "15")
out = run("join", "127.0.0.1", "9", "--via", "rooms", "--password", "pw4lobby", "--lobby", f"{port}:lobbyA",
          "--seconds", "3")
r = finish(p, rep)
b = r["bridges"][0] if r["bridges"] else {}
check(b.get("v") == 2 and b.get("lobby") == "lobbyA" and b.get("knock", {}).get("via") == "rooms"
      and "password" not in json.dumps(b), "bridge v2: the lobby and the knock, never the password")
check({"sealed": True, "ok": True, "gid": "g1"} in r["knocks"] and "phase joined" in out,
      "the lobby's challenge is sealed with the hub's gid, then joined")
p, port, rep = engine("room-lobby-bad", "--room-pw", "pw4lobby", "--lifetime", "10")
out = run("join", "127.0.0.1", "9", "--via", "rooms", "--password", "nope", "--lobby", f"{port}:lobbyA", "--seconds", "3")
finish(p, rep)
check("phase refused password" in out, "a wrong password through the bridge: refused")

# R5. Many controllers: a seat without picture or sound, in the first player's group.
p, port, rep = engine("group", "--seconds", "3", "--lifetime", "10")
out = run("join", "127.0.0.1", str(port), "--group", "tok1", "--no-media", "--seconds", "2")
r = finish(p, rep)
h = r["hellos"][0] if r["hellos"] else {}
check(h.get("media") is False and h.get("group") == "tok1" and "remember" not in h and "inbox" not in h,
      "a grouped seat: media false, the group token, no pass, no inbox")

# R6. The Join list: the hub's list (a 429 waited out silently), more pages, friends, Details.
p, port, rep = engine("hub-rooms", "--rooms-429", "1", "--lifetime", "15")
out = run("rooms", f"ws://127.0.0.1:{port}/ws", "--friends", "lobbyF,lobbyGone", "--details", "lobbyA",
          "--seconds", "5")
r = finish(p, rep)
check("rooms state=ok n=2" in out and "card lobbyA Couch chaos in=1 max=4 pw=1 est=30" in out,
      "the list, page by page")
lists = [x for x in r["http"] if x.startswith("/rooms?")]
check(len(lists) >= 3 and "page=1" in lists[-1] and "sort=best" in lists[0], "a 429 is tried again, then the next page")
check("friends=1" in out and "friend lobbyF in=2 game=ASTRO BOT" in out, "Your friends' rooms: only the open one")
check(all("locked" not in x for x in lists) and "\nlocked " not in out,
      "the Public tab never asks for locked cards")
check("details ok host=Sam players=2 measured=-1" in out, "Details from the hub: the preview, an estimate only")
# R6b. The Private tab: only the locked cards (only=locked) and the hub's totals.
p, port, rep = engine("hub-rooms-private", "--lifetime", "10")
out = run("rooms", f"ws://127.0.0.1:{port}/ws", "--friends", "lobbyF", "--private", "--seconds", "3")
r = finish(p, rep)
lists = [x for x in r["http"] if x.startswith("/rooms?")]
check(lists and lists[0].startswith("/rooms?locked=1&only=locked") and "free=" not in lists[0],
      "the Private tab asks for the locked cards only, with no filter")
check("rooms state=ok n=0" in out and "private tab=1 rooms=12 players=31" in out
      and "locked AbCdEfGh12345678 in=3 max=4 age=1500 game=ASTRO BOT friend=0" in out
      and "lobbyX" not in out and "Sneaky" not in out,
      "private rooms: locked cards only (a stray room id is never a card), the hub's totals")
check("locked FriendLid0000000 in=2 max=4 age=60 game= friend=1" in out,
      "a friend's room the list shows locked is known as theirs (hidden there)")
# ... from a hub before the tabs: public rooms come too (not shown there), the line counts the cards
p, port, rep = engine("hub-rooms-private-old", "--old-hub", "--lifetime", "10")
out = run("rooms", f"ws://127.0.0.1:{port}/ws", "--private", "--seconds", "3")
finish(p, rep)
check("private tab=1 rooms=2 players=5" in out and "locked AbCdEfGh12345678" in out,
      "an old hub: the Private tab counts the locked cards it got")
p, port, rep = engine("near-preview", "--lifetime", "10")
out = run("rooms", f"ws://127.0.0.1:{port}/ws", "--details", f"127.0.0.1:{port}", "--seconds", "4")
finish(p, rep)
m = [l for l in out.splitlines() if l.startswith("details ")]
check(m and m[0].startswith("details ok host=Sam players=2 measured=") and not m[0].endswith("measured=-1"),
      "Details of a nearby game: the engine's preview and a measured round trip")

# V1. Watch with a code (13.0.10): the hello asks to watch, the engine says viewer, no pad goes;
# the viewer asks for a seat, the host sees it, and a second ask is told to wait.
p, port, rep = engine("watch-code", "--seconds", "5")
out = run("join", "127.0.0.1", str(port), "abc-def", "--watch", "--ask-seat", "2", "--seconds", "3")
r = finish(p, rep)
h = r["hellos"][0] if r["hellos"] else {}
check(h.get("code") == "abc-def" and h.get("role") == "viewer", "a code join with Watch only asks to watch")
check("role viewer engine_viewers=1" in out and r["pads"] == [] and r["keyframes"] == 0,
      "joined as a viewer: no pad frame, no keyframe ask")
check(r["seat_asks"] == 2 and "seat_ask said=1 why=- shown=120" in out, "Ask for a seat: the host sees it")
check("seat_ask said=3 why=slow_down shown=0 retry=29" in out, "asked again too soon: Ask again in N s")

# V2. The host says not now.
p, port, rep = engine("watch-not-now", "--seconds", "5", "--seat-ask", "not_now")
out = run("join", "127.0.0.1", str(port), "abc-def", "--watch", "--ask-seat", "1", "--seconds", "3")
r = finish(p, rep)
check(r["seat_asks"] == 1 and "seat_ask said=3 why=not_now shown=0 retry=27" in out,
      "the host's not now: Ask again in N s")

# V3. No seat free.
p, port, rep = engine("watch-full", "--seconds", "5", "--seat-ask", "full")
out = run("join", "127.0.0.1", str(port), "abc-def", "--watch", "--ask-seat", "1", "--seconds", "3")
finish(p, rep)
check("seat_ask said=2 why=full" in out, "No seat free")

# V4. An engine from before viewers seats a player: the guest leaves at once and says why.
p, port, rep = engine("watch-old", "--old", "--seconds", "5")
out = run("join", "127.0.0.1", str(port), "abc-def", "--watch", "--seconds", "3")
r = finish(p, rep)
check("phase refused watch_old" in out and r["pads"] == [] and r["leaves"] == 1,
      "watching an engine from before viewers: refused with words, the controller never sent")

# V5. The phone's hand-off of a Play Room with a role: "Watch on my PS5" says viewer; without a
# role, a player. A room is played over the internet by the app itself: the phone hears yes with
# or without a PS5Upload here.
def room_handoffs(name, bridge, datas):
    p, port, rep = engine(name, "--lifetime", "40")
    secret = os.path.join(work, name + ".txt")
    if os.path.exists(secret):
        os.remove(secret)
    cmd = [cli, "room", f"ws://127.0.0.1:{port}/ws", secret, "--seconds", "30", "--invites", str(len(datas))]
    room_cli = subprocess.Popen(cmd + (["--bridge-here"] if bridge else []), stdout=subprocess.PIPE, text=True)
    qr = None
    for line in room_cli.stdout:
        if line.startswith("state ready"):
            qr = line.split("qr=", 1)[1].strip()
            break
    frag = dict(kv.split("=", 1) for kv in qr.split("#", 1)[1].split("&")) if qr else {}
    answers = []
    for d in datas:
        link = d["link"].replace("HUB", f"127.0.0.1:{port}")
        answers.append(phone(port, frag.get("ps5"), {"invite": dict(d, link=link, t=frag.get("t"))}))
    rest = room_cli.communicate(timeout=60)[0]
    finish(p, rep)
    return answers, [l for l in rest.splitlines() if l.startswith("invite ")]


lobby5 = f"https://ps5upload.phantomptr.com/join/#lobby={'C' * 21}h&hub=HUB&n=Sam&watch=1"
ans, lines = room_handoffs("room-role", True, [{"link": lobby5, "role": "viewer"}, {"link": lobby5}])
check(all(a.get("data") == {"invite_ok": True} for a in ans) and len(ans) == 2,
      "a room handed over is taken when this home has a PS5Upload")
check(len(lines) == 2 and "viewer=1 watch_ok=1" in lines[0] and "viewer=0 watch_ok=1" in lines[1],
      "the hand-off's role viewer is read; no role is a player")
ans, lines = room_handoffs("room-none", False, [{"link": lobby5, "role": "viewer"}])
check(ans and ans[0].get("data") == {"invite_ok": True},
      "a room handed over with no PS5Upload here: taken (the app plays it itself)")

print("e2e:", "all passed" if not failures else f"{failures} failed")
sys.exit(1 if failures else 0)
