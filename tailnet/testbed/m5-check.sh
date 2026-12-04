#!/bin/sh
# Extra ports ("Also reach these ports"): our node as the PS5 helper runs it with extra ports on
# (tnctl --extra ... --ftp 2121), the stock tailscaled peer as the user's other device, and real
# clients in the peer's network (curl for FTP, tnecho, kernel ping). Linux, ASan+UBSan build.
#   1. a listed TCP port (a payload manager's 8084 stand-in): round trips, 20 MiB bulk
#   2. FTP on 2121 with the passive helper: curl lists, downloads and uploads 20 MiB intact
#      (the server's 227 reply names 127.0.0.1, curl is not told to ignore it)
#   3. refused at once: a listed port with nothing listening, a port not listed (even with a
#      local service on it)
#   4. UDP to a listed port is relayed; to a port not listed, dropped
#   5. a service bound to the LAN address only (127.0.0.1 refuses): reached through the fallback
#   6. ping to the node's tailnet address
#   7. the tailnet ACL still decides: a denied port is dropped (no answer), not refused
#   8. FTP over DERP
#   9. "all": any port, but never a reserved one
# Exit status = number of failed checks. Leaves the bed running (tb.sh down stops it).
set -u

HERE=$(cd "$(dirname "$0")" && pwd)
TB="$HERE/tb.sh"
RUN="$HERE/.state/m5-$(date +%Y%m%d-%H%M%S)"
POL="$HERE/.state/headscale/lib"
CLI_IMAGE=docker.io/library/gcc:14
fails=0
mkdir -p "$RUN"
export DOCKER_CONFIG="$HERE/.state/docker"

pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*"; fails=$((fails + 1)); }
peer() { "$TB" peer /tnbin/tnecho "$@"; }
# A client in the peer's own network namespace (its tailscale0), with curl.
cli() { docker run --rm --network container:tnbed-peer -v "$RUN:/out" "$CLI_IMAGE" "$@"; }
policy() {
	"$TB" hs policy set -f "/var/lib/headscale/$1" >/dev/null 2>&1 || echo "   (policy set $1 failed)"
}
B=/src/tailnet/testbed/.state/bin
start_node() { # EXTRA-ARGS: (re)start the forwarder node with these extra-port flags
	"$TB" tn sh -c 'pkill -INT -x tnctl; sleep 1; true'
	"$TB" tn sh -c "cd /src/tailnet && (timeout 900 build/linux-asan/tnctl login --control http://tnbed-headscale:8080 \
		--authkey $KEY --state /tmp/m5 --hostname tn-ps5 --ca-file /ca.pem -v \
		--serve tcp:9120,udp:9296 $* >>/tmp/m5.log 2>&1 &)"
	i=0
	until "$TB" tn grep -q "^netmap #" /tmp/m5.log 2>/dev/null || [ $i -ge 30 ]; do sleep 1; i=$((i + 1)); done
	sleep 3
}

echo "== bed + Linux build"
"$TB" up || exit 1
"$TB" build-linux || exit 1
"$TB" block off >/dev/null
cat >"$POL/policy-allow.json" <<'EOF'
{"acls": [{"action": "accept", "src": ["*"], "dst": ["*:*"]}]}
EOF
cat >"$POL/policy-8084only.json" <<'EOF'
{"acls": [{"action": "accept", "src": ["*"], "dst": ["*:8084"]}]}
EOF
policy policy-allow.json
KEY=$("$TB" authkey)
LAN=$("$TB" tn sh -c "hostname -i | cut -d' ' -f1")
"$TB" tn sh -c "pkill -x tnctl; pkill -x tnecho; pkill -f 'ftpd[.]py'; true"
"$TB" tn sh -c "rm -f /tmp/m5.log
	rm -rf /tmp/ftproot && mkdir -p /tmp/ftproot && head -c 20971520 /dev/urandom >/tmp/ftproot/big.bin
	($B/tnecho serve-tcp 8084 127.0.0.1 &); ($B/tnecho serve-tcp 22 127.0.0.1 &)
	($B/tnecho serve-tcp 9181 127.0.0.1 &); ($B/tnecho serve-tcp 6000 $LAN &)
	($B/tnecho serve-udp 5000 127.0.0.1 &); ($B/tnecho serve-udp 5001 127.0.0.1 &)
	(python3 /src/tailnet/testbed/ftpd.py 2121 /tmp/ftproot 0.0.0.0 >/tmp/ftpd.log 2>&1 &); true"
start_node --extra 8084,5000,6000,7000 --ftp 2121 --reserved 9181
IP=$("$TB" tn sh -c "sed -n 's/^netmap #[0-9]*: self [^ ]* \([0-9.]*\) .*/\1/p' /tmp/m5.log | head -1")
echo "   forwarder node tn-ps5 at $IP (LAN address in its box: $LAN)"
"$TB" tn grep "^extra ports" /tmp/m5.log | sed 's/^/   /'

echo "== 1. a listed TCP port"
o=$(peer tcp "$IP" 8084 50); echo "   $o"
case "$o" in *"50/50 round trips"*) pass "TCP 8084 to the local service" ;; *) fail "TCP 8084" ;; esac
o=$(peer bulk "$IP" 8084 20); echo "   $o"
case "$o" in *"20971520 of 20971520 bytes echoed in"*) case "$o" in *CORRUPT*) fail "bulk corrupt" ;; *) pass "20 MiB bulk through 8084, intact" ;; esac ;; *) fail "bulk 8084" ;; esac

