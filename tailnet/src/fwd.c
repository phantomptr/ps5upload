/* The forwarder, both ways, inside the data-plane poll loop (under c->dp_mu).
 *
 * Serve (the PS5 helper, spec 10, 16): a fixed list of tailnet ports served from local
 * ones.
 *   UDP: a straight relay. Each remote (ip, port) -> our port P gets its own socket
 *        connected to 127.0.0.1:P; replies are wrapped as IPv4/UDP from our tailnet
 *        address. Idle flows close after 2 minutes.
 *   TCP: terminated in lwIP (NO_SYS) and spliced to a socket connected to
 *        127.0.0.1:P, with back-pressure both ways (tcp_recved only after the local
 *        write, local reads only while lwIP has send buffer). A SYN is held until the
 *        local dial succeeds, so a closed local port answers the peer with a RST
 *        ("connection refused") instead of an accept followed by a reset.
 *
 * Extra ports (tn_set_extra_ports; the PS5 helper's opt-in "also reach these ports"): TCP
 * spliced like a served port, but with no listener of its own until a SYN for it has been
 * dialed (lwIP has no wildcard listener: one for that port is opened then, and closed once
 * nothing uses it). As for a served port, the peer's SYN is answered only once the local dial
 * worked, and with a RST if it did not. The local dial tries 127.0.0.1, then the machine's LAN
 * address. At most EXTRA_SYN_WAITS dials at once, EXTRA_SYN_PER_PEER from one peer; at most
 * extra.max_conns connections (the served ports keep their own room), each reset after
 * extra.idle_ms without a byte. The FTP helper (extra.ftp_port) rewrites the server's passive
 * replies on that port's connections (tn_ftp_pasv_line) and lets the passive port in for the
 * peer that asked. UDP to a listed port goes through the UDP relay, in at most EXTRA_UDP_FLOWS
 * flows that never push out a served port's flow.
 *
 * Map (the engine, the reverse): a local port on 127.0.0.1 stands for a peer's tailnet
 * (address, port), so ordinary sockets in the app reach the console through the tunnel.
 *   TCP: a local listener; each accepted connection is dialed through lwIP
 *        (tcp_connect from our tailnet address) and spliced the same way.
 *   UDP: a local socket; datagrams from the app go out from our tailnet address and a
 *        fixed tailnet port; what the peer sends back to that port goes to the app's
 *        last address.
 *
 * lwIP keeps global state, so one forwarder per process. */
#include "tn.h"
#include "crypto.h"

#include "lwip/init.h"
#include "lwip/ip4.h"
#include "lwip/netif.h"
#include "lwip/pbuf.h"
#include "lwip/priv/tcp_priv.h" /* tcp_active_pcbs, tcp_tw_pcbs (tn_fwd_tcp_known) */
#include "lwip/tcp.h"
#include "lwip/timeouts.h"

#include <stdarg.h>
#include <stdlib.h>
#include <string.h>

#define UDP_FLOWS 32
#define UDP_IDLE_MS 120000
#define FIXED_CONNS 24 /* the served ports' room, as before extra ports */
#define TCP_CONNS (FIXED_CONNS + TN_EXTRA_CONNS_MAX)
#define SYN_WAITS 12
#define EXTRA_SYN_WAITS 4 /* extra ports never hold more SYNs than this */
#define EXTRA_SYN_PER_PEER 3 /* nor one peer more than this: another device still gets a turn */
#define EXTRA_UDP_FLOWS 8 /* UDP flows to extra ports at once (of UDP_FLOWS) */
#define EXTRA_KEEP_IDLE_MS 60000 /* an extra port's connection: first keepalive after a quiet minute, */
#define EXTRA_KEEP_INTVL_MS 10000 /* then every 10 s, */
#define EXTRA_KEEP_CNT 6          /* reset when 6 in a row go unanswered */
#define DYN_LISTEN 8      /* extra ports with a listener at once */
#define DYN_IDLE_MS 30000 /* a listener nothing uses is closed after this */
#define PASV_MAX 8
#define EXTRA_DEF_CONNS 16
#define EXTRA_DEF_IDLE_MS (15 * 60 * 1000)
#define FTP_CARRY 128 /* the start of an FTP reply line, held until its end arrives */
#define FTP_READ 1024 /* an FTP control connection reads this much at a time */
/* A rewritten read: each passive reply line of at least 18 bytes ("227 (0,0,0,0,0,1)\n") grows by
 * at most 8 ("0,0,0,0" -> "255,255,255,255"). */
#define FTP_FBUF (FTP_CARRY + FTP_READ + 8 * ((FTP_CARRY + FTP_READ) / 18 + 1))
#define PASV_MIN_PORT 1024 /* a passive port below this is never let in */
#define MAPS 32
#define LOCAL_CONNECT_MS 5000
#define DIAL_MS 15000
#define LOOPBACK 0x7f000001u

typedef struct {
	int fd;
	uint32_t rip;
	uint16_t rport, port;
	uint8_t extra;          /* to an extra port: never pushes out a served port's flow */
	int32_t path;           /* how its first datagram came (tn_dp_rx_path), for the log */
	int64_t last, started;
	uint64_t bytes_in, bytes_out; /* payload bytes from the peer / to it, for the log */
} udp_flow;

typedef struct tcp_conn {
	int used;
	int fd;
	struct tcp_pcb *pcb;
	uint8_t connecting;    /* map: lwIP is still dialing the peer */
	uint8_t remote_eof, local_eof, shut_wr, fin_sent;
	uint8_t extra;         /* to an extra port (tn_set_extra_ports) */
	uint8_t ftp;           /* the FTP helper's control connection */
	uint8_t data;          /* an FTP passive data connection (let in by the helper) */
	uint8_t map;           /* our own dial (tn_fwd_map): port/rip are the peer's */
	uint8_t first_eof;     /* who finished sending first: 1 the peer, 2 the local side */
	uint16_t port;         /* our tailnet port (map: the peer's) */
	uint32_t rip;          /* the peer */
	int32_t path;          /* how the SYN came (tn_dp_rx_path), for the log */
	uint64_t bytes_in, bytes_out; /* from the peer to the local socket / back, for the log */
	int64_t started;
	int64_t last;          /* extra: the last byte either way */
	struct pbuf *rxq;      /* from the peer, not yet written to the local socket */
	size_t rxq_off;        /* bytes of rxq's first pbuf already written */
	uint8_t ncarry;        /* ftp: bytes in carry */
	char carry[FTP_CARRY]; /* ftp: the start of a reply line not yet ended */
} tcp_conn;

/* A SYN waiting for its local dial. */
typedef struct {
	int fd;
	uint8_t ready;          /* dialed; the SYN went into lwIP, on_accept takes the fd */
	uint8_t extra;          /* for an extra port */
	uint8_t lan;            /* extra: 127.0.0.1 refused, now dialing the LAN address */
	int err;                /* the local dial's errno when it failed, -1 = timed out */
	int32_t path;           /* how the SYN came (tn_dp_rx_path), for the log */
	uint32_t rip;
	uint16_t rport, port;
	int64_t started;
	uint16_t len;
	uint8_t syn[120];       /* the SYN itself (IPv4 + TCP headers with options) */
} syn_wait;

typedef struct {
	uint8_t used, proto;
	int fd;                 /* TCP: the listener; UDP: the local socket */
	uint16_t lport;         /* 127.0.0.1 port */
	uint16_t tport;         /* UDP: our tailnet source port */
	uint32_t rip;           /* the peer's tailnet address */
	uint16_t rport;
	uint32_t app_ip;        /* UDP: where the app last sent from */
	uint16_t app_port;
} dial_map;

struct tn_fwd {
	tn_ctx *c;
	struct netif nif;
	uint32_t addr;
	struct tcp_pcb *listen[8];
	uint32_t n_listen;
	udp_flow udp[UDP_FLOWS];
	tcp_conn tcp[TCP_CONNS];
	syn_wait syn[SYN_WAITS];
	dial_map map[MAPS];
	struct {
		struct tcp_pcb *pcb;
		uint16_t port;
		int64_t idle_since; /* 0 while in use */
	} dyn[DYN_LISTEN];          /* extra ports' listeners */
	struct {
		uint32_t rip;
		uint16_t port;
		int64_t until;      /* 0 = free */
	} pasv[PASV_MAX];           /* FTP passive ports offered to a peer */
	uint16_t next_tport;
	uint8_t buf[TN_MTU];
	uint8_t rbuf[16384];
	char fbuf[FTP_FBUF]; /* an FTP control read, rewritten */
	uint64_t udp_in, udp_out, tcp_accepted;
	int64_t log_win;      /* the connection log's current second */
	uint32_t log_n, log_skipped;
};

static tn_fwd *g_fwd;      /* lwIP callbacks have no context of their own beyond `arg` */
static int g_lwip_ready;

unsigned tn_lwip_rand(void)
{
	unsigned v;
	tn_random(&v, sizeof v);
	return v;
}

