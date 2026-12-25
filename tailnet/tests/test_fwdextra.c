/* Extra TCP ports (tn_set_extra_ports): a listed port and "all" are forwarded to the same port on
 * 127.0.0.1 (then the LAN address), everything else is refused; the same gate as a served port
 * (the tailnet filter AND the peer list); the cap on connections at once; the idle timeout; the
 * FTP helper's passive reply rewrite. Single-threaded like test_fwdserve: the node is created,
 * never started; the test drives the forwarder by hand and plays the peer. */
#include <signal.h>

#include "tn.h"
#include "tt.h"

#include "lwip/priv/tcp_priv.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

#define SELF 0x64400001u /* 100.64.0.1 */
#define PEER 0x64400002u /* 100.64.0.2 */
#define OTHER 0x64400003u

static char g_dir[64];
static const tn_serve SERVE[] = {{6, 9120, 0, 0}, {17, 9296, 0, 0}};

/* A serving node (like the PS5 helper's) whose tailnet filter lets every tailnet address reach
 * ports lo..hi on us. */
static tn_ctx *node(uint16_t lo, uint16_t hi)
{
	snprintf(g_dir, sizeof g_dir, "/tmp/tn-fwdextra-XXXXXX");
	CHECK(mkdtemp(g_dir) != NULL);
	tn_config cfg;
	memset(&cfg, 0, sizeof cfg);
	cfg.state_dir = g_dir;
	cfg.control_url = "http://127.0.0.1:9";
	cfg.hostname = "fwdextra-test";
	cfg.serve = SERVE;
	cfg.n_serve = 2;
	tn_ctx *c = NULL;
	CHECK(tn_create(&cfg, &c) == TN_OK);
	if (!c)
		return NULL;
	tn_fwd_set_addr(c, SELF);
	tn_filter_rule r;
	memset(&r, 0, sizeof r);
	r.n_src = 1;
	r.src[0] = (tn_range4){0x64400000u, 0x647fffffu};
	r.n_dst = 1;
	r.dst[0].ip = (tn_range4){SELF, SELF};
	r.dst[0].port_lo = lo;
	r.dst[0].port_hi = hi;
	tn_test_set_filter(c, &r, 1, SELF);
	return c;
}

static void node_done(tn_ctx *c)
{
	tn_destroy(c);
	char cmd[96];
	snprintf(cmd, sizeof cmd, "rm -rf %s", g_dir);
	CHECK(system(cmd) == 0);
}

/* A listener on `ip` (host order), any port. */
static int listener_on(uint32_t ip, uint16_t *port)
{
	int fd = socket(AF_INET, SOCK_STREAM, 0);
	int one = 1;
	setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
	struct sockaddr_in a;
	memset(&a, 0, sizeof a);
	a.sin_family = AF_INET;
	a.sin_addr.s_addr = htonl(ip);
	a.sin_port = htons(*port);
	CHECK(bind(fd, (struct sockaddr *)&a, sizeof a) == 0);
	CHECK(listen(fd, 8) == 0);
	socklen_t l = sizeof a;
	CHECK(getsockname(fd, (struct sockaddr *)&a, &l) == 0);
	*port = ntohs(a.sin_port);
	return fd;
}

static int listener(uint16_t *port)
{
	*port = 0;
	return listener_on(INADDR_LOOPBACK, port);
}

/* A port nothing listens on (bound, then closed). */
static uint16_t closed_port(void)
{
	uint16_t p = 0;
	close(listener(&p));
	return p;
}

static size_t tcp_pkt(uint8_t *pkt, uint32_t src, uint16_t sport, uint16_t dport, uint32_t seq, uint32_t ack,
		      uint8_t flags, const char *data)
{
	size_t dl = data ? strlen(data) : 0, n = 40 + dl;
	memset(pkt, 0, n);
	pkt[0] = 0x45;
	tn_put_be16(pkt + 2, (uint16_t)n);
	pkt[8] = 64;
	pkt[9] = TN_IPPROTO_TCP;
	tn_put_be32(pkt + 12, src);
	tn_put_be32(pkt + 16, SELF);
	tn_put_be16(pkt + 10, tn_ip_csum(pkt, 20));
	uint8_t *h = pkt + 20;
	tn_put_be16(h, sport);
	tn_put_be16(h + 2, dport);
	tn_put_be32(h + 4, seq);
	tn_put_be32(h + 8, ack);
	h[12] = 5 << 4;
	h[13] = flags;
	tn_put_be16(h + 14, 65535);
	if (dl)
		memcpy(h + 20, data, dl);
	tn_put_be16(h + 16, tn_l4_csum(src, SELF, TN_IPPROTO_TCP, h, 20 + dl));
	return n;
}

static tn_ip_info info(uint8_t proto, uint32_t src, uint16_t sport, uint16_t dport, uint8_t tcp_flags)
{
	tn_ip_info ip;
	memset(&ip, 0, sizeof ip);
	ip.proto = proto;
	ip.src = src;
	ip.sport = sport;
	ip.dst = SELF;
	ip.dport = dport;
	ip.tcp_flags = tcp_flags;
	return ip;
}

