/* "Put this PS5 on Tailscale": the helper's tailnet node (tailnet/ in the repo root).
 *
 * When enabled, the console joins the user's tailnet with its keys under
 * /data/ps5upload/tailnet and serves exactly five ports to it, an allow-list enforced
 * in the core (tailnet/src/dp.c inbound_ok) on top of the tailnet's own ACL:
 *   TCP 9295  Remote Play session        -> 127.0.0.1:9295 (lwIP, spliced)
 *   UDP 9295  Remote Play pairing search -> 127.0.0.1:9295 (relayed)
 *   UDP 9296  Remote Play stream         -> 127.0.0.1:9296 (relayed)
 *   UDP 9302  Remote Play discovery/wake -> 127.0.0.1:9302 (relayed)
 *   TCP 9120  this helper (AVA1)         -> 127.0.0.1:9120 (lwIP, spliced)
 * Nothing else reaches the console from the tailnet unless the user turns on more ports (op
 * "ports", off by default): a list of TCP ports and ranges, or every TCP port, each forwarded to the
 * same port on 127.0.0.1 (then the console's LAN address) through the same gate (the tailnet ACL
 * and the device list), never the helper's own console-only ports (9181-9187); optionally the FTP
 * passive helper for 2121. The console never dials out
 * over it, with ONE narrow exception: PS5Upload Play's forward (tailnet_node_forward_open
 * below). On request of the app (its loopback API, app_api.h), one TCP listener on
 * 127.0.0.1:PLAY_APP_FORWARD_PORT is mapped to one TCP port of one tailnet peer the node
 * knows now (the host's PS5Upload engine), so the app on a friend's PS5 reaches that engine.
 * Only TCP, only one mapping at a time, only a current peer's address, only loopback on the
 * console side; it goes with the node (off, sign-out, restart) and is never saved. Rest mode: the wake watchdog's power phase (power_phase.h) pauses the node
 * (no sockets) while the console goes to rest and until it has settled after a wake, then
 * resumes it; the core also notices the clock jump on wake by itself, rebinds,
 * re-handshakes and opens a new control session. errno 163 (or another "network going
 * away" errno, or control connections failing back to back) on any of its sockets makes
 * the core close every socket at once and stay closed until power_phase resumes it: the
 * earliest going-down signal for a rest the console starts by itself. */
#ifndef PS5UPLOAD_TAILNET_NODE_H
#define PS5UPLOAD_TAILNET_NODE_H

#include <stddef.h>

#define TAILNET_NODE_DIR "/data/ps5upload/tailnet"
#define TAILNET_DEFAULT_CONTROL "https://controlplane.tailscale.com"

/* At helper start: join the tailnet if the saved settings say so. 0, or -1 (logged). */
int tailnet_node_boot(void);
/* At helper exit. */
void tailnet_node_shutdown(void);

/* The tailnet management call (AVA1 method tailnet). Body is JSON:
 *   {"op":"status"}                                   (also an empty body)
 *   {"op":"enable","control_url":"https://…","hostname":"…","authkey":"…","control_addr":"a.b.c.d"}
 *       all fields optional; control_addr is the engine's DNS answer for the control host
 *       (the console has no resolver of its own)
 *   {"op":"disable"}                                  leave the tailnet, keep the keys
 *   {"op":"logout"}                                   leave and forget the keys (sign out)
 *   {"op":"rename","hostname":"…"}                    the device name, any time (applied now
 *       when on: the node starts again under it; the address stays)
 *   {"op":"renew"}                                    renew the sign-in, same node (a login URL)
 *   {"op":"allow","allow_mode":"all|listed","allow":"100.a.b.c,100.d.e.f"}
 *       which tailnet devices may reach the PS5: every one the tailnet allows, or only these
 *   {"op":"allow_add","ip":"100.a.b.c"}               add one device to the list (the app adds
 *       itself when it talks to the PS5 at home)
 *   {"op":"ports","extra_ports":"2121,8084,2122-2130","all_ports":false,"ftp_pasv":true}
 *       more TCP ports reachable over Tailscale (any field; absent keeps it). Errors: bad_ports,
 *       reserved_port (one of the helper's own console-only ports), too_many_ports (more than 32
 *       entries or 1024 ports: use all_ports)
 *   {"op":"endpoints","extra_endpoints":"203.0.113.5:40000,…"}
 *       extra public addresses (the whole list, "" none): UDP addresses the user forwards to the
 *       node's UDP port, announced as more direct-path candidates (tn_set_extra_endpoints).
 *       Errors: bad_endpoint, ipv6_unsupported, not_public, too_many_endpoints (more than 4)
 *   {"op":"blocked_ignore","ip":"100.a.b.c"}          stop showing a device the list turned
 *       away (in memory, until the helper restarts)
 * Answers the status JSON (see tailnet_node.c status_json) into out. Its "blocked_recent" lists
 * the devices the list turned away lately (the core's tn_peer_denied: at most 8, one per
 * address, nothing logged). Its "extra_ports" is {on, all, list, ftp, active, total, refused}: the
 * setting and the core's counters (connections open now, accepted and refused since the node
 * started). Its "extra_endpoints" is {list, max, hits}. Returns its length or -1. */
