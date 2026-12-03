/* HTTP sign-in for WebDAV (davfs.c): Basic, or Digest (RFC 7616) with MD5 or SHA-256 for servers
 * that offer it. `qop=auth` and the older form with no qop; `-sess` algorithms and `auth-int` are
 * treated as no Digest at all. The rules and test vectors are the desktop app's (engine
 * remote/http_digest.rs). Pure apart from the random cnonce; host-tested in
 * payload/tests/http_auth_selftest.c. Not thread-safe: the caller serializes http_auth_header. */
#ifndef PS5UPLOAD_HTTP_AUTH_H
#define PS5UPLOAD_HTTP_AUTH_H

#include <stddef.h>
#include <stdint.h>

#define HTTP_AUTH_FIELD 256u

enum { HTTP_AUTH_NONE = 0, HTTP_AUTH_BASIC = 1, HTTP_AUTH_DIGEST = 2 };
enum { HTTP_DIGEST_MD5 = 0, HTTP_DIGEST_SHA256 = 1 };

typedef struct {
    int ok; /* 1 = a challenge this can answer */
    int alg;
    int qop; /* 1 = qop=auth offered */
    int stale;
    int has_opaque;
    char realm[HTTP_AUTH_FIELD];
    char nonce[HTTP_AUTH_FIELD];
    char opaque[HTTP_AUTH_FIELD];
} http_digest_ch_t;

typedef struct {
    int scheme;
    char user[HTTP_AUTH_FIELD];
    char password[HTTP_AUTH_FIELD];
    http_digest_ch_t ch; /* Digest */
    uint32_t nc;
} http_auth_t;

/* One WWW-Authenticate value. 0 with *out filled when it is a Digest challenge this can answer, else
 * -1 (Basic, an unknown algorithm, auth-int only, no realm or nonce). */
int http_digest_parse(const char *header, http_digest_ch_t *out);
/* Keeps the strongest of the Digest challenges seen (SHA-256 over MD5) in *best (best->ok starts 0). */
void http_digest_offer(http_digest_ch_t *best, const char *header);

/* No user: no sign-in; else Basic until a Digest challenge is taken. */
void http_auth_init(http_auth_t *a, const char *user, const char *password);
/* Use Digest with `ch` (ch->ok). */
void http_auth_use_digest(http_auth_t *a, const http_digest_ch_t *ch);
/* After a 401 under Digest: take the new challenge. 1 when the request is worth sending again (the
 * server says the nonce is stale, or offers another one), 0 when not (a wrong password). */
int http_auth_renew(http_auth_t *a, const http_digest_ch_t *fresh);
/* The Authorization value for `method` on `uri` (the request target: path and query). The length
 * written, 0 when there is no sign-in, or -1 when it does not fit. */
int http_auth_header(http_auth_t *a, const char *method, const char *uri, char *out, size_t cap);
/* Wipes the password. */
void http_auth_wipe(http_auth_t *a);

/* The Digest `response` value in lower-case hex (out: 65 bytes). Exposed for the test vectors. */
void http_digest_response(int alg, const char *user, const char *realm, const char *password, const char *method,
                          const char *uri, const char *nonce, uint32_t nc, const char *cnonce, int qop, char *out);

#endif