u32_t sys_now(void) { return (u32_t)tn_now_ms(); }

static const tn_serve *rule_for(const tn_ctx *c, uint8_t proto, uint16_t port)
{
	for (uint32_t i = 0; i < c->n_serve; i++)
		if (c->serve[i].proto == proto && c->serve[i].port == port)
			return &c->serve[i];
	return NULL;
}

static uint16_t local_port(const tn_serve *r) { return r->local_port ? r->local_port : r->port; }

/* ---------------- extra ports: the setting ---------------- */

/* Is `port` an extra TCP port that is on (never a served or a reserved one)? */
static int extra_port_on(const tn_ctx *c, uint16_t port)
{
	const tn_extra_ports *x = &c->extra;
	if (!c->extra_on || !port || rule_for(c, TN_IPPROTO_TCP, port))
		return 0;
	for (uint16_t i = 0; i < x->n_reserved; i++)
		if (x->reserved[i] == port)
			return 0;
	if (x->all || port == x->ftp_port)
		return 1;
	for (uint16_t i = 0; i < x->n_ranges; i++)
		if (port >= x->ranges[i].lo && port <= x->ranges[i].hi)
			return 1;
	return 0;
}

/* Is `port` an extra UDP port? Only the listed ports and ranges: "all" and the FTP helper are
 * TCP only. Never a served or a reserved port. */
static int extra_udp_port_on(const tn_ctx *c, uint16_t port)
{
	const tn_extra_ports *x = &c->extra;
	if (!c->extra_on || !port || rule_for(c, TN_IPPROTO_UDP, port))
		return 0;
	for (uint16_t i = 0; i < x->n_reserved; i++)
		if (x->reserved[i] == port)
			return 0;
	for (uint16_t i = 0; i < x->n_ranges; i++)
		if (port >= x->ranges[i].lo && port <= x->ranges[i].hi)
			return 1;
	return 0;
}

static int extra_max_conns(const tn_ctx *c) { return c->extra.max_conns ? c->extra.max_conns : EXTRA_DEF_CONNS; }

static int64_t extra_idle_ms(const tn_ctx *c) { return c->extra.idle_ms ? c->extra.idle_ms : EXTRA_DEF_IDLE_MS; }

/* An FTP passive port offered to this peer, still fresh? */
static int pasv_offered(const tn_fwd *w, uint32_t rip, uint16_t port, int64_t now)
{
	const tn_ctx *c = w->c;
	if (!c->extra_on || !c->extra.ftp_port || !port || rule_for(c, TN_IPPROTO_TCP, port))
		return 0;
	for (uint16_t i = 0; i < c->extra.n_reserved; i++)
		if (c->extra.reserved[i] == port)
			return 0;
	for (int i = 0; i < PASV_MAX; i++)
		if (w->pasv[i].until && w->pasv[i].rip == rip && w->pasv[i].port == port && now <= w->pasv[i].until)
			return 1;
	return 0;
}

static void pasv_offer(tn_fwd *w, uint32_t rip, uint16_t port, int64_t now)
{
	int slot = 0;
	if (port < PASV_MIN_PORT)
		return; /* a server's passive port is an unprivileged one: nothing else is let in */
	for (int i = 0; i < PASV_MAX; i++) {
		if (w->pasv[i].until && w->pasv[i].rip == rip && w->pasv[i].port == port) {
			slot = i;
			break;
		}
		if (w->pasv[i].until < w->pasv[slot].until)
			slot = i; /* a free slot (0), else the one that ends first */
	}
	w->pasv[slot].rip = rip;
	w->pasv[slot].port = port;
	w->pasv[slot].until = now + TN_FTP_PASV_MS;
}

/* Uses up the offer of `port` to this peer: 1 when there was one (the connection is that
 * transfer's data connection, whatever else lets the port in). */
static int pasv_take(tn_fwd *w, uint32_t rip, uint16_t port)
{
	int had = 0;
	for (int i = 0; i < PASV_MAX; i++)
		if (w->pasv[i].rip == rip && w->pasv[i].port == port) {
			had |= w->pasv[i].until != 0;
			w->pasv[i].until = 0;
		}
	return had;
}

/* "a,b,c,d,p1,p2": six numbers 0-255 from s (n bytes); *end just past the last. */
static int pasv_numbers(const char *s, size_t n, unsigned v[6], size_t *end)
{
	size_t i = 0;
	for (int k = 0; k < 6; k++) {
		if (k) {
			if (i >= n || s[i] != ',')
				return 0;
			i++;
		}
		unsigned x = 0;
		size_t d = 0;
		while (i < n && s[i] >= '0' && s[i] <= '9' && d < 4) {
			x = x * 10 + (unsigned)(s[i] - '0');
			i++;
			d++;
		}
		if (!d || x > 255)
			return 0;
		v[k] = x;
	}
	*end = i;
	return 1;
}

size_t tn_ftp_pasv_line(const char *line, size_t n, uint32_t addr, char *out, size_t cap, uint16_t *port)
{
	*port = 0;
	size_t keep = n <= cap ? n : cap;
	if (n >= 4 && !memcmp(line, "229 ", 4)) {
		/* "229 Entering Extended Passive Mode (|||p|)": the port only; any delimiter (RFC 2428) */
		const char *o = memchr(line, '(', n);
		size_t i = o ? (size_t)(o - line) + 1 : n;
		if (i + 4 < n && line[i] == line[i + 1] && line[i] == line[i + 2]) {
			char dl = line[i];
			unsigned p = 0;
			size_t d = 0;
			for (i += 3; i < n && line[i] >= '0' && line[i] <= '9' && d < 6; i++, d++)
				p = p * 10 + (unsigned)(line[i] - '0');
			if (d && p && p <= 65535 && i + 1 < n && line[i] == dl && line[i + 1] == ')')
				*port = (uint16_t)p;
		}
		memcpy(out, line, keep);
		return keep;
	}
	if (n < 4 || memcmp(line, "227 ", 4)) {
		memcpy(out, line, keep);
		return keep;
	}
	/* "227 Entering Passive Mode (a,b,c,d,p1,p2)." (the numbers without the brackets too: a
	 * client takes the first six numbers it finds) */
	size_t s = 4;
	const char *o = memchr(line + 4, '(', n - 4);
	if (o)
		s = (size_t)(o - line) + 1;
	else
		while (s < n && (line[s] < '0' || line[s] > '9'))
			s++;
	unsigned v[6];
	size_t e = 0;
	if (s >= n || !pasv_numbers(line + s, n - s, v, &e) || !(v[4] | v[5])) {
		memcpy(out, line, keep);
		return keep;
	}
	*port = (uint16_t)(v[4] << 8 | v[5]);
	char mid[32];
	int m = snprintf(mid, sizeof mid, "%u,%u,%u,%u,%u,%u", addr >> 24, (addr >> 16) & 255, (addr >> 8) & 255,
			 addr & 255, v[4], v[5]);
	size_t tail = n - s - e;
	if (m <= 0 || s + (size_t)m + tail > cap) {
		memcpy(out, line, keep); /* no room: as it was (the port is still let in) */
		return keep;
	}
	memcpy(out, line, s);
	memcpy(out + s, mid, (size_t)m);
	memcpy(out + s + (size_t)m, line + s + e, tail);
	return s + (size_t)m + tail;
}

static int again(void)
{
	int e = tn_sock_errno();
	return e == TN_ERR_AGAIN || e == TN_ERR_INTR;
}

/* A local (127.0.0.1) socket call just failed: in rest every socket call fails (errno 163), and
 * the node then closes everything. Reads errno first, so call it before anything else. */
static void local_failed(tn_fwd *w)
{
	tn_net_check(w->c, TN_NK_FWD, tn_sock_raw_errno());
}

static int open_local(int type)
{
	int fd = tn_sock_open(type);
	if (fd < 0)
		return -1;
	tn_sock_nonblock(fd);
	tn_sock_nosigpipe(fd);
	if (type == SOCK_STREAM)
		tn_sock_setint(fd, IPPROTO_TCP, TCP_NODELAY, 1);
	return fd;
}

/* ---------------- the connection log (#1055) ---------------- */

/* One line per connection opened, refused or closed: the peer's tailnet address, our port, the
 * path (direct or DERP region), bytes each way. Never payload. At most TN_CONN_LOG_PER_S lines a
 * second; the rest are counted and the count logged once the second is over. */
static void conn_log_flush(tn_fwd *w, int64_t now)
{
	if (w->log_skipped)
		tn_logf(w->c, 0, "conn: %u more connection lines not logged (at most %d a second)", w->log_skipped,
			TN_CONN_LOG_PER_S);
	w->log_skipped = 0;
	w->log_n = 0;
	w->log_win = now;
}