/* What the data plane does with a packet: the gate first, then the forwarder. 1 = let in. */
static int deliver(tn_ctx *c, const uint8_t *pkt, size_t n)
{
	tn_ip_info ip;
	CHECK(tn_ip_parse(pkt, n, &ip) == 0);
	if (!tn_dp_inbound_ok(c, &ip)) {
		if (tn_dp_refuses(c, &ip))
			tn_fwd_refuse_syn(c, pkt, &ip);
		return 0;
	}
	tn_fwd_input(c, pkt, &ip, tn_now_ms());
	return 1;
}

static void pump(tn_ctx *c, int ms)
{
	for (int t = 0; t < ms; t += 10) {
		struct pollfd pf[96];
		int n = tn_fwd_pollfds(c, pf, 96);
		if (n > 0 && poll(pf, (nfds_t)n, 10) > 0) {
			for (int i = 0; i < n; i++)
				if (pf[i].revents)
					tn_fwd_io(c, pf[i].fd, pf[i].revents, tn_now_ms());
		} else if (n == 0) {
			usleep(10000);
		}
		tn_fwd_tick(c, tn_now_ms());
	}
}

static int accept_within(int lfd, int ms)
{
	struct pollfd p = {.fd = lfd, .events = POLLIN};
	if (poll(&p, 1, ms) != 1)
		return -1;
	return accept(lfd, NULL, NULL);
}

static size_t read_all(int fd, char *out, size_t cap, int ms)
{
	size_t got = 0;
	fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
	for (int t = 0; t < ms && got + 1 < cap; t += 10) {
		struct pollfd p = {.fd = fd, .events = POLLIN};
		if (poll(&p, 1, 10) != 1)
			continue;
		ssize_t n = read(fd, out + got, cap - 1 - got);
		if (n <= 0)
			break;
		got += (size_t)n;
	}
	out[got] = 0;
	return got;
}

static struct tcp_pcb *pcb_for(uint16_t rport)
{
	for (struct tcp_pcb *p = tcp_active_pcbs; p; p = p->next)
		if (p->remote_port == rport)
			return p;
	return NULL;
}

static tn_extra_stats stats(tn_ctx *c)
{
	tn_extra_stats s;
	tn_get_extra_stats(c, &s);
	return s;
}

static tn_extra_ports listed(uint16_t port)
{
	tn_extra_ports x;
	memset(&x, 0, sizeof x);
	x.n_ranges = 1;
	x.ranges[0] = (tn_port_range){port, port};
	return x;
}

/* The peer opens `dport` from `sport` and sends `hello`; returns the local server's side of the
 * connection (-1 if it never came), with what it read in got. */
static int open_and_send(tn_ctx *c, int lfd, uint32_t src, uint16_t sport, uint16_t dport, const char *hello,
			 char *got, size_t cap)
{
	uint8_t pkt[256];
	got[0] = 0;
	if (!deliver(c, pkt, tcp_pkt(pkt, src, sport, dport, 1000, 0, 0x02, NULL)))
		return -1;
	struct tcp_pcb *p = NULL;
	for (int i = 0; i < 100 && !(p = pcb_for(sport)); i++)
		pump(c, 10);
	if (!p)
		return -1;
	int fd = accept_within(lfd, 1000);
	if (fd < 0)
		return -1;
	deliver(c, pkt, tcp_pkt(pkt, src, sport, dport, 1001, p->snd_nxt, 0x18, hello));
	pump(c, 50);
	read_all(fd, got, cap, 300);
	return fd;
}

/* A listed port is forwarded to the same port on 127.0.0.1; a port not listed is refused with a
 * RST (counted), never dialed; the served ports keep their own rules. */