echo "== 2. FTP with the passive helper (curl, passive mode, the server's 227 reply as sent)"
o=$(cli curl -sS --max-time 30 "ftp://$IP:2121/" 2>&1); echo "   LIST: $o"
case "$o" in *big.bin*) pass "FTP listing through the passive helper" ;; *) fail "FTP listing" ;; esac
want=$("$TB" tn sha256sum /tmp/ftproot/big.bin | cut -d' ' -f1)
[ -n "$want" ] || want=no-file
o=$(cli sh -c "curl -sS --max-time 120 -o /out/big.bin ftp://$IP:2121/big.bin && sha256sum /out/big.bin" 2>&1)
echo "   RETR: $o"
case "$o" in "$want"*) pass "FTP download of 20 MiB, intact" ;; *) fail "FTP download" ;; esac
o=$(cli sh -c "curl -sS --max-time 120 -T /out/big.bin ftp://$IP:2121/up.bin && echo uploaded" 2>&1)
got=$("$TB" tn sh -c "sha256sum /tmp/ftproot/up.bin 2>/dev/null | cut -d' ' -f1")
echo "   STOR: $o, server has $got"
[ -n "$got" ] && [ "$got" = "$want" ] && pass "FTP upload of 20 MiB, intact" || fail "FTP upload"
o=$(cli curl -sS --max-time 15 --ftp-pasv --disable-epsv "ftp://$IP:2121/" 2>&1 | head -1)
case "$o" in *big.bin*) pass "FTP listing with PASV only (no EPSV attempt)" ;; *) fail "FTP PASV-only listing: $o" ;; esac

echo "== 3. refused at once"
o=$(peer connect "$IP" 7000); echo "   TCP 7000 (listed, nothing listening): $o"
[ "$o" = refused ] && pass "listed port with nothing listening: refused" || fail "7000 should be refused"
o=$(peer connect "$IP" 22); echo "   TCP 22 (not listed, a local service listens): $o"
[ "$o" = refused ] && pass "a port not listed: refused, never forwarded" || fail "22 should be refused"

echo "== 4. UDP"
o=$(peer udp "$IP" 5000 10); echo "   $o"
case "$o" in *"10/10 answered"*) pass "UDP to a listed port relayed" ;; *) fail "UDP 5000" ;; esac
o=$(peer udp "$IP" 5001 3); echo "   $o"
case "$o" in *"0/3 answered"*) pass "UDP to a port not listed dropped (a local service listens)" ;; *) fail "UDP 5001 not dropped" ;; esac

echo "== 5. a service on the LAN address only"
o=$(peer tcp "$IP" 6000 20); echo "   $o"
case "$o" in *"20/20 round trips"*) pass "LAN-only service reached (127.0.0.1 refused, LAN address dialed)" ;; *) fail "LAN fallback" ;; esac

echo "== 6. ping"
o=$("$TB" peer ping -c 3 -W 2 "$IP" 2>&1 | grep 'packets'); echo "   $o"
case "$o" in *"3 packets received"*|*"3 received"*) pass "ping answered" ;; *) fail "ping" ;; esac

echo "== 7. the tailnet ACL (policy: only port 8084)"
policy policy-8084only.json
sleep 4
o=$(peer connect "$IP" 2121); echo "   TCP 2121 under the ACL: $o"
[ "$o" = timeout ] && pass "ACL-denied port dropped (not answered)" || fail "2121 under the ACL: $o"
o=$(peer tcp "$IP" 8084 5); echo "   $o"
case "$o" in *"5/5 round trips"*) pass "ACL-allowed listed port still works" ;; *) fail "8084 under the ACL" ;; esac
policy policy-allow.json
sleep 4

echo "== 8. FTP over DERP"
"$TB" block on >/dev/null
sleep 8
o=$(cli sh -c "rm -f /out/big.bin; curl -sS --max-time 180 -o /out/big.bin ftp://$IP:2121/big.bin && sha256sum /out/big.bin" 2>&1)
echo "   RETR: $o"
case "$o" in "$want"*) pass "FTP download over DERP, intact" ;; *) fail "FTP over DERP" ;; esac
"$TB" block off >/dev/null

echo "== 9. all TCP ports, reserved ones excepted"
start_node --extra all --reserved 9181
o=$(peer tcp "$IP" 22 5); echo "   TCP 22: $o"
case "$o" in *"5/5 round trips"*) pass "all: TCP 22 forwarded" ;; *) fail "all: 22" ;; esac
o=$(peer connect "$IP" 9181); echo "   TCP 9181 (reserved, a local service listens): $o"
[ "$o" = refused ] && pass "reserved port refused even with all" || fail "9181 should be refused"
o=$(peer udp "$IP" 5000 3); echo "   $o"
case "$o" in *"0/3 answered"*) pass "all is TCP only: UDP 5000 dropped" ;; *) fail "UDP with all" ;; esac

"$TB" tn pkill -INT -x tnctl
sleep 2
"$TB" tn cat /tmp/m5.log >"$RUN/m5.log" 2>&1
"$TB" tn sh -c "pkill -x tnecho; pkill -f 'ftpd[.]py'; rm -rf /tmp/ftproot; true"
grep "^extra ports" "$RUN/m5.log" | sed 's/^/   /'
if grep -q "Sanitizer\|runtime error" "$RUN/m5.log"; then fail "sanitizer report in the forwarder log"; else pass "no ASan/UBSan report in the forwarder"; fi
rm -f "$RUN/big.bin"
echo "== logs in $RUN"
if [ $fails -eq 0 ]; then echo "M5 CHECK: ALL PASSED"; else echo "M5 CHECK: $fails FAILED"; fi
exit $fails