#if defined(__GNUC__) || defined(__clang__)
__attribute__((format(printf, 2, 3)))
#endif
static void conn_logf(tn_fwd *w, const char *fmt, ...)
{
	if (!w || !w->c->cfg.cb)
		return;
	int64_t now = tn_now_ms();
	if (now - w->log_win >= 1000)
		conn_log_flush(w, now);
	if (w->log_n >= TN_CONN_LOG_PER_S) {
		w->log_skipped++;
		return;
	}
	w->log_n++;
	char buf[224];
	va_list ap;
	va_start(ap, fmt);
	vsnprintf(buf, sizeof buf, fmt, ap);
	va_end(ap);
	tn_logf(w->c, 0, "%s", buf);
}

static const char *path_str(int32_t path, char buf[24])
{
	if (path == 0)
		return "direct";
	if (path < 0)
		return "unknown";
	snprintf(buf, 24, "derp:%d", (int)path);
	return buf;
}

/* "<proto> from 100.64.0.2 to port 9120" (served/extra), "tcp to 100.64.0.2 port 9120" (map). */
static const char *conn_who(char buf[64], const char *proto, int map, uint32_t rip, uint16_t port)
{
	char ip[16];
	snprintf(buf, 64, map ? "%s to %s port %u" : "%s from %s to port %u", proto, tn_ip4_str(rip, ip),
		 (unsigned)port);
	return buf;
}

static void conn_log_refused(tn_fwd *w, uint32_t rip, uint16_t port, int32_t path, const char *why, int err)
{
	char who[64], ps[24];
	if (err)
		conn_logf(w, "conn %s: refused (%s:%d), path %s", conn_who(who, "tcp", 0, rip, port), why, err,
			  path_str(path, ps));
	else
		conn_logf(w, "conn %s: refused (%s), path %s", conn_who(who, "tcp", 0, rip, port), why,
			  path_str(path, ps));
}

/* The end of a connection or flow: how ("closed by peer", "reset", ...) and why (NULL, or a reason
 * with err as ":<errno>" when non-zero), how long, bytes each way. */
static void conn_log_end(tn_fwd *w, const char *proto, int map, uint32_t rip, uint16_t port, int64_t started,
			 uint64_t in, uint64_t out, const char *how, const char *why, int err)
{
	if (!w || !w->c->cfg.cb)
		return;
	char who[64], ps[24], r[48] = "";
	int64_t ms = started ? tn_now_ms() - started : 0;
	if (ms < 0)
		ms = 0;
	if (why && err)
		snprintf(r, sizeof r, " (%s:%d)", why, err);
	else if (why)
		snprintf(r, sizeof r, " (%s)", why);
	conn_logf(w, "conn %s: %s%s after %lld.%01lld s, in %llu B, out %llu B, path %s",
		  conn_who(who, proto, map, rip, port), how, r, (long long)(ms / 1000), (long long)(ms % 1000 / 100),
		  (unsigned long long)in, (unsigned long long)out, path_str(tn_dp_peer_path(w->c, rip), ps));
}

void tn_fwd_log_drop(tn_ctx *c, const tn_ip_info *ip, const char *why)
{
	char who[64], ps[24];
	conn_logf(c->fwd, "conn %s: dropped (%s), path %s", conn_who(who, "tcp", 0, ip->src, ip->dport), why,
		  path_str(tn_dp_rx_path(c), ps));
}

/* ---------------- UDP relay (serve) ---------------- */

/* how = NULL: nothing logged (a free slot, or the node closing everything says so itself). */
static void udp_close(tn_fwd *w, udp_flow *f, const char *how, const char *why, int err)
{
	if (f->fd >= 0 && how)
		conn_log_end(w, "udp", 0, f->rip, f->port, f->started, f->bytes_in, f->bytes_out, how, why, err);
	tn_sock_close(f->fd);
	memset(f, 0, sizeof *f);
	f->fd = -1;
}

/* The flow for (rip, rport) -> port, or a new one. When the table is full, the oldest flow goes,
 * an extra port's flow first; an extra port's new flow only ever pushes out another extra one
 * (so Remote Play's flows stay), and at EXTRA_UDP_FLOWS of them the oldest of those goes. */
static udp_flow *udp_flow_for(tn_fwd *w, uint32_t rip, uint16_t rport, uint16_t port, uint16_t lport, int extra,
			      int64_t now)
{
	udp_flow *free_f = NULL, *oldest = NULL, *oldest_x = NULL;
	int n_extra = 0;
	for (int i = 0; i < UDP_FLOWS; i++) {
		udp_flow *f = &w->udp[i];
		if (f->fd >= 0 && f->rip == rip && f->rport == rport && f->port == port)
			return f;
		if (f->fd < 0 && !free_f)
			free_f = f;
		if (f->fd >= 0 && (!oldest || f->last < oldest->last))
			oldest = f;
		if (f->fd >= 0 && f->extra && (!oldest_x || f->last < oldest_x->last))
			oldest_x = f;
		n_extra += f->fd >= 0 && f->extra;
	}
	udp_flow *f;
	if (extra)
		f = n_extra >= EXTRA_UDP_FLOWS || !free_f ? oldest_x : free_f;
	else
		f = free_f ? free_f : oldest_x ? oldest_x : oldest;
	if (!f)
		return NULL; /* full of served flows: an extra port's datagram is dropped */
	udp_close(w, f, "closed", "table_full", 0);
	int fd = open_local(SOCK_DGRAM);
	if (fd < 0)
		return NULL;
	if (tn_sock_connect(fd, LOOPBACK, lport) != 0) {
		tn_sock_close(fd);
		return NULL;
	}
	f->fd = fd;
	f->rip = rip;
	f->rport = rport;
	f->port = port;
	f->extra = (uint8_t)extra;
	f->last = f->started = now;
	f->path = tn_dp_rx_path(w->c);
	if (extra)
		w->c->extra_total++;
	char who[64], ps[24];
	conn_logf(w, "conn %s: opened, path %s", conn_who(who, "udp", 0, rip, port), path_str(f->path, ps));
	return f;
}

static void udp_from_peer(tn_fwd *w, const tn_ip_info *ip, uint16_t lport, int extra, int64_t now)
{
	udp_flow *f = udp_flow_for(w, ip->src, ip->sport, ip->dport, lport, extra, now);
	if (!f)
		return;
	f->last = now;
	if (tn_sock_send(f->fd, ip->payload, ip->plen) < 0 && !again() && tn_sock_errno() != TN_ERR_REFUSED) {
		/* errno 163 (rest) and friends: the next datagram makes a new one */
		int e = tn_sock_raw_errno();
		local_failed(w);
		udp_close(w, f, "reset", "local_send_failed", e);
	} else {
		w->udp_in++;
		f->bytes_in += ip->plen;
	}
}

static void udp_out(tn_fwd *w, uint16_t sport, uint32_t dip, uint16_t dport, size_t n)
{
	size_t m = tn_ip_build_udp(w->buf, sizeof w->buf, (tn_ep4){.ip = w->addr, .port = sport},
				   (tn_ep4){.ip = dip, .port = dport}, w->buf + 28, n);
	if (m && tn_dp_output(w->c, w->buf, m) == TN_OK)
		w->udp_out++;
}

static void udp_from_local(tn_fwd *w, udp_flow *f, int64_t now)
{
	for (int i = 0; i < 64; i++) {
		ssize_t n = tn_sock_recv(f->fd, w->buf + 28, sizeof w->buf - 28);
		if (n < 0) {
			if (!again() && tn_sock_errno() != TN_ERR_REFUSED && tn_sock_errno() != TN_ERR_RESET) {
				int e = tn_sock_raw_errno();
				local_failed(w);
				udp_close(w, f, "reset", "local_recv_failed", e);
			}
			return;
		}
		f->last = now;
		f->bytes_out += (uint64_t)n;
		udp_out(w, f->port, f->rip, f->rport, (size_t)n);
	}
}

/* ---------------- TCP via lwIP ---------------- */

static void conn_free(tcp_conn *k)
{
	tn_sock_close(k->fd);
	if (k->rxq)
		pbuf_free(k->rxq);
	memset(k, 0, sizeof *k);
	k->fd = -1;
}

static void conn_log_tcp_end(const tcp_conn *k, const char *how, const char *why, int err)
{
	if (k->used && !k->connecting)
		conn_log_end(g_fwd, "tcp", k->map, k->rip, k->port, k->started, k->bytes_in, k->bytes_out, how, why,
			     err);
	else if (k->used && k->map)
		conn_log_end(g_fwd, "tcp", 1, k->rip, k->port, k->started, 0, 0, "dial failed", why, err);
}

/* Reset both ways; why (and err, an errno when non-zero) goes to the connection log. */
static void conn_abort(tcp_conn *k, const char *why, int err)
{
	conn_log_tcp_end(k, "reset", why, err);
	if (k->pcb) {
		tcp_arg(k->pcb, NULL);
		tcp_recv(k->pcb, NULL);
		tcp_sent(k->pcb, NULL);
		tcp_err(k->pcb, NULL);
		tcp_abort(k->pcb);
	}
	k->pcb = NULL;
	conn_free(k);
}