static void test_listed_port_forwarded_others_refused(void)
{
	uint16_t port = 0, other = closed_port();
	int lfd = listener(&port);
	tn_ctx *c = node(1, 65535);
	if (!c)
		return;
	tn_ip_info ip = info(TN_IPPROTO_TCP, PEER, 40000, port, 0x02);
	CHECK(tn_dp_inbound_ok(c, &ip) == 0); /* off: not let in, and dropped (no RST) as before */
	CHECK(tn_dp_refuses(c, &ip) == 0);
	tn_extra_ports x = listed(port);
	CHECK(tn_set_extra_ports(c, &x) == TN_OK);
	CHECK(tn_dp_inbound_ok(c, &ip) == 1);
	char got[64];
	int fd = open_and_send(c, lfd, PEER, 40000, port, "hello", got, sizeof got);
	CHECK(fd >= 0);
	CHECK(strcmp(got, "hello") == 0);
	CHECK(stats(c).active == 1 && stats(c).total == 1 && stats(c).refused == 0);
	/* another port: refused with a RST, nothing dialed, nothing listening in lwIP */
	ip = info(TN_IPPROTO_TCP, PEER, 40001, other, 0x02);
	CHECK(tn_dp_inbound_ok(c, &ip) == 0);
	CHECK(tn_dp_refuses(c, &ip) == 1);
	uint8_t pkt[64];
	CHECK(deliver(c, pkt, tcp_pkt(pkt, PEER, 40001, other, 5000, 0, 0x02, NULL)) == 0);
	CHECK(stats(c).refused == 1);
	CHECK(pcb_for(40001) == NULL);
	/* a served port is still the served port's */
	ip = info(TN_IPPROTO_TCP, PEER, 40002, 9120, 0x02);
	CHECK(tn_dp_inbound_ok(c, &ip) == 1);
	/* UDP to the listed port is let in too (test_udp_listed_port); to another port: dropped */
	ip = info(TN_IPPROTO_UDP, PEER, 40003, port, 0);
	CHECK(tn_dp_inbound_ok(c, &ip) == 1);
	ip = info(TN_IPPROTO_UDP, PEER, 40003, other, 0);
	CHECK(tn_dp_inbound_ok(c, &ip) == 0 && tn_dp_refuses(c, &ip) == 0);
	/* the connection keeps probing a peer that went away (keepalives) */
	struct tcp_pcb *kp = pcb_for(40000);
	CHECK(kp && ip_get_option(kp, SOF_KEEPALIVE) && kp->keep_idle == 60000 && kp->keep_intvl == 10000 &&
	      kp->keep_cnt == 6);
	/* off again: the open connection is reset, the port refused */
	CHECK(tn_set_extra_ports(c, NULL) == TN_OK);
	CHECK(stats(c).active == 0);
	ip = info(TN_IPPROTO_TCP, PEER, 40004, port, 0x02);
	CHECK(tn_dp_inbound_ok(c, &ip) == 0 && tn_dp_refuses(c, &ip) == 0);
	if (fd >= 0)
		close(fd);
	close(lfd);
	node_done(c);
}

/* "All TCP ports": any port is forwarded, but never a reserved one; a port with nothing listening
 * on 127.0.0.1 (nor on the LAN address) is refused and counted. Ranges work too. */
static void test_all_ports_and_reserved(void)
{
	uint16_t port = 0, dead = closed_port();
	int lfd = listener(&port);
	tn_ctx *c = node(1, 65535);
	if (!c)
		return;
	tn_extra_ports x;
	memset(&x, 0, sizeof x);
	x.all = 1;
	x.n_reserved = 1;
	x.reserved[0] = 9181;
	CHECK(tn_set_extra_ports(c, &x) == TN_OK);
	char got[64];
	int fd = open_and_send(c, lfd, PEER, 41000, port, "any", got, sizeof got);
	CHECK(fd >= 0 && strcmp(got, "any") == 0);
	tn_ip_info ip = info(TN_IPPROTO_TCP, PEER, 41001, 9181, 0x02);
	CHECK(tn_dp_inbound_ok(c, &ip) == 0); /* reserved: refused */
	CHECK(tn_dp_refuses(c, &ip) == 1);
	ip = info(TN_IPPROTO_UDP, PEER, 41001, port, 0);
	CHECK(tn_dp_inbound_ok(c, &ip) == 0); /* "All TCP ports" is TCP only */
	/* nothing listening: the dial fails, the peer gets a RST, counted */
	uint8_t pkt[64];
	uint64_t before = stats(c).refused;
	CHECK(deliver(c, pkt, tcp_pkt(pkt, PEER, 41002, dead, 7000, 0, 0x02, NULL)) == 1);
	pump(c, 300);
	CHECK(pcb_for(41002) == NULL);
	CHECK(stats(c).refused == before + 1);
	/* a range */
	memset(&x, 0, sizeof x);
	x.n_ranges = 1;
	x.ranges[0] = (tn_port_range){(uint16_t)(port - 1), (uint16_t)(port + 1)};
	CHECK(tn_set_extra_ports(c, &x) == TN_OK);
	CHECK(stats(c).active == 1); /* still on: kept */
	ip = info(TN_IPPROTO_TCP, PEER, 41003, port + 1, 0x02);
	CHECK(tn_dp_inbound_ok(c, &ip) == 1);
	ip = info(TN_IPPROTO_TCP, PEER, 41003, port + 2, 0x02);
	CHECK(tn_dp_inbound_ok(c, &ip) == 0);
	/* bad settings */
	x.ranges[0] = (tn_port_range){10, 9};
	CHECK(tn_set_extra_ports(c, &x) == TN_E_ARG);
	x.ranges[0] = (tn_port_range){0, 9};
	CHECK(tn_set_extra_ports(c, &x) == TN_E_ARG);
	if (fd >= 0)
		close(fd);
	close(lfd);
	node_done(c);
}

/* The gate is the served ports' own: the tailnet filter must allow the port, and the app's peer
 * list must have the peer (a refusal by the list is noted for "tried to reach this PS5"). Anyone
 * the gate turns away is dropped, never answered. Ping (ICMP echo) is answered for the same
 * peers. */
