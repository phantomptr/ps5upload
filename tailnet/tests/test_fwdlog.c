/* The connection log (#1055): one line per connection opened, refused or closed (peer address,
 * port, path, bytes each way), never payload, at most TN_CONN_LOG_PER_S lines a second and then a
 * line counting the rest. Single-threaded like test_fwdserve: the node is created, never started;
 * the test drives the forwarder by hand and plays the peer by building its packets. */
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

static char g_dir[64];
static char g_log[64][256];
static int g_nlog;

static void on_event(void *user, const tn_event *ev)
{
	(void)user;
	if (ev->type == TN_EV_LOG && ev->text && g_nlog < 64)
		snprintf(g_log[g_nlog++], sizeof g_log[0], "%s", ev->text);
}

/* Lines containing all of a and b (b may be NULL). */
static int count(const char *a, const char *b)
{
	int n = 0;
	for (int i = 0; i < g_nlog; i++)
		n += strstr(g_log[i], a) && (!b || strstr(g_log[i], b));
	return n;
}

static void dump(void)
{
	for (int i = 0; i < g_nlog; i++)
		fprintf(stderr, "  log: %s\n", g_log[i]);
}

static tn_ctx *node(const tn_serve *serve, uint32_t n)
{
	snprintf(g_dir, sizeof g_dir, "/tmp/tn-fwdlog-XXXXXX");
	CHECK(mkdtemp(g_dir) != NULL);
	tn_config cfg;
	memset(&cfg, 0, sizeof cfg);
	cfg.state_dir = g_dir;
	cfg.control_url = "http://127.0.0.1:9";
	cfg.hostname = "fwdlog-test";
	cfg.serve = serve;
	cfg.n_serve = n;
	cfg.cb = on_event;
	tn_ctx *c = NULL;
	CHECK(tn_create(&cfg, &c) == TN_OK);
	if (c)
		tn_fwd_set_addr(c, SELF);
	g_nlog = 0;
	return c;
}

static void node_done(tn_ctx *c)
{
	tn_destroy(c);
	char cmd[96];
	snprintf(cmd, sizeof cmd, "rm -rf %s", g_dir);
	CHECK(system(cmd) == 0);
}

static int listener(uint16_t *port)
{
	int fd = socket(AF_INET, SOCK_STREAM, 0);
	struct sockaddr_in a;
	memset(&a, 0, sizeof a);
	a.sin_family = AF_INET;
	a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
	CHECK(bind(fd, (struct sockaddr *)&a, sizeof a) == 0);
	CHECK(listen(fd, 4) == 0);
	socklen_t l = sizeof a;
	CHECK(getsockname(fd, (struct sockaddr *)&a, &l) == 0);
	*port = ntohs(a.sin_port);
	return fd;
}

/* A port on 127.0.0.1 nothing listens on (bound, then closed). */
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

static void feed(tn_ctx *c, const uint8_t *pkt, size_t n)
{
	tn_ip_info ip;
	CHECK(tn_ip_parse(pkt, n, &ip) == 0);
	tn_fwd_input(c, pkt, &ip, tn_now_ms());
}