/* Returns 1 if lwIP had to abort the pcb (a callback must then return ERR_ABRT). */
static int conn_close(tcp_conn *k)
{
	int aborted = 0;
	conn_log_tcp_end(k, k->first_eof == 2 ? "closed by local side" : "closed by peer", NULL, 0);
	if (k->pcb) {
		tcp_arg(k->pcb, NULL);
		tcp_recv(k->pcb, NULL);
		tcp_sent(k->pcb, NULL);
		tcp_err(k->pcb, NULL);
		if (tcp_close(k->pcb) != ERR_OK) {
			tcp_abort(k->pcb);
			aborted = 1;
		}
	}
	k->pcb = NULL;
	conn_free(k);
	return aborted;
}

static tcp_conn *conn_new(tn_fwd *w)
{
	for (int i = 0; i < TCP_CONNS; i++)
		if (!w->tcp[i].used) {
			memset(&w->tcp[i], 0, sizeof w->tcp[i]);
			w->tcp[i].fd = -1;
			return &w->tcp[i];
		}
	return NULL;
}

/* Write what the peer sent to the local socket; ack it to lwIP as it goes. */
static void flush_rx(tcp_conn *k)
{
	while (k->rxq && !k->connecting) {
		struct pbuf *p = k->rxq;
		size_t left = p->len - k->rxq_off;
		ssize_t n = left ? tn_sock_send(k->fd, (uint8_t *)p->payload + k->rxq_off, left) : 0;
		if (n < 0) {
			if (again())
				return;
			int e = tn_sock_raw_errno();
			if (g_fwd)
				local_failed(g_fwd);
			conn_abort(k, "local_send_failed", e);
			return;
		}
		if (k->pcb && n > 0)
			tcp_recved(k->pcb, (u16_t)n);
		k->bytes_in += (uint64_t)n;
		if (n > 0 && k->extra)
			k->last = tn_now_ms();
		k->rxq_off += (size_t)n;
		if (k->rxq_off < p->len)
			return;
		k->rxq = p->next;
		if (k->rxq)
			pbuf_ref(k->rxq);
		pbuf_free(p); /* frees only the head: its next was referenced above */
		k->rxq_off = 0;
	}
	if (!k->rxq && k->remote_eof && !k->shut_wr && !k->connecting) {
		tn_sock_shutdown_wr(k->fd);
		k->shut_wr = 1;
	}
}

static err_t on_recv(void *arg, struct tcp_pcb *pcb, struct pbuf *p, err_t err)
{
	(void)pcb;
	tcp_conn *k = arg;
	if (!k)
		return ERR_ABRT;
	if (err != ERR_OK && p) {
		pbuf_free(p);
		return ERR_OK;
	}
	if (!p) {
		k->remote_eof = 1;
		if (!k->first_eof)
			k->first_eof = 1;
	} else if (k->rxq) {
		pbuf_cat(k->rxq, p);
	} else {
		k->rxq = p;
		k->rxq_off = 0;
	}
	flush_rx(k);
	if (!k->used)
		return ERR_ABRT; /* flush_rx aborted the pcb */
	if (k->remote_eof && k->local_eof && !k->rxq)
		return conn_close(k) ? ERR_ABRT : ERR_OK;
	return ERR_OK;
}

static void on_err(void *arg, err_t err)
{
	tcp_conn *k = arg;
	if (!k)
		return;
	conn_log_tcp_end(k, "reset",
			 err == ERR_RST	   ? "peer_reset"
			 : err == ERR_CLSD ? "peer_closed"
			 : err == ERR_ABRT ? "aborted"
					   : "tcp_error",
			 err == ERR_RST || err == ERR_CLSD || err == ERR_ABRT ? 0 : (int)err);
	k->pcb = NULL; /* lwIP freed it */
	conn_free(k);
}

static void conn_attach(tcp_conn *k, struct tcp_pcb *pcb)
{
	k->pcb = pcb;
	tcp_arg(pcb, k);
	tcp_recv(pcb, on_recv);
	tcp_err(pcb, on_err);
	tcp_nagle_disable(pcb);
}

static err_t on_accept(void *arg, struct tcp_pcb *pcb, err_t err)
{
	tn_fwd *w = arg;
	if (err != ERR_OK || !pcb)
		return ERR_VAL;
	tcp_conn *k = conn_new(w);
	/* The local connection was dialed when the SYN arrived (syn_from_peer), for a served port
	 * or an extra one. */
	int fd = -1, extra = 0;
	int32_t path = -1;
	uint32_t rip = ntohl(ip4_addr_get_u32(ip_2_ip4(&pcb->remote_ip)));
	for (int i = 0; i < SYN_WAITS && fd < 0 && k; i++) {
		syn_wait *s = &w->syn[i];
		if (s->fd >= 0 && s->ready && s->rip == rip && s->rport == pcb->remote_port && s->port == pcb->local_port &&
		    (s->extra || rule_for(w->c, TN_IPPROTO_TCP, pcb->local_port))) {
			fd = s->fd;
			extra = s->extra;
			path = s->path;
			s->fd = -1;
		}
	}
	if (fd < 0) {
		tcp_abort(pcb);
		return ERR_ABRT;
	}
	k->used = 1;
	k->fd = fd;
	k->started = k->last = tn_now_ms();
	k->port = pcb->local_port;
	k->rip = rip;
	k->path = path;
	if (extra) {
		k->extra = 1;
		/* Keepalives, so a peer that went away (a phone off the network) frees its connection
		 * in about two minutes instead of holding one of the few until the idle timeout. */
		ip_set_option(pcb, SOF_KEEPALIVE);
		pcb->keep_idle = EXTRA_KEEP_IDLE_MS;
		pcb->keep_intvl = EXTRA_KEEP_INTVL_MS;
		pcb->keep_cnt = EXTRA_KEEP_CNT;
		k->ftp = w->c->extra.ftp_port && k->port == w->c->extra.ftp_port;
		/* a passive port is good for one connection; one that was offered is a data connection
		 * even when the port is also on by itself (listed, or "All TCP ports"): the control
		 * connection stays while it moves bytes */
		k->data = pasv_take(w, rip, k->port) || !extra_port_on(w->c, k->port);
		w->c->extra_total++;
	}
	conn_attach(k, pcb);
	w->tcp_accepted++;
	char who[64], ps[24];
	conn_logf(w, "conn %s: accepted%s, path %s", conn_who(who, "tcp", 0, rip, k->port),
		  !extra ? "" : k->data ? " (extra port, FTP data)" : " (extra port)", path_str(path, ps));
	return ERR_OK;
}

/* An FTP control connection's read (n bytes in w->rbuf, after what k->carry holds) into w->fbuf,
 * each passive reply line rewritten (tn_ftp_pasv_line) and its port offered to the peer. The end
 * of the read that could be the start of a passive reply is held in k->carry until its line ends
 * (at most FTP_CARRY bytes; anything longer goes as it is). Returns the bytes in w->fbuf. Growth:
 * at most 8 bytes per rewritten line of at least 18, which fbuf's spare room covers. */
static size_t ftp_filter(tn_fwd *w, tcp_conn *k, size_t n, int64_t now)
{
	char in[FTP_CARRY + FTP_READ];
	size_t total = k->ncarry, pos = 0, out = 0;
	memcpy(in, k->carry, k->ncarry);
	memcpy(in + total, w->rbuf, n);
	total += n;
	k->ncarry = 0;
	while (pos < total) {
		const char *nl = memchr(in + pos, '\n', total - pos);
		size_t rest = total - pos;
		if (!nl) {
			size_t c = rest < 4 ? rest : 4;
			if (rest < FTP_CARRY && (!memcmp(in + pos, "227 ", c) || !memcmp(in + pos, "229 ", c))) {
				memcpy(k->carry, in + pos, rest);
				k->ncarry = (uint8_t)rest;
			} else {
				memcpy(w->fbuf + out, in + pos, rest);
				out += rest;
			}
			break;
		}
		size_t len = (size_t)(nl - (in + pos)) + 1;
		uint16_t port = 0;
		out += tn_ftp_pasv_line(in + pos, len, w->addr, w->fbuf + out, sizeof w->fbuf - out, &port);
		if (port)
			pasv_offer(w, k->rip, port, now);
		pos += len;
	}
	return out;
}