static void test_acl_and_device_gate(void)
{
	uint16_t port = 0;
	int lfd = listener(&port);
	tn_ctx *c = node(port, port); /* the filter allows only this port */
	if (!c)
		return;
	tn_extra_ports x;
	memset(&x, 0, sizeof x);
	x.all = 1;
	CHECK(tn_set_extra_ports(c, &x) == TN_OK);
	tn_ip_info ip = info(TN_IPPROTO_TCP, PEER, 42000, port, 0x02);
	CHECK(tn_dp_inbound_ok(c, &ip) == 1);
	ip = info(TN_IPPROTO_TCP, PEER, 42000, (uint16_t)(port + 1), 0x02); /* the filter says no */
	CHECK(tn_dp_inbound_ok(c, &ip) == 0 && tn_dp_refuses(c, &ip) == 0);
	uint32_t only = OTHER;
	CHECK(tn_set_peer_allow(c, &only, 1) == TN_OK); /* PEER is not on the list now */
	ip = info(TN_IPPROTO_TCP, PEER, 42001, port, 0x02);
	CHECK(tn_dp_inbound_ok(c, &ip) == 0 && tn_dp_refuses(c, &ip) == 0);
	tn_denied den[TN_DENIED_MAX];
	int nd = tn_peer_denied(c, den, TN_DENIED_MAX);
	CHECK(nd == 1 && den[0].ip == PEER && den[0].port == port);
	ip = info(TN_IPPROTO_ICMP, PEER, 0, 0, 0);
	ip.icmp_type = 8;
	CHECK(tn_dp_inbound_ok(c, &ip) == 0); /* not on the list: no ping either */
	ip.src = OTHER;
	CHECK(tn_dp_inbound_ok(c, &ip) == 1); /* on it: answered */
	ip = info(TN_IPPROTO_TCP, OTHER, 42002, port, 0x02);
	CHECK(tn_dp_inbound_ok(c, &ip) == 1);
	CHECK(tn_set_peer_allow(c, NULL, 0) == TN_OK); /* nobody */
	CHECK(tn_dp_inbound_ok(c, &ip) == 0 && tn_dp_refuses(c, &ip) == 0);
	close(lfd);
	node_done(c);
}

/* At most max_conns at once: one more is refused with a RST and counted. */
static void test_cap(void)
{
	uint16_t port = 0;
	int lfd = listener(&port);
	tn_ctx *c = node(1, 65535);
	if (!c)
		return;
	tn_extra_ports x = listed(port);
	x.max_conns = 1;
	CHECK(tn_set_extra_ports(c, &x) == TN_OK);
	char got[64];
	int fd = open_and_send(c, lfd, PEER, 43000, port, "one", got, sizeof got);
	CHECK(fd >= 0 && strcmp(got, "one") == 0);
	uint8_t pkt[64];
	CHECK(deliver(c, pkt, tcp_pkt(pkt, PEER, 43001, port, 9000, 0, 0x02, NULL)) == 1);
	pump(c, 50);
	CHECK(pcb_for(43001) == NULL);
	CHECK(accept_within(lfd, 100) < 0); /* never dialed */
	CHECK(stats(c).active == 1 && stats(c).refused == 1);
	x.max_conns = TN_EXTRA_CONNS_MAX + 1;
	CHECK(tn_set_extra_ports(c, &x) == TN_E_ARG);
	if (fd >= 0)
		close(fd);
	close(lfd);
	node_done(c);
}

/* A connection with no byte either way for idle_ms is reset: the local server sees it go. */
static void test_idle_timeout(void)
{
	uint16_t port = 0;
	int lfd = listener(&port);
	tn_ctx *c = node(1, 65535);
	if (!c)
		return;
	tn_extra_ports x = listed(port);
	/* Long enough that a slow computer still sees the connection open (300 ms was not). */
	x.idle_ms = 2000;
	CHECK(tn_set_extra_ports(c, &x) == TN_OK);
	char got[64];
	int fd = open_and_send(c, lfd, PEER, 44000, port, "hi", got, sizeof got);
	CHECK(fd >= 0 && strcmp(got, "hi") == 0);
	CHECK(stats(c).active == 1);
	for (int i = 0; i < 100 && stats(c).active; i++)
		pump(c, 100);
	CHECK(stats(c).active == 0);
	CHECK(pcb_for(44000) == NULL);
	if (fd >= 0) {
		char b[8];
		CHECK(read(fd, b, sizeof b) <= 0); /* closed or reset */
		close(fd);
	}
	close(lfd);
	node_done(c);
}