int tailnet_node_call(const char *body, size_t len, char *out, size_t cap);

/* Rest mode (power_phase.c): 1 drops every connection and keeps the node idle with no sockets
 * (tn_pause) while the console goes to rest and until it has settled after a wake; 0 rejoins
 * (tn_resume: new control session, UDP rebind, DERP, netcheck), also a core that closed itself
 * (tailnet_node_take_down) once that signal has been taken. Kept while the node is off, so a
 * node started meanwhile starts paused. Never blocks: -1 when a start or stop holds the node's
 * lock (ask again later), else 0. */
int tailnet_node_set_paused(int paused);
/* The value last set (tests, diagnostics). */
int tailnet_node_paused(void);
/* For a log line: "off", "on", "off,paused", "on,paused", "on,closed" / "on,paused,closed" (the
 * core closed its sockets by itself), or "busy" while a start or stop holds the node's lock.
 * Never blocks. */
const char *tailnet_node_brief(void);

/* The core closed every socket by itself because the network is going away (a socket error like
 * errno 163, or control connections failing back to back): power_phase's earliest going-down
 * signal for a rest the console did not announce. Returns 1 once per episode (errno and a
 * description filled in), else 0. Lock-free, never blocks. The node stays closed until
 * tailnet_node_set_paused(0) finds the console settled (the core never resumes by itself here). */
int tailnet_node_take_down(int *err, char *what, size_t cap);
/* Tests: the core goes down as if a socket call had failed with this errno. */
void tailnet_node_test_net_down(int err);
/* Tests: 1 while the core is closed after going down by itself. */
int tailnet_node_net_down(void);

/* Is this tailnet IPv4 (host order) allowed by the saved list? For tests. */
int tailnet_node_allows(unsigned int ip);
/* Tests: what waking from rest mode runs in the core (the wall clock jumped). */
void tailnet_node_test_rest_wake(void);
/* Tests: a TCP connection from this tailnet IPv4 (host order) to `port`, as the core notes one
 * the list turns away (nothing when the node is off or the address is let in). */
void tailnet_node_test_denied(unsigned int ip, unsigned int port);

/* PS5Upload Play's forward: the one exception to "the console never dials out on the tailnet"
 * (see the top of this file and tailnet_node.c). Map 127.0.0.1:PLAY_APP_FORWARD_PORT (TCP) to
 * `peer` (a tailnet IPv4, host order) port `port`. Replaces a forward to another target; the same
 * target again is a no-op. 0 with *local_port set, or -1 with *err one of:
 *   tailnet_off   the node is not running
 *   unknown_peer  not the address of a peer the node knows now (or not a tailnet address)
 *   bad_port      port 0
 *   port_busy     the local port could not be opened
 *   failed        anything else */
int tailnet_node_forward_open(unsigned int peer, unsigned int port, unsigned int *local_port, const char **err);
/* Close the forward (nothing open: a no-op). */
void tailnet_node_forward_close(void);
/* {"state":"on","local_port":9182,"peer":"100.x.y.z","port":N} | {"state":"off"} (no forward)
 * | {"state":"tailnet_off"} (the node is not running). Returns the length, or -1. */
int tailnet_node_forward_json(char *out, size_t cap);

/* Tests: use another state directory (before anything else). */
void tailnet_node_set_dir(const char *dir);

#endif