/* Local socket readable: move bytes into lwIP while it has send buffer. */
static void tcp_from_local(tn_fwd *w, tcp_conn *k)
{
	while (k->used && k->pcb && !k->local_eof && !k->connecting) {
		size_t room = tcp_sndbuf(k->pcb);
		if (room == 0 || tcp_sndqueuelen(k->pcb) >= TCP_SND_QUEUELEN - 2)
			break;
		if (room > sizeof w->rbuf)
			room = sizeof w->rbuf;
		if (k->ftp && room < sizeof w->fbuf)
			break; /* a rewritten read must fit whole */
		ssize_t n = tn_sock_recv(k->fd, w->rbuf, k->ftp ? FTP_READ : room);
		if (n > 0) {
			const void *data = w->rbuf;
			size_t m = (size_t)n;
			if (k->extra)
				k->last = tn_now_ms();
			if (k->ftp) {
				m = ftp_filter(w, k, m, k->last);
				data = w->fbuf;
			}
			if (m && tcp_write(k->pcb, data, (u16_t)m, TCP_WRITE_FLAG_COPY) != ERR_OK) {
				conn_abort(k, "tunnel_write_failed", 0);
				return;
			}
			k->bytes_out += m;
			continue;
		}
		if (n == 0) {
			k->local_eof = 1;
			if (!k->first_eof)
				k->first_eof = 2;
			if (k->ncarry && tcp_write(k->pcb, k->carry, k->ncarry, TCP_WRITE_FLAG_COPY) != ERR_OK) {
				conn_abort(k, "tunnel_write_failed", 0);
				return;
			}
			k->bytes_out += k->ncarry;
			k->ncarry = 0;
			break;
		}
		if (again())
			break;
		int e = tn_sock_raw_errno();
		local_failed(w);
		conn_abort(k, "local_recv_failed", e);
		return;
	}
	if (!k->used || k->connecting)
		return;
	if (k->pcb)
		tcp_output(k->pcb);
	if (k->local_eof && (k->remote_eof || !k->pcb)) {
		conn_close(k);
	} else if (k->local_eof && k->pcb && !k->fin_sent) {
		/* local side finished: send FIN after the queued data, keep receiving */
		k->fin_sent = 1;
		tcp_shutdown(k->pcb, 0, 1);
	}
}

static err_t nif_output(struct netif *nif, struct pbuf *p, const ip4_addr_t *dst)
{
	(void)nif;
	(void)dst;
	tn_fwd *w = g_fwd;
	if (!w || p->tot_len > sizeof w->buf)
		return ERR_BUF;
	pbuf_copy_partial(p, w->buf, p->tot_len, 0);
	tn_dp_output(w->c, w->buf, p->tot_len);
	return ERR_OK;
}

static err_t nif_init(struct netif *nif)
{
	nif->name[0] = 't';
	nif->name[1] = 'n';
	nif->mtu = TN_MTU;
	nif->output = nif_output;
	nif->flags = NETIF_FLAG_UP | NETIF_FLAG_LINK_UP;
	return ERR_OK;
}

static void lwip_in(tn_fwd *w, const uint8_t *pkt, size_t len)
{
	struct pbuf *p = pbuf_alloc(PBUF_RAW, (u16_t)len, PBUF_POOL);
	if (!p)
		return; /* out of buffers: a dropped segment, TCP retransmits */
	pbuf_take(p, pkt, (u16_t)len);
	if (w->nif.input(p, &w->nif) != ERR_OK)
		pbuf_free(p);
}

/* RST+ACK for a SYN (RFC 9293 3.10.7.1): its local port refused, or the port is not on. */
static void send_rst(tn_fwd *w, uint32_t rip, uint16_t rport, uint16_t port, uint32_t isn)
{
	uint8_t pkt[40] = {0x45};
	tn_put_be16(pkt + 2, 40);
	pkt[8] = 64;
	pkt[9] = TN_IPPROTO_TCP;
	tn_put_be32(pkt + 12, w->addr);
	tn_put_be32(pkt + 16, rip);
	tn_put_be16(pkt + 10, tn_ip_csum(pkt, 20));
	uint8_t *h = pkt + 20;
	tn_put_be16(h, port);
	tn_put_be16(h + 2, rport);
	tn_put_be32(h + 8, isn + 1); /* ack = their ISN + 1 */
	h[12] = 5 << 4;
	h[13] = 0x14; /* RST, ACK */
	tn_put_be16(h + 16, tn_l4_csum(w->addr, rip, TN_IPPROTO_TCP, h, 20));
	tn_dp_output(w->c, pkt, sizeof pkt);
}

static void syn_refuse(tn_fwd *w, const syn_wait *s, const char *why, int err)
{
	conn_log_refused(w, s->rip, s->port, s->path, why, err);
	const uint8_t *t = s->syn + (s->syn[0] & 15) * 4;
	send_rst(w, s->rip, s->rport, s->port, tn_be32(t + 4));
	if (s->extra)
		w->c->extra_refused++;
}

static void syn_drop(syn_wait *s)
{
	tn_sock_close(s->fd);
	memset(s, 0, sizeof *s);
	s->fd = -1;
}

/* A PROXY protocol v1 line for a rule that asks for one (TN_SERVE_PROXY_V1): who the peer is,
 * written to the fresh local connection before lwIP has even answered the SYN, so it is the
 * first thing the local server reads. 1 = written whole (or not wanted), 0 = the dial fails. A
 * line this short on a just-connected loopback socket goes in one write; anything less is
 * treated as a broken connection, never retried, so a partial line is never followed by data. */
static int proxy_line(tn_fwd *w, const syn_wait *s)
{
	const tn_serve *r = s->extra ? NULL : rule_for(w->c, TN_IPPROTO_TCP, s->port);
	if (!r || !(r->flags & TN_SERVE_PROXY_V1))
		return 1;
	char line[108]; /* the spec's longest v1 line is 107 bytes with its CRLF */
	uint32_t a = s->rip, b = w->addr;
	int n = snprintf(line, sizeof line, "PROXY TCP4 %u.%u.%u.%u %u.%u.%u.%u %u %u\r\n", a >> 24, (a >> 16) & 255,
			 (a >> 8) & 255, a & 255, b >> 24, (b >> 16) & 255, (b >> 8) & 255, b & 255, (unsigned)s->rport,
			 (unsigned)s->port);
	if (n <= 0 || (size_t)n >= sizeof line)
		return 0;
	ssize_t k = tn_sock_send(s->fd, line, (size_t)n);
	if (k < 0 && !again())
		local_failed(w);
	return k == n;
}

/* An extra port's listener in lwIP (none of its own until now: lwIP has no wildcard listener).
 * Bound with SO_REUSEADDR, so connections still open or in TIME_WAIT on that port never stop a
 * new one. 1 = listening. */
static int extra_listen(tn_fwd *w, uint16_t port)
{
	int slot = -1;
	for (int i = 0; i < DYN_LISTEN; i++) {
		if (w->dyn[i].pcb && w->dyn[i].port == port) {
			w->dyn[i].idle_since = 0;
			return 1;
		}
		if (!w->dyn[i].pcb && slot < 0)
			slot = i;
	}
	for (int i = 0; i < DYN_LISTEN && slot < 0; i++)
		if (w->dyn[i].idle_since) { /* full: close one that nothing uses */
			tcp_close(w->dyn[i].pcb);
			w->dyn[i].pcb = NULL;
			slot = i;
		}
	if (slot < 0)
		return 0;
	struct tcp_pcb *pcb = tcp_new();
	if (!pcb)
		return 0;
	ip_set_option(pcb, SOF_REUSEADDR);
	if (tcp_bind(pcb, IP4_ADDR_ANY, port) != ERR_OK) {
		tcp_close(pcb);
		return 0;
	}
	struct tcp_pcb *l = tcp_listen_with_backlog(pcb, 4);
	if (!l) {
		tcp_close(pcb);
		return 0;
	}
	tcp_arg(l, w);
	tcp_accept(l, on_accept);
	w->dyn[slot].pcb = l;
	w->dyn[slot].port = port;
	w->dyn[slot].idle_since = 0;
	return 1;
}

static void syn_dialed(tn_fwd *w, syn_wait *s, int ok);

/* An extra port's loopback dial was refused: try the machine's own LAN address (a service bound
 * there only). 1 = a LAN dial was started (and may have finished), 0 = no address to try. */
static int dial_lan(tn_fwd *w, syn_wait *s)
{
	uint32_t ips[4];
	if (s->lan || tn_os_local_ipv4(ips, 4) <= 0)
		return 0;
	tn_sock_close(s->fd);
	s->lan = 1;
	s->started = tn_now_ms();
	s->fd = open_local(SOCK_STREAM);
	if (s->fd < 0)
		return 0;
	int rc = tn_sock_connect(s->fd, ips[0], s->port);
	if (rc < 0) {
		s->err = tn_sock_raw_errno();
		local_failed(w);
	}
	if (rc == 0)
		syn_dialed(w, s, 1);
	else if (rc < 0)
		syn_dialed(w, s, 0);
	return 1;
}

static void syn_dialed(tn_fwd *w, syn_wait *s, int ok)
{
	const char *why = "local_connect_failed";
	if (ok && !proxy_line(w, s)) {
		ok = 0;
		why = "proxy_line_failed";
		s->err = 0;
	}
	if (!ok && s->extra && !s->lan && dial_lan(w, s))
		return;
	if (ok && s->extra && !extra_listen(w, s->port)) {
		ok = 0;
		why = "no_listener_room";
		s->err = 0;
	}
	if (!ok) {
		if (s->err < 0) {
			why = "local_connect_timeout";
			s->err = 0;
		}
		syn_refuse(w, s, why, s->err);
		syn_drop(s);
		return;
	}
	s->ready = 1;
	lwip_in(w, s->syn, s->len); /* lwIP answers SYN-ACK; on_accept takes s->fd */
}