/* A service bound only to the LAN address: 127.0.0.1 refuses, the LAN address answers. */
static void test_lan_fallback(void)
{
	uint32_t ips[4];
	if (tn_os_local_ipv4(ips, 4) <= 0) {
		fprintf(stderr, "  (no LAN address here: LAN fallback not tested)\n");
		return;
	}
	uint16_t port = closed_port();
	int lfd = listener_on(ips[0], &port);
	/* Some machines' network filters accept a connect to their own LAN address without ever
	 * handing it to the listener: nothing to test the forwarder against there. */
	int probe = socket(AF_INET, SOCK_STREAM, 0), ok = 0;
	struct sockaddr_in a;
	memset(&a, 0, sizeof a);
	a.sin_family = AF_INET;
	a.sin_addr.s_addr = htonl(ips[0]);
	a.sin_port = htons(port);
	if (connect(probe, (struct sockaddr *)&a, sizeof a) == 0) {
		int fd = accept_within(lfd, 500);
		ok = fd >= 0;
		if (fd >= 0)
			close(fd);
	}
	close(probe);
	if (!ok) {
		fprintf(stderr, "  (this machine does not accept connections to its own LAN address: LAN fallback not tested)\n");
		close(lfd);
		return;
	}
	tn_ctx *c = node(1, 65535);
	if (!c)
		return;
	tn_extra_ports x = listed(port);
	CHECK(tn_set_extra_ports(c, &x) == TN_OK);
	char got[64];
	int fd = open_and_send(c, lfd, PEER, 45000, port, "lan", got, sizeof got);
	CHECK(fd >= 0 && strcmp(got, "lan") == 0);
	if (fd >= 0)
		close(fd);
	close(lfd);
	node_done(c);
}

static void test_pasv_line(void)
{
	char out[256];
	uint16_t port = 1;
	const char *l = "227 Entering Passive Mode (127,0,0,1,195,80).\r\n";
	size_t n = tn_ftp_pasv_line(l, strlen(l), SELF, out, sizeof out, &port);
	out[n] = 0;
	CHECK(strcmp(out, "227 Entering Passive Mode (100,64,0,1,195,80).\r\n") == 0);
	CHECK(port == 195 * 256 + 80);
	l = "227 Entering Passive Mode 192,168,1,9,4,1\r\n"; /* no brackets */
	n = tn_ftp_pasv_line(l, strlen(l), SELF, out, sizeof out, &port);
	out[n] = 0;
	CHECK(strcmp(out, "227 Entering Passive Mode 100,64,0,1,4,1\r\n") == 0 && port == 1025);
	l = "229 Entering Extended Passive Mode (|||50123|)\r\n";
	n = tn_ftp_pasv_line(l, strlen(l), SELF, out, sizeof out, &port);
	CHECK(n == strlen(l) && !memcmp(out, l, n) && port == 50123);
	const char *same[] = {"200 OK\r\n", "227 garbage\r\n", "227 (1,2,3,4,5)\r\n", "227 (1,2,3,4,0,0)\r\n",
			      "229 (|||0|)\r\n", "229 (||x|5|)\r\n", "2"};
	for (size_t i = 0; i < sizeof same / sizeof same[0]; i++) {
		n = tn_ftp_pasv_line(same[i], strlen(same[i]), SELF, out, sizeof out, &port);
		CHECK(n == strlen(same[i]) && !memcmp(out, same[i], n) && port == 0);
	}
	/* no room for the longer address: as it was, the port still found */
	l = "227 (0,0,0,0,1,2)\r\n";
	n = tn_ftp_pasv_line(l, strlen(l), 0xffffffffu, out, strlen(l) + 3, &port);
	CHECK(n == strlen(l) && !memcmp(out, l, n) && port == 258);
}

/* Bytes lwIP holds for the peer on pcb p (sent, not yet acked), NUL-terminated. */
static size_t sent_to_peer(struct tcp_pcb *p, char *out, size_t cap)
{
	size_t n = 0;
	for (struct tcp_seg *s = p->unacked; s; s = s->next) {
		size_t len = s->len < cap - 1 - n ? s->len : cap - 1 - n;
		pbuf_copy_partial(s->p, out + n, (u16_t)len, (u16_t)(s->p->tot_len - s->len));
		n += len;
	}
	for (struct tcp_seg *s = p->unsent; s; s = s->next) {
		size_t len = s->len < cap - 1 - n ? s->len : cap - 1 - n;
		pbuf_copy_partial(s->p, out + n, (u16_t)len, (u16_t)(s->p->tot_len - s->len));
		n += len;
	}
	out[n] = 0;
	return n;
}

/* The FTP helper: the server's passive reply, written in two pieces, reaches the peer with our
 * tailnet address, and the passive port is let in for that peer only, for one connection. */