static void pump(tn_ctx *c, int ms)
{
	for (int t = 0; t < ms; t += 10) {
		struct pollfd pf[64];
		int n = tn_fwd_pollfds(c, pf, 64);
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

static struct tcp_pcb *pcb_for(uint16_t rport)
{
	for (struct tcp_pcb *p = tcp_active_pcbs; p; p = p->next)
		if (p->remote_port == rport)
			return p;
	return NULL;
}

/* The peer opens 9120, sends "hello" (5 B in), the local server answers "world!" (6 B out), the
 * peer closes, then the local server: an "accepted" line and a "closed by peer" line with both
 * byte counts, and no payload in either. */
static void test_accepted_and_closed(void)
{
	uint16_t lport = 0;
	int lfd = listener(&lport);
	tn_serve serve[] = {{6, 9120, lport, 0}};
	tn_ctx *c = node(serve, 1);
	if (!c)
		return;
	uint8_t pkt[128];
	feed(c, pkt, tcp_pkt(pkt, PEER, 40000, 9120, 1000, 0, 0x02, NULL)); /* SYN */
	struct tcp_pcb *p = NULL;
	for (int i = 0; i < 100 && !(p = pcb_for(40000)); i++)
		pump(c, 10);
	CHECK(p != NULL);
	int fd = accept_within(lfd, 1000);
	CHECK(fd >= 0);
	if (p && fd >= 0) {
		feed(c, pkt, tcp_pkt(pkt, PEER, 40000, 9120, 1001, p->snd_nxt, 0x18, "hello"));
		pump(c, 50);
		CHECK(count("conn tcp from 100.64.0.2 to port 9120: accepted, path unknown", NULL) == 1);
		char got[16];
		CHECK(read(fd, got, sizeof got) == 5); /* read it all: a close with bytes unread is a reset */
		CHECK(write(fd, "world!", 6) == 6);
		pump(c, 50);
		p = pcb_for(40000);
		CHECK(p != NULL);
		if (p)
			feed(c, pkt, tcp_pkt(pkt, PEER, 40000, 9120, 1006, p->snd_nxt, 0x11, NULL)); /* FIN */
		pump(c, 50);
		close(fd);
		fd = -1;
		pump(c, 100);
	}
	CHECK(count("conn tcp from 100.64.0.2 to port 9120: closed by peer after ", "in 5 B, out 6 B, path unknown") ==
	      1);
	CHECK(count("hello", NULL) == 0 && count("world", NULL) == 0);
	if (fd >= 0)
		close(fd);
	close(lfd);
	if (tt_fail)
		dump();
	node_done(c);
}

/* A served port whose local server is not running: refused with the dial's errno. A SYN to a port
 * that is not on (dp.c answers it with a RST): refused with that reason. A dropped one: the
 * filter's reason. */
static void test_refused(void)
{
	tn_serve serve[] = {{6, 9120, closed_port(), 0}};
	tn_ctx *c = node(serve, 1);
	if (!c)
		return;
	uint8_t pkt[128];
	feed(c, pkt, tcp_pkt(pkt, PEER, 40010, 9120, 1000, 0, 0x02, NULL));
	pump(c, 200);
	CHECK(pcb_for(40010) == NULL);
	char want[64];
	snprintf(want, sizeof want, "refused (local_connect_failed:%d)", ECONNREFUSED);
	CHECK(count("conn tcp from 100.64.0.2 to port 9120: ", want) == 1);

	size_t n = tcp_pkt(pkt, PEER, 40011, 2222, 1000, 0, 0x02, NULL);
	tn_ip_info ip;
	CHECK(tn_ip_parse(pkt, n, &ip) == 0);
	tn_fwd_refuse_syn(c, pkt, &ip);
	CHECK(count("conn tcp from 100.64.0.2 to port 2222: refused (port_not_on), path unknown", NULL) == 1);
	tn_fwd_log_drop(c, &ip, "peer_not_on_list");
	CHECK(count("conn tcp from 100.64.0.2 to port 2222: dropped (peer_not_on_list), path unknown", NULL) == 1);
	if (tt_fail)
		dump();
	node_done(c);
}

/* A flood: TN_CONN_LOG_PER_S lines, the rest counted, and the count logged once the second is
 * over (from the tick, with no new connection needed). */
static void test_rate_limit(void)
{
	tn_serve serve[] = {{6, 9120, closed_port(), 0}};
	tn_ctx *c = node(serve, 1);
	if (!c)
		return;
	uint8_t pkt[128];
	for (int i = 0; i < TN_CONN_LOG_PER_S + 12; i++) {
		size_t n = tcp_pkt(pkt, PEER, (uint16_t)(41000 + i), 2222, 1000, 0, 0x02, NULL);
		tn_ip_info ip;
		CHECK(tn_ip_parse(pkt, n, &ip) == 0);
		tn_fwd_refuse_syn(c, pkt, &ip);
	}
	CHECK(count("refused (port_not_on)", NULL) == TN_CONN_LOG_PER_S);
	CHECK(count("more connection lines not logged", NULL) == 0);
	usleep(1100 * 1000);
	tn_fwd_tick(c, tn_now_ms());
	CHECK(count("conn: 12 more connection lines not logged", NULL) == 1);
	tn_fwd_tick(c, tn_now_ms());
	CHECK(count("more connection lines not logged", NULL) == 1); /* once */
	/* the next second logs again */
	size_t n = tcp_pkt(pkt, PEER, 42000, 2222, 1000, 0, 0x02, NULL);
	tn_ip_info ip;
	CHECK(tn_ip_parse(pkt, n, &ip) == 0);
	tn_fwd_refuse_syn(c, pkt, &ip);
	CHECK(count("refused (port_not_on)", NULL) == TN_CONN_LOG_PER_S + 1);
	if (tt_fail)
		dump();
	node_done(c);
}

int main(void)
{
	signal(SIGPIPE, SIG_IGN);
	test_accepted_and_closed();
	test_refused();
	test_rate_limit();
	return tt_done("test_fwdlog");
}