static uint32_t extra_tcp_active(const tn_fwd *w)
{
	uint32_t n = 0;
	for (int i = 0; i < TCP_CONNS; i++)
		n += w->tcp[i].used && w->tcp[i].extra;
	return n;
}

/* A SYN for a served port (extra = 0) or an extra one: dial 127.0.0.1 first. Returns 1 if the
 * SYN was taken (held, refused or a duplicate), 0 to hand it to lwIP now. */
static int syn_from_peer(tn_fwd *w, const uint8_t *pkt, const tn_ip_info *ip, uint16_t lport, int extra, int64_t now)
{
	syn_wait *s = NULL;
	int pending = 0, mine = 0;
	for (int i = 0; i < SYN_WAITS; i++) {
		syn_wait *x = &w->syn[i];
		if (x->fd >= 0 && x->rip == ip->src && x->rport == ip->sport && x->port == ip->dport)
			return !x->ready; /* a retransmitted SYN: lwIP has it once we are dialed */
		if (x->fd < 0 && !s)
			s = x;
		pending += x->fd >= 0 && x->extra;
		mine += x->fd >= 0 && x->extra && x->rip == ip->src;
	}
	if (!s || ip->len > sizeof s->syn || (extra && (pending >= EXTRA_SYN_WAITS || mine >= EXTRA_SYN_PER_PEER))) {
		/* too many connections opening at once: the peer retransmits */
		char who[64], ps[24];
		conn_logf(w, "conn %s: held back (busy, peer retries), path %s",
			  conn_who(who, "tcp", 0, ip->src, ip->dport), path_str(tn_dp_rx_path(w->c), ps));
		return 1;
	}
	if (extra && (int)extra_tcp_active(w) + pending >= extra_max_conns(w->c)) {
		/* as many open as allowed: refused at once */
		send_rst(w, ip->src, ip->sport, ip->dport, tn_be32(pkt + ip->hlen + 4));
		w->c->extra_refused++;
		conn_log_refused(w, ip->src, ip->dport, tn_dp_rx_path(w->c), "too_many_connections", 0);
		return 1;
	}
	int fd = open_local(SOCK_STREAM);
	if (fd < 0) {
		char who[64], ps[24];
		conn_logf(w, "conn %s: held back (local_socket_failed:%d), path %s",
			  conn_who(who, "tcp", 0, ip->src, ip->dport), tn_sock_raw_errno(),
			  path_str(tn_dp_rx_path(w->c), ps));
		return 1;
	}
	memset(s, 0, sizeof *s);
	s->fd = fd;
	s->extra = (uint8_t)extra;
	s->rip = ip->src;
	s->rport = ip->sport;
	s->port = ip->dport;
	s->started = now;
	s->path = tn_dp_rx_path(w->c);
	s->len = (uint16_t)ip->len;
	memcpy(s->syn, pkt, ip->len);
	int rc = tn_sock_connect(fd, LOOPBACK, lport);
	if (rc < 0) {
		s->err = tn_sock_raw_errno();
		local_failed(w);
	}
	if (rc == 0)
		syn_dialed(w, s, 1);
	else if (rc < 0)
		syn_dialed(w, s, 0);
	return 1;
}

/* ---------------- maps (the reverse direction) ---------------- */

static err_t on_dialed(void *arg, struct tcp_pcb *pcb, err_t err)
{
	(void)pcb;
	tcp_conn *k = arg;
	if (!k)
		return ERR_ABRT;
	if (err != ERR_OK) {
		conn_abort(k, "tcp_error", (int)err);
		return ERR_ABRT;
	}
	k->connecting = 0;
	k->started = tn_now_ms();
	char who[64], ps[24];
	conn_logf(g_fwd, "conn %s: connected, path %s", conn_who(who, "tcp", 1, k->rip, k->port),
		  path_str(g_fwd ? tn_dp_peer_path(g_fwd->c, k->rip) : -1, ps));
	return ERR_OK;
}

static void map_accept(tn_fwd *w, dial_map *m)
{
	for (int i = 0; i < 16; i++) {
		int fd = tn_sock_accept(m->fd);
		if (fd < 0)
			return;
		tn_sock_nonblock(fd);
		tn_sock_nosigpipe(fd);
		tn_sock_setint(fd, IPPROTO_TCP, TCP_NODELAY, 1);
		tcp_conn *k = conn_new(w);
		struct tcp_pcb *pcb = k && w->addr ? tcp_new() : NULL;
		if (!pcb) {
			tn_sock_close(fd); /* no tailnet address yet, or out of connections */
			continue;
		}
		k->used = 1;
		k->fd = fd;
		k->connecting = 1;
		k->map = 1;
		k->rip = m->rip;
		k->port = m->rport;
		k->started = tn_now_ms();
		conn_attach(k, pcb);
		ip4_addr_t a;
		a.addr = htonl(m->rip);
		ip_addr_t dst;
		ip_addr_copy_from_ip4(dst, a);
		if (tcp_connect(pcb, &dst, m->rport, on_dialed) != ERR_OK)
			conn_abort(k, "tcp_connect_failed", 0);
	}
}

static void map_udp_from_app(tn_fwd *w, dial_map *m)
{
	for (int i = 0; i < 64; i++) {
		uint32_t ip;
		uint16_t port;
		ssize_t n = tn_sock_recvfrom(m->fd, w->buf + 28, sizeof w->buf - 28, &ip, &port);
		if (n < 0)
			return;
		m->app_ip = ip;
		m->app_port = port;
		if (w->addr)
			udp_out(w, m->tport, m->rip, m->rport, (size_t)n);
	}
}

/* An inbound UDP datagram for one of our mapped tailnet ports. 1 = taken. */
static int map_udp_from_peer(tn_fwd *w, const tn_ip_info *ip)
{
	for (int i = 0; i < MAPS; i++) {
		dial_map *m = &w->map[i];
		if (!m->used || m->proto != TN_IPPROTO_UDP || m->tport != ip->dport || m->rip != ip->src ||
		    m->rport != ip->sport)
			continue;
		if (m->app_port)
			tn_sock_sendto(m->fd, ip->payload, ip->plen, m->app_ip, m->app_port);
		w->udp_in++;
		return 1;
	}
	return 0;
}

static void map_close(dial_map *m)
{
	tn_sock_close(m->fd);
	memset(m, 0, sizeof *m);
	m->fd = -1;
}

/* ---------------- API (dp.c, tailnet.c) ---------------- */

int tn_fwd_create(tn_ctx *c)
{
	if (g_lwip_ready && g_fwd)
		return c->n_serve ? TN_E_STATE : TN_OK; /* lwIP is global: one forwarder per process */
	tn_fwd *w = calloc(1, sizeof *w);
	if (!w)
		return TN_E_NOMEM;
	w->c = c;
	for (int i = 0; i < UDP_FLOWS; i++)
		w->udp[i].fd = -1;
	for (int i = 0; i < TCP_CONNS; i++)
		w->tcp[i].fd = -1;
	for (int i = 0; i < SYN_WAITS; i++)
		w->syn[i].fd = -1;
	for (int i = 0; i < MAPS; i++)
		w->map[i].fd = -1;
	w->next_tport = (uint16_t)(40000 + tn_lwip_rand() % 20000);
	if (!g_lwip_ready) {
		lwip_init();
		g_lwip_ready = 1;
	}
	g_fwd = w;
	ip4_addr_t a, m, gw;
	ip4_addr_set_zero(&a);
	IP4_ADDR(&m, 255, 255, 255, 255);
	ip4_addr_set_zero(&gw);
	netif_add(&w->nif, &a, &m, &gw, NULL, nif_init, ip4_input);
	netif_set_default(&w->nif);
	netif_set_up(&w->nif);
	netif_set_link_up(&w->nif);
	for (uint32_t i = 0; i < c->n_serve && w->n_listen < 8; i++) {
		if (c->serve[i].proto != TN_IPPROTO_TCP)
			continue;
		struct tcp_pcb *pcb = tcp_new();
		if (!pcb || tcp_bind(pcb, IP4_ADDR_ANY, c->serve[i].port) != ERR_OK) {
			if (pcb)
				tcp_close(pcb);
			continue;
		}
		struct tcp_pcb *l = tcp_listen_with_backlog(pcb, 4);
		if (!l)
			continue;
		tcp_arg(l, w);
		tcp_accept(l, on_accept);
		w->listen[w->n_listen++] = l;
	}
	c->fwd = w;
	c->footprint += sizeof *w;
	return TN_OK;
}

static void reset_all(tn_fwd *w)
{
	for (int i = 0; i < UDP_FLOWS; i++)
		if (w->udp[i].fd >= 0)
			udp_close(w, &w->udp[i], "closed", "node_reset", 0);
	for (int i = 0; i < TCP_CONNS; i++)
		if (w->tcp[i].used)
			conn_abort(&w->tcp[i], "node_reset", 0);
	for (int i = 0; i < SYN_WAITS; i++)
		if (w->syn[i].fd >= 0)
			syn_drop(&w->syn[i]);
	memset(w->pasv, 0, sizeof w->pasv);
}