static void test_ftp_helper(void)
{
	uint16_t port = 0, data_port = 0;
	int lfd = listener(&port);
	int dfd = listener(&data_port);
	tn_ctx *c = node(1, 65535);
	if (!c)
		return;
	tn_extra_ports x;
	memset(&x, 0, sizeof x);
	x.ftp_port = port; /* on by itself: no list needed */
	CHECK(tn_set_extra_ports(c, &x) == TN_OK);
	char got[64];
	int fd = open_and_send(c, lfd, PEER, 46000, port, "PASV\r\n", got, sizeof got);
	CHECK(fd >= 0 && strcmp(got, "PASV\r\n") == 0);
	tn_ip_info ip = info(TN_IPPROTO_TCP, PEER, 46001, data_port, 0x02);
	CHECK(tn_dp_inbound_ok(c, &ip) == 0); /* not offered yet */
	char reply[96];
	snprintf(reply, sizeof reply, "227 Entering Passive Mode (127,0,0,1,%u,%u).\r\n", data_port >> 8, data_port & 255);
	char want[96];
	snprintf(want, sizeof want, "220 hi\r\n227 Entering Passive Mode (100,64,0,1,%u,%u).\r\n", data_port >> 8,
		 data_port & 255);
	if (fd >= 0) {
		CHECK(write(fd, "220 hi\r\n227 Entering Pa", 23) == 23); /* the line split across reads */
		pump(c, 60);
		CHECK(write(fd, reply + 15, strlen(reply) - 15) == (ssize_t)(strlen(reply) - 15));
		pump(c, 60);
	}
	struct tcp_pcb *p = pcb_for(46000);
	char sent[256] = "";
	if (p)
		sent_to_peer(p, sent, sizeof sent);
	CHECK(strcmp(sent, want) == 0);
	if (strcmp(sent, want) != 0)
		fprintf(stderr, "  sent [%s]\n  want [%s]\n", sent, want);
	CHECK(tn_dp_inbound_ok(c, &ip) == 1); /* offered to PEER */
	ip.src = OTHER;
	CHECK(tn_dp_inbound_ok(c, &ip) == 0); /* not to anyone else */
	int dconn = open_and_send(c, dfd, PEER, 46001, data_port, "data", got, sizeof got);
	CHECK(dconn >= 0 && strcmp(got, "data") == 0);
	ip = info(TN_IPPROTO_TCP, PEER, 46002, data_port, 0x02);
	CHECK(tn_dp_inbound_ok(c, &ip) == 0); /* one connection per offer */
	CHECK(stats(c).active == 2 && stats(c).total == 2);
	/* a passive reply naming a privileged port lets nothing in */
	if (fd >= 0) {
		const char *low = "227 Entering Passive Mode (127,0,0,1,0,22).\r\n";
		CHECK(write(fd, low, strlen(low)) == (ssize_t)strlen(low));
		pump(c, 60);
	}
	ip = info(TN_IPPROTO_TCP, PEER, 46003, 22, 0x02);
	CHECK(tn_dp_inbound_ok(c, &ip) == 0);
	if (dconn >= 0)
		close(dconn);
	if (fd >= 0)
		close(fd);
	close(dfd);
	close(lfd);
	node_done(c);
}

/* A UDP socket on 127.0.0.1, any port. */
static int udp_on(uint16_t *port)
{
	int fd = socket(AF_INET, SOCK_DGRAM, 0);
	struct sockaddr_in a;
	memset(&a, 0, sizeof a);
	a.sin_family = AF_INET;
	a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
	a.sin_port = htons(*port);
	CHECK(bind(fd, (struct sockaddr *)&a, sizeof a) == 0);
	socklen_t l = sizeof a;
	CHECK(getsockname(fd, (struct sockaddr *)&a, &l) == 0);
	*port = ntohs(a.sin_port);
	return fd;
}

/* The peer's datagram to `dport`, through the gate and the forwarder at time `now`. 1 = let in. */
static int udp_deliver(tn_ctx *c, uint32_t src, uint16_t sport, uint16_t dport, const char *data, int64_t now)
{
	uint8_t pkt[256];
	size_t n = tn_ip_build_udp(pkt, sizeof pkt, (tn_ep4){.ip = src, .port = sport}, (tn_ep4){.ip = SELF, .port = dport},
				   (const uint8_t *)data, strlen(data));
	CHECK(n > 0);
	tn_ip_info ip;
	CHECK(tn_ip_parse(pkt, n, &ip) == 0);
	if (!tn_dp_inbound_ok(c, &ip))
		return 0;
	tn_fwd_input(c, pkt, &ip, now);
	return 1;
}

static uint32_t udp_flows(tn_ctx *c)
{
	uint32_t u = 0, t = 0;
	tn_fwd_stats(c, &u, &t);
	return u;
}

/* UDP to a listed port is relayed to the same port on 127.0.0.1 (like a served UDP port), through
 * the same gate; "all" and the FTP helper are TCP only; turning the port off closes the flow. */
static void test_udp_listed_port(void)
{
	uint16_t port = 0;
	int ufd = udp_on(&port);
	tn_ctx *c = node(1, 65535);
	if (!c)
		return;
	CHECK(udp_deliver(c, PEER, 47000, port, "off", tn_now_ms()) == 0); /* off: dropped */
	tn_extra_ports x = listed(port);
	CHECK(tn_set_extra_ports(c, &x) == TN_OK);
	CHECK(udp_deliver(c, PEER, 47000, port, "ping", tn_now_ms()) == 1);
	char got[16] = "";
	struct pollfd pf = {.fd = ufd, .events = POLLIN};
	if (poll(&pf, 1, 500) == 1) {
		ssize_t n = recv(ufd, got, sizeof got - 1, 0);
		got[n > 0 ? n : 0] = 0;
	}
	CHECK(strcmp(got, "ping") == 0);
	CHECK(stats(c).active == 1 && stats(c).total == 1);
	CHECK(udp_deliver(c, PEER, 47000, port, "again", tn_now_ms()) == 1);
	CHECK(stats(c).active == 1 && stats(c).total == 1); /* the same flow */
	/* the peer list applies: a peer not on it is dropped */
	uint32_t only = OTHER;
	CHECK(tn_set_peer_allow(c, &only, 1) == TN_OK);
	CHECK(udp_deliver(c, PEER, 47001, port, "no", tn_now_ms()) == 0);
	CHECK(tn_set_peer_allow(c, NULL, -1) == TN_OK);
	/* "all" and the FTP helper alone: no UDP; the open flow is closed */
	memset(&x, 0, sizeof x);
	x.all = 1;
	x.ftp_port = port;
	CHECK(tn_set_extra_ports(c, &x) == TN_OK);
	CHECK(stats(c).active == 0);
	CHECK(udp_deliver(c, PEER, 47000, port, "tcp only", tn_now_ms()) == 0);
	close(ufd);
	node_done(c);
}

