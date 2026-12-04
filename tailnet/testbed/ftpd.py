#!/usr/bin/env python3
"""A tiny FTP server for the test bed, shaped like the PS5's own: passive mode only, the 227
reply names the address the client reached it on (127.0.0.1 through the forwarder), and no
extended passive mode (EPSV answers 500, as on the PS5). Anonymous, one directory.

    ftpd.py PORT ROOT [BIND]
"""
import os
import socket
import sys
import threading


def serve(conn, root):
    f = conn.makefile("rb")
    send = lambda line: conn.sendall((line + "\r\n").encode())
    send("220 tnbed ftpd")
    pasv = None
    while True:
        raw = f.readline()
        if not raw:
            break
        line = raw.decode(errors="replace").strip()
        cmd, _, arg = line.partition(" ")
        cmd = cmd.upper()
        if cmd in ("USER",):
            send("331 any password")
        elif cmd == "PASS":
            send("230 logged in")
        elif cmd == "SYST":
            send("215 UNIX Type: L8")
        elif cmd == "PWD":
            send('257 "/"')
        elif cmd in ("TYPE", "MODE", "STRU", "CWD"):
            send("200 ok")
        elif cmd == "FEAT":
            send("211 no features")
        elif cmd == "SIZE":
            p = os.path.join(root, os.path.basename(arg))
            send("213 %d" % os.path.getsize(p) if os.path.isfile(p) else "550 no such file")
        elif cmd == "PASV":
            if pasv:
                pasv.close()
            pasv = socket.socket()
            pasv.bind((conn.getsockname()[0], 0))
            pasv.listen(1)
            ip = conn.getsockname()[0].replace(".", ",")
            port = pasv.getsockname()[1]
            send("227 Entering Passive Mode (%s,%d,%d)." % (ip, port >> 8, port & 255))
        elif cmd in ("LIST", "NLST", "RETR", "STOR"):
            if not pasv:
                send("425 use PASV first")
                continue
            path = os.path.join(root, os.path.basename(arg)) if cmd in ("RETR", "STOR") else None
            if cmd == "RETR" and not os.path.isfile(path):
                send("550 no such file")
                continue
            send("150 here it comes")
            pasv.settimeout(10)
            try:
                d, _ = pasv.accept()
            except OSError:
                send("425 no data connection")
                pasv.close()
                pasv = None
                continue
            pasv.close()
            pasv = None
            if cmd in ("LIST", "NLST"):
                names = sorted(os.listdir(root))
                text = "".join(
                    ("-rw-r--r-- 1 0 0 %d Jan 1 00:00 %s\r\n" % (os.path.getsize(os.path.join(root, n)), n))
                    if cmd == "LIST" else n + "\r\n" for n in names)
                d.sendall(text.encode())
            elif cmd == "RETR":
                with open(path, "rb") as src:
                    while True:
                        b = src.read(65536)
                        if not b:
                            break
                        d.sendall(b)
            else:
                with open(path, "wb") as dst:
                    while True:
                        b = d.recv(65536)
                        if not b:
                            break
                        dst.write(b)
            d.close()
            send("226 done")
        elif cmd == "QUIT":
            send("221 bye")
            break
        else:
            send("500 not understood")
    conn.close()


def main():
    port, root = int(sys.argv[1]), sys.argv[2]
    # Loopback unless told otherwise: the testbed passes the address it needs.
    bind = sys.argv[3] if len(sys.argv) > 3 else "127.0.0.1"
    s = socket.socket()
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind((bind, port))
    s.listen(8)
    while True:
        c, _ = s.accept()
        threading.Thread(target=serve, args=(c, root), daemon=True).start()


if __name__ == "__main__":
    main()