void tn_fwd_destroy(tn_ctx *c)
{
	tn_fwd *w = c->fwd;
	if (!w)
		return;
	reset_all(w);
	for (int i = 0; i < MAPS; i++)
		if (w->map[i].used)
			map_close(&w->map[i]);
	for (uint32_t i = 0; i < w->n_listen; i++)
		tcp_close(w->listen[i]);
	for (int i = 0; i < DYN_LISTEN; i++)
		if (w->dyn[i].pcb)
			tcp_close(w->dyn[i].pcb);
	netif_remove(&w->nif);
	g_fwd = NULL;
	free(w);
	c->fwd = NULL;
}

void tn_fwd_reset(tn_ctx *c)
{
	if (c->fwd)
		reset_all(c->fwd);
}

void tn_fwd_set_addr(tn_ctx *c, uint32_t addr)
{
	tn_fwd *w = c->fwd;
	if (!w || w->addr == addr)
		return;
	reset_all(w); /* connections to the old address are gone */
	w->addr = addr;
	ip4_addr_t a;
	a.addr = htonl(addr);
	netif_set_ipaddr(&w->nif, &a);
}

int tn_fwd_input(tn_ctx *c, const uint8_t *pkt, const tn_ip_info *ip, int64_t now)
{
	tn_fwd *w = c->fwd;
	if (!w)
		return 0;
	if (ip->proto == TN_IPPROTO_UDP && map_udp_from_peer(w, ip))
		return 1;
	const tn_serve *r = rule_for(c, ip->proto, ip->dport);
	if (ip->proto == TN_IPPROTO_UDP) {
		if (r)
			udp_from_peer(w, ip, local_port(r), 0, now);
		else if (extra_udp_port_on(c, ip->dport))
			udp_from_peer(w, ip, ip->dport, 1, now); /* the same port on 127.0.0.1 */
		else
			return 0;
		return 1;
	}
	if (ip->proto != TN_IPPROTO_TCP)
		return 0;
	/* TCP: served ports, extra ports, and our own mapped connections (lwIP answers anything
	 * else with a RST; it has no listener but the served ports and the extra ports in use). */
	int syn = (ip->tcp_flags & 0x16) == 0x02;
	if (r && syn && syn_from_peer(w, pkt, ip, local_port(r), 0, now))
		return 1; /* held until the local dial finishes */
	if (!r && syn && tn_fwd_extra_wants(c, ip->src, ip->dport, now) &&
	    syn_from_peer(w, pkt, ip, ip->dport, 1, now))
		return 1;
	lwip_in(w, pkt, ip->len);
	return 1;
}

/* ---------------- extra ports: the API (dp.c, tailnet.c), dp_mu held ---------------- */

int tn_fwd_extra_wants(tn_ctx *c, uint32_t src, uint16_t port, int64_t now)
{
	return extra_port_on(c, port) || (c->fwd && pasv_offered(c->fwd, src, port, now));
}

int tn_fwd_extra_udp_wants(tn_ctx *c, uint16_t port) { return extra_udp_port_on(c, port); }

uint32_t tn_fwd_extra_active(tn_ctx *c)
{
	uint32_t n = 0;
	for (int i = 0; c->fwd && i < TCP_CONNS; i++)
		n += c->fwd->tcp[i].used && c->fwd->tcp[i].extra;
	for (int i = 0; c->fwd && i < UDP_FLOWS; i++)
		n += c->fwd->udp[i].fd >= 0 && c->fwd->udp[i].extra;
	return n;
}

void tn_fwd_refuse_syn(tn_ctx *c, const uint8_t *pkt, const tn_ip_info *ip)
{
	if (!c->fwd || ip->proto != TN_IPPROTO_TCP || ip->len < ip->hlen + 20)
		return;
	send_rst(c->fwd, ip->src, ip->sport, ip->dport, tn_be32(pkt + ip->hlen + 4));
	c->extra_refused++;
	conn_log_refused(c->fwd, ip->src, ip->dport, tn_dp_rx_path(c), "port_not_on", 0);
}

void tn_fwd_extra_changed(tn_ctx *c)
{
	tn_fwd *w = c->fwd;
	if (!w)
		return;
	if (!c->extra_on || !c->extra.ftp_port)
		memset(w->pasv, 0, sizeof w->pasv);
	for (int i = 0; i < TCP_CONNS; i++) {
		tcp_conn *k = &w->tcp[i];
		if (!k->used || !k->extra)
			continue;
		/* a passive data connection stays while the FTP helper is on */
		int keep = extra_port_on(c, k->port) || (k->data && c->extra_on && c->extra.ftp_port);
		if (!keep)
			conn_abort(k, "port_turned_off", 0);
		else if (!k->data)
			k->ftp = c->extra.ftp_port && k->port == c->extra.ftp_port;
	}
	for (int i = 0; i < UDP_FLOWS; i++)
		if (w->udp[i].fd >= 0 && w->udp[i].extra && !extra_udp_port_on(c, w->udp[i].port))
			udp_close(w, &w->udp[i], "closed", "port_turned_off", 0);
	for (int i = 0; i < SYN_WAITS; i++) {
		syn_wait *s = &w->syn[i];
		if (s->fd >= 0 && s->extra && !tn_fwd_extra_wants(c, s->rip, s->port, tn_now_ms())) {
			syn_refuse(w, s, "port_turned_off", 0);
			syn_drop(s);
		}
	}
}

int tn_fwd_has_udp_flow(tn_ctx *c, uint32_t rip, uint16_t rport, uint16_t port)
{
	tn_fwd *w = c->fwd;
	for (int i = 0; w && i < UDP_FLOWS; i++)
		if (w->udp[i].fd >= 0 && w->udp[i].rip == rip && w->udp[i].rport == rport && w->udp[i].port == port)
			return 1;
	return 0;
}

int tn_fwd_pollfds(tn_ctx *c, struct pollfd *pf, int cap)
{
	tn_fwd *w = c->fwd;
	int n = 0;
	if (!w)
		return 0;
	for (int i = 0; i < MAPS && n < cap; i++)
		if (w->map[i].used)
			pf[n++] = (struct pollfd){.fd = w->map[i].fd, .events = POLLIN};
	for (int i = 0; i < UDP_FLOWS && n < cap; i++)
		if (w->udp[i].fd >= 0)
			pf[n++] = (struct pollfd){.fd = w->udp[i].fd, .events = POLLIN};
	for (int i = 0; i < SYN_WAITS && n < cap; i++)
		if (w->syn[i].fd >= 0 && !w->syn[i].ready)
			pf[n++] = (struct pollfd){.fd = w->syn[i].fd, .events = POLLOUT};
	for (int i = 0; i < TCP_CONNS && n < cap; i++) {
		tcp_conn *k = &w->tcp[i];
		if (!k->used)
			continue;
		short ev = 0;
		if (k->rxq && !k->connecting)
			ev |= POLLOUT;
		if (!k->connecting && !k->local_eof && k->pcb && tcp_sndbuf(k->pcb) > 0)
			ev |= POLLIN;
		/* Nothing wanted: not polled at all. poll reports a hang-up or an error even with no
		 * events asked for, and one that nothing here acts on returns poll at once on every
		 * pass. The tick still runs tcp_from_local for it. */
		if (!ev)
			continue;
		pf[n++] = (struct pollfd){.fd = k->fd, .events = ev};
	}
	return n;
}

void tn_fwd_io(tn_ctx *c, int fd, short revents, int64_t now)
{
	tn_fwd *w = c->fwd;
	if (!w)
		return;
	for (int i = 0; i < MAPS; i++) {
		dial_map *m = &w->map[i];
		if (!m->used || m->fd != fd)
			continue;
		if (m->proto == TN_IPPROTO_TCP)
			map_accept(w, m);
		else
			map_udp_from_app(w, m);
		return;
	}
	for (int i = 0; i < UDP_FLOWS; i++)
		if (w->udp[i].fd == fd) {
			udp_from_local(w, &w->udp[i], now);
			return;
		}
	for (int i = 0; i < SYN_WAITS; i++) {
		syn_wait *s = &w->syn[i];
		if (s->fd != fd || s->ready)
			continue;
		if (revents & (POLLOUT | POLLERR | POLLHUP | POLLNVAL)) {
			s->err = revents & POLLNVAL ? 0 : tn_sock_error(fd);
			syn_dialed(w, s, !(revents & POLLNVAL) && s->err == 0);
		}
		return;
	}
	for (int i = 0; i < TCP_CONNS; i++) {
		tcp_conn *k = &w->tcp[i];
		if (!k->used || k->fd != fd)
			continue;
		if (tn_fwd_local_broken(revents, k->rxq != NULL)) {
			conn_abort(k, "local_socket_broken", 0);
			return;
		}
		if (revents & POLLOUT)
			flush_rx(k);
		if (k->used && (revents & (POLLIN | POLLHUP | POLLERR)))
			tcp_from_local(w, k);
		if (k->used && k->remote_eof && k->local_eof && !k->rxq)
			conn_close(k);
		return;
	}
}

