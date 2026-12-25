/* The relay (DERP) client's frame reader. Built with the file itself, for its static consume(). */
#include "../src/derp.c"
#include "tt.h"

static tn_derpc D;
static int seen, close_at, reopen;

static void on_frame(void *u, tn_derpc *d, uint8_t type, const uint8_t *p, size_t n)
{
	(void)u, (void)type, (void)p, (void)n;
	if (++seen != close_at)
		return;
	/* What dp.c does when the answer to a frame cannot be sent, or the relay says it restarts. */
	tn_derpc_close(d);
	if (reopen) {
		d->st = TN_DC_READY;
		memcpy(d->in, "new", 3);
		d->in_len = 3;
	}
}

/* `n` frames of `len` bytes in the buffer, ready to be read. */
static void fill(int n, uint32_t len)
{
	memset(&D, 0, sizeof D);
	D.fd = -1;
	D.st = TN_DC_READY;
	seen = 0;
	for (int i = 0; i < n; i++) {
		uint8_t *f = D.in + D.in_len;
		f[0] = TN_DERP_RECV;
		f[1] = (uint8_t)(len >> 24);
		f[2] = (uint8_t)(len >> 16);
		f[3] = (uint8_t)(len >> 8);
		f[4] = (uint8_t)len;
		memset(f + 5, i, len);
		D.in_len += 5 + len;
	}
}

int main(void)
{
	close_at = 0;
	fill(3, 100);
	CHECK(consume(&D, on_frame, NULL, 1) == 1);
	CHECK(seen == 3 && D.in_len == 0);

	/* A frame's handler closes the connection it came on: the rest is not read, and nothing is
	 * moved about in a buffer that is empty now (it was memmove of a wrapped, huge size). */
	close_at = 2;
	fill(3, 100);
	CHECK(consume(&D, on_frame, NULL, 1) == 1);
	CHECK(seen == 2 && D.in_len == 0 && D.st == TN_DC_IDLE);

	/* Closed and opened again at once: what the new one has read stays as it is. */
	reopen = 1;
	fill(3, 100);
	CHECK(consume(&D, on_frame, NULL, 1) == 1);
	CHECK(seen == 2 && D.in_len == 3 && !memcmp(D.in, "new", 3));
	return tt_done("test_derp");
}