/* At most 8 UDP flows to extra ports: a new one pushes out the oldest of them, never a served
 * port's flow; a served port's new flow pushes out an extra one first. */
static void test_udp_flows_bounded(void)
{
	uint16_t port = 0;
	int ufd = udp_on(&port);
	tn_ctx *c = node(1, 65535);
	if (!c)
		return;
	tn_extra_ports x = listed(port);
	CHECK(tn_set_extra_ports(c, &x) == TN_OK);
	int64_t t = tn_now_ms();
	for (uint16_t i = 0; i < 8; i++)
		CHECK(udp_deliver(c, PEER, (uint16_t)(48000 + i), port, "x", t + i) == 1);
	CHECK(stats(c).active == 8);
	CHECK(udp_deliver(c, PEER, 48008, port, "x", t + 8) == 1); /* the 9th: 48000 goes */
	CHECK(stats(c).active == 8 && stats(c).total == 9);
	CHECK(!tn_fwd_has_udp_flow(c, PEER, 48000, port) && tn_fwd_has_udp_flow(c, PEER, 48008, port));
	/* fill the rest of the table with the served UDP port's flows (Remote Play) */
	for (uint16_t i = 0; i < 24; i++)
		CHECK(udp_deliver(c, PEER, (uint16_t)(49000 + i), 9296, "rp", t + 100 + i) == 1);
	CHECK(udp_flows(c) == 32);
	/* an extra flow when the table is full: another extra one goes, every served one stays */
	CHECK(udp_deliver(c, PEER, 48009, port, "x", t + 200) == 1);
	CHECK(!tn_fwd_has_udp_flow(c, PEER, 48001, port) && tn_fwd_has_udp_flow(c, PEER, 48009, port));
	int served = 0;
	for (uint16_t i = 0; i < 24; i++)
		served += tn_fwd_has_udp_flow(c, PEER, (uint16_t)(49000 + i), 9296);
	CHECK(served == 24);
	/* a served port's new flow: the oldest extra one goes, not the oldest flow (a served one) */
	CHECK(udp_deliver(c, PEER, 49100, 9296, "rp", t + 300) == 1);
	CHECK(tn_fwd_has_udp_flow(c, PEER, 49100, 9296) && tn_fwd_has_udp_flow(c, PEER, 49000, 9296));
	CHECK(!tn_fwd_has_udp_flow(c, PEER, 48002, port) && stats(c).active == 7);
	close(ufd);
	node_done(c);
}

/* At most 4 new connections wait for their local dial (here: for the handshake the peer never
 * finishes) at once, at most 3 from one peer: a 4th SYN from that peer is dropped (not dialed,
 * not answered; the peer sends it again), while another peer still gets the last place. */
static void test_opening_limit_per_peer(void)
{
	uint16_t port = 0;
	int lfd = listener(&port);
	tn_ctx *c = node(1, 65535);
	if (!c)
		return;
	tn_extra_ports x = listed(port);
	CHECK(tn_set_extra_ports(c, &x) == TN_OK);
	uint8_t pkt[64];
	int fds[8], nf = 0;
	for (uint16_t i = 0; i < 4; i++) {
		CHECK(deliver(c, pkt, tcp_pkt(pkt, PEER, (uint16_t)(50000 + i), port, 100u + i, 0, 0x02, NULL)) == 1);
		pump(c, 30);
	}
	for (int fd; nf < 8 && (fd = accept_within(lfd, 100)) >= 0;)
		fds[nf++] = fd;
	CHECK(nf == 3); /* three dialed for PEER, the fourth dropped */
	CHECK(pcb_for(50000) && pcb_for(50002) && !pcb_for(50003));
	CHECK(deliver(c, pkt, tcp_pkt(pkt, OTHER, 50100, port, 200, 0, 0x02, NULL)) == 1);
	pump(c, 30);
	CHECK(pcb_for(50100) != NULL); /* another peer gets in */
	for (int fd; nf < 8 && (fd = accept_within(lfd, 100)) >= 0;)
		fds[nf++] = fd;
	CHECK(nf == 4);
	CHECK(deliver(c, pkt, tcp_pkt(pkt, OTHER, 50101, port, 300, 0, 0x02, NULL)) == 1);
	pump(c, 30);
	CHECK(pcb_for(50101) == NULL); /* four opening: nobody else for now */
	CHECK(stats(c).refused == 0);  /* dropped, not refused */
	for (int i = 0; i < nf; i++)
		close(fds[i]);
	close(lfd);
	node_done(c);
}