/* When an extra port's connection last moved a byte. An FTP control connection is quiet while
 * its file goes over a passive data connection, however long that takes: it counts as busy while
 * a data connection from the same peer moves bytes (a server drops the transfer with it). */
static int64_t conn_last(const tn_fwd *w, const tcp_conn *k)
{
	int64_t last = k->last;
	for (int i = 0; k->ftp && i < TCP_CONNS; i++) {
		const tcp_conn *d = &w->tcp[i];
		if (d->used && d->data && d->rip == k->rip && d->last > last)
			last = d->last;
	}
	return last;
}

void tn_fwd_tick(tn_ctx *c, int64_t now)
{
	tn_fwd *w = c->fwd;
	if (!w)
		return;
	sys_check_timeouts();
	if (w->log_skipped && tn_now_ms() - w->log_win >= 1000)
		conn_log_flush(w, tn_now_ms());
	for (int i = 0; i < UDP_FLOWS; i++)
		if (w->udp[i].fd >= 0 && now - w->udp[i].last > UDP_IDLE_MS)
			udp_close(w, &w->udp[i], "closed", "idle", 0);
	for (int i = 0; i < SYN_WAITS; i++) {
		syn_wait *s = &w->syn[i];
		if (s->fd >= 0 && !s->ready && now - s->started > LOCAL_CONNECT_MS) {
			s->err = -1;
			syn_dialed(w, s, 0);
		} else if (s->fd >= 0 && s->ready && now - s->started > 2 * LOCAL_CONNECT_MS) {
			char who[64], ps[24];
			conn_logf(w, "conn %s: no handshake (the peer never answered our SYN-ACK), path %s",
				  conn_who(who, "tcp", 0, s->rip, s->port), path_str(s->path, ps));
			syn_drop(s); /* the handshake never completed in lwIP */
		}
	}
	for (int i = 0; i < TCP_CONNS; i++) {
		tcp_conn *k = &w->tcp[i];
		if (k->used && k->connecting && now - k->started > DIAL_MS)
			conn_abort(k, "dial_timeout", 0); /* the peer never answered: the app sees its socket close */
		else if (k->used && k->extra && now - conn_last(w, k) > extra_idle_ms(c))
			conn_abort(k, "idle", 0); /* an extra port's connection idle too long: reset both ways */
		else if (k->used && !k->connecting && k->pcb)
			tcp_from_local(w, k); /* lwIP may have freed send buffer since */
	}
	/* Extra ports' listeners: closed once nothing has used them for DYN_IDLE_MS. */
	for (int i = 0; i < DYN_LISTEN; i++) {
		if (!w->dyn[i].pcb)
			continue;
		int used = 0;
		for (int j = 0; j < SYN_WAITS && !used; j++)
			used = w->syn[j].fd >= 0 && w->syn[j].extra && w->syn[j].port == w->dyn[i].port;
		for (int j = 0; j < TCP_CONNS && !used; j++)
			used = w->tcp[j].used && w->tcp[j].extra && w->tcp[j].port == w->dyn[i].port;
		if (used) {
			w->dyn[i].idle_since = 0;
		} else if (!w->dyn[i].idle_since) {
			w->dyn[i].idle_since = now ? now : 1;
		} else if (now - w->dyn[i].idle_since > DYN_IDLE_MS) {
			tcp_close(w->dyn[i].pcb);
			w->dyn[i].pcb = NULL;
		}
	}
}

int tn_fwd_sleep_ms(tn_ctx *c)
{
	if (!c->fwd)
		return -1;
	u32_t t = sys_timeouts_sleeptime();
	return t == SYS_TIMEOUTS_SLEEPTIME_INFINITE ? -1 : (int)t;
}

void tn_fwd_stats(tn_ctx *c, uint32_t *udp_flows, uint32_t *tcp_conns)
{
	tn_fwd *w = c->fwd;
	*udp_flows = *tcp_conns = 0;
	for (int i = 0; w && i < UDP_FLOWS; i++)
		*udp_flows += w->udp[i].fd >= 0;
	for (int i = 0; w && i < MAPS; i++)
		*udp_flows += w->map[i].used && w->map[i].proto == TN_IPPROTO_UDP && w->map[i].app_port;
	for (int i = 0; w && i < TCP_CONNS; i++)
		*tcp_conns += (uint32_t)w->tcp[i].used;
}

/* dp_mu held. */
int tn_fwd_map(tn_ctx *c, uint8_t proto, uint32_t rip, uint16_t rport, uint16_t want, uint16_t *lport)
{
	tn_fwd *w = c->fwd;
	if (!w)
		return TN_E_STATE;
	if (proto != TN_IPPROTO_TCP && proto != TN_IPPROTO_UDP)
		return TN_E_ARG;
	for (int i = 0; i < MAPS; i++) {
		dial_map *m = &w->map[i];
		if (m->used && m->proto == proto && m->rip == rip && m->rport == rport && (!want || m->lport == want)) {
			*lport = m->lport; /* already mapped */
			return TN_OK;
		}
	}
	dial_map *m = NULL;
	for (int i = 0; i < MAPS && !m; i++)
		if (!w->map[i].used)
			m = &w->map[i];
	if (!m)
		return TN_E_TOOBIG;
	int fd = tn_sock_open(proto == TN_IPPROTO_TCP ? SOCK_STREAM : SOCK_DGRAM);
	if (fd < 0)
		return TN_E_IO;
	if (tn_sock_bind(fd, LOOPBACK, want) != 0 || (proto == TN_IPPROTO_TCP && tn_sock_listen(fd) != 0)) {
		tn_sock_close(fd);
		return TN_E_IO;
	}
	tn_sock_nonblock(fd);
	memset(m, 0, sizeof *m);
	m->used = 1;
	m->proto = proto;
	m->fd = fd;
	m->lport = tn_sock_local_port(fd);
	m->rip = rip;
	m->rport = rport;
	if (proto == TN_IPPROTO_UDP) {
		m->tport = w->next_tport++;
		if (w->next_tport < 40000)
			w->next_tport = 40000;
	}
	*lport = m->lport;
	return TN_OK;
}

void tn_fwd_unmap(tn_ctx *c, uint8_t proto, uint16_t lport)
{
	tn_fwd *w = c->fwd;
	for (int i = 0; w && i < MAPS; i++)
		if (w->map[i].used && (!proto || (w->map[i].proto == proto && w->map[i].lport == lport)))
			map_close(&w->map[i]);
}

/* A UDP datagram from the peer address and port one of our UDP maps sends to, to that map's own
 * tailnet port: a reply on a flow this node opened through tn_map. */
int tn_fwd_udp_mapped(tn_ctx *c, const tn_ip_info *ip)
{
	tn_fwd *w = c->fwd;
	for (int i = 0; w && ip->proto == TN_IPPROTO_UDP && i < MAPS; i++) {
		dial_map *m = &w->map[i];
		if (m->used && m->proto == TN_IPPROTO_UDP && m->tport == ip->dport && m->rip == ip->src &&
		    m->rport == ip->sport)
			return 1;
	}
	return 0;
}

/* Is this an inbound packet a client node expects (a reply on one of its mapped
 * connections or flows)? Used when the node serves nothing. */
int tn_fwd_expects(tn_ctx *c, const tn_ip_info *ip)
{
	tn_fwd *w = c->fwd;
	if (!w)
		return 0;
	if (ip->proto == TN_IPPROTO_TCP)
		return 1; /* lwIP: our connections, or a RST for anything else */
	return tn_fwd_udp_mapped(c, ip);
}

/* A serving node's mapped (dialed-out) TCP connection: is this segment for a connection lwIP
 * already has, by its four-tuple (the peer's address and port, our tailnet address and port)?
 * Only connections this node opened or accepted have a pcb, so a match is a reply, never a new
 * flow; a listener is never matched. Without this a node that serves ports drops the replies
 * to its own tn_map connections (their port is not a served one). */
int tn_fwd_tcp_known(tn_ctx *c, const tn_ip_info *ip)
{
	tn_fwd *w = c->fwd;
	struct tcp_pcb *lists[2];
	if (!w || ip->proto != TN_IPPROTO_TCP || ip->dst != w->addr)
		return 0;
	lists[0] = tcp_active_pcbs;
	lists[1] = tcp_tw_pcbs;
	for (int l = 0; l < 2; l++)
		for (struct tcp_pcb *p = lists[l]; p; p = p->next)
			if (p->remote_port == ip->sport && p->local_port == ip->dport &&
			    ip4_addr_get_u32(ip_2_ip4(&p->remote_ip)) == htonl(ip->src) &&
			    ip4_addr_get_u32(ip_2_ip4(&p->local_ip)) == htonl(ip->dst))
				return 1;
	return 0;
}