/* An FTP control connection is not reset as idle while its peer's passive data connection is
 * moving a file (the control line is quiet until the transfer ends); once the data stops, both
 * time out as usual. all = 1: "All TCP ports" is on too, so the passive port is an extra port
 * of its own and still counts as the transfer's data connection.
 *
 * Real time, so a stalled machine (a busy CI Mac) can let the idle time pass between two of our own
 * writes. 0 = that may have happened and nothing was checked: try again with a longer `idle`. */
static int ftp_transfer(int all, int idle, int last_try)
{
	uint16_t port = 0, data_port = 0;
	int lfd = listener(&port);
	int dfd = listener(&data_port);
	tn_ctx *c = node(1, 65535);
	if (!c)
		return 1;
	tn_extra_ports x;
	memset(&x, 0, sizeof x);
	x.ftp_port = port;
	x.idle_ms = (uint32_t)idle;
	x.all = (uint8_t)all;
	CHECK(tn_set_extra_ports(c, &x) == TN_OK);
	char got[64];
	int fd = open_and_send(c, lfd, PEER, 51000, port, "PASV\r\n", got, sizeof got);
	CHECK(fd >= 0);
	char reply[96];
	snprintf(reply, sizeof reply, "227 Entering Passive Mode (127,0,0,1,%u,%u).\r\n", data_port >> 8, data_port & 255);
	if (fd >= 0)
		CHECK(write(fd, reply, strlen(reply)) == (ssize_t)strlen(reply));
	int64_t wrote = tn_now_ms(), longest = 0;
	pump(c, 50);
	int dconn = open_and_send(c, dfd, PEER, 51001, data_port, "RETR", got, sizeof got);
	/* the file goes for 3x the idle time, a few bytes every third of it */
	int sent = 0;
	for (int i = 0; i < 9 && dconn >= 0; i++) {
		int64_t now = tn_now_ms();
		longest = now - wrote > longest ? now - wrote : longest;
		wrote = now;
		sent += write(dconn, "data", 4) == 4;
		pump(c, idle / 3);
	}
	longest = tn_now_ms() - wrote > longest ? tn_now_ms() - wrote : longest;
	/* A byte is seen some time within its turn: two turns must fit in the idle time. */
	int in_time = longest < idle / 2;
	if (in_time || last_try) {
		CHECK(dconn >= 0);
		CHECK(sent == 9);
		CHECK(pcb_for(51000) != NULL); /* the control connection is still there */
		CHECK(stats(c).active == 2);
		pump(c, 2 * idle + 100); /* nothing moves now */
		CHECK(stats(c).active == 0);
		CHECK(pcb_for(51000) == NULL);
	}
	if (dconn >= 0)
		close(dconn);
	if (fd >= 0)
		close(fd);
	close(dfd);
	close(lfd);
	node_done(c);
	return in_time || last_try;
}

static void test_ftp_control_kept_during_transfer(int all)
{
	if (!ftp_transfer(all, 300, 0) && !ftp_transfer(all, 1500, 0))
		ftp_transfer(all, 6000, 1);
}

/* A client node (serves nothing, the engine) cannot take extra ports. */
static void test_client_node_refuses_setting(void)
{
	snprintf(g_dir, sizeof g_dir, "/tmp/tn-fwdextra-XXXXXX");
	CHECK(mkdtemp(g_dir) != NULL);
	tn_config cfg;
	memset(&cfg, 0, sizeof cfg);
	cfg.state_dir = g_dir;
	cfg.control_url = "http://127.0.0.1:9";
	cfg.hostname = "fwdextra-client";
	tn_ctx *c = NULL;
	CHECK(tn_create(&cfg, &c) == TN_OK);
	if (!c)
		return;
	tn_extra_ports x = listed(2121);
	CHECK(tn_set_extra_ports(c, &x) == TN_E_STATE);
	CHECK(tn_set_extra_ports(c, NULL) == TN_OK);
	node_done(c);
}

int main(void)
{
	/* as the helper does (payload/src/main.c): a write to a socket the peer already closed is an
	 * error to handle, not a signal that ends the run (CI died once on SIGPIPE, exit 141) */
	signal(SIGPIPE, SIG_IGN);
	test_pasv_line();
	test_listed_port_forwarded_others_refused();
	test_all_ports_and_reserved();
	test_acl_and_device_gate();
	test_cap();
	test_idle_timeout();
	test_lan_fallback();
	test_ftp_helper();
	test_udp_listed_port();
	test_udp_flows_bounded();
	test_opening_limit_per_peer();
	test_ftp_control_kept_during_transfer(0);
	test_ftp_control_kept_during_transfer(1);
	test_client_node_refuses_setting();
	return tt_done("test_fwdextra");
}
