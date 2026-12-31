/* Host self-test of the lease table (payload/src/leases.c, built as it is): key canonical forms,
 * overlap both ways, the mode table, TTL and liveness, fencing, all-or-nothing takes, a full
 * table, implicit leases and their events, the mesh aliases, the waiting cap, and the JSON the
 * engine reads. With LEASE_FIXTURE_DIR set it writes the replies there as fixtures for the Rust
 * key test (engine/crates/ps5upload-core/tests/lease_fixtures.rs), so the engine is checked
 * against what this code emits, never hand-written JSON. */
#include "leases.h"

#include "ava1_app_gen.h"
#include "ava1_gen.h"
#include "ava1_wire.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int g_fail;
#define CHECK(c)                                                                                                        \
    do {                                                                                                                \
        if (!(c)) {                                                                                                     \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c);                                                \
            g_fail = 1;                                                                                                 \
        }                                                                                                               \
    } while (0)

static uint64_t g_mono = 1000000;
static uint64_t fake_mono(void) { return __atomic_load_n(&g_mono, __ATOMIC_SEQ_CST); }
static uint64_t fake_wall(void) { return 1700000000000ull + fake_mono(); }

static char g_online[4][65];
static int g_nonline;
static int fake_online(char (*out)[65], int max) {
    int i;
    for (i = 0; i < g_nonline && i < max; i++) memcpy(out[i], g_online[i], 65);
    return i;
}

static lease_implicit_t g_impl[8];
static int g_nimpl;
static int fake_implicit(lease_implicit_t *out, int max) {
    int i;
    for (i = 0; i < g_nimpl && i < max; i++) out[i] = g_impl[i];
    return i;
}

static int fake_name(const char *dev, char *out, size_t cap) {
    if (!strncmp(dev, "aaaa", 4)) return snprintf(out, cap, "Desktop");
    if (!strncmp(dev, "bbbb", 4)) return snprintf(out, cap, "Phone");
    return 0;
}

static char g_events[64][32];
static int g_nev;
static void on_event(const char *kind, const char *fields) {
    (void)fields;
    if (g_nev < 64) snprintf(g_events[g_nev++], 32, "%s", kind);
}
static int count_ev(const char *kind) {
    int i, n = 0;
    for (i = 0; i < g_nev; i++) n += !strcmp(g_events[i], kind);
    return n;
}

static const char DEV_A[] = "aaaa000000000000000000000000000000000000000000000000000000000000";
static const char DEV_B[] = "bbbb000000000000000000000000000000000000000000000000000000000000";

static lease_owner_t owner(const char *dev, const char *client) {
    lease_owner_t o;
    memset(&o, 0, sizeof o);
    snprintf(o.device, sizeof o.device, "%s", dev);
    snprintf(o.client, sizeof o.client, "%s", client);
    snprintf(o.surface, sizeof o.surface, "app");
    return o;
}

static lease_req_t req(const char *key, int mode) {
    lease_req_t r;
    if (lease_req_fill(&r, key, mode, 0) != 0) {
        fprintf(stderr, "bad key %s\n", key);
        g_fail = 1;
    }
    return r;
}

static void setup(void) {
    lease_runtime_t rt;
    memset(&rt, 0, sizeof rt);
    rt.online = fake_online;
    rt.implicit = fake_implicit;
    rt.name = fake_name;
    rt.mono_ms = fake_mono;
    rt.wall_ms = fake_wall;
    leases_set_runtime(&rt);
    leases_set_event_hook(on_event);
    leases_reset(5000);
    g_nimpl = 0;
    g_nev = 0;
    g_nonline = 2;
    memcpy(g_online[0], DEV_A, 65);
    memcpy(g_online[1], DEV_B, 65);
}

static void test_canon(void) {
    char o[LEASE_KEY_MAX];
    int hint = 0;
    CHECK(lease_canon_key("path:/data//x/./y/", o, sizeof o, NULL) == 0 && !strcmp(o, "path:/data/x/y"));
    CHECK(lease_canon_key("path:/data/../x", o, sizeof o, NULL) != 0);
    CHECK(lease_canon_key("path:data/x", o, sizeof o, NULL) != 0);
    CHECK(lease_canon_key("title:ppsa01234", o, sizeof o, NULL) == 0 && !strcmp(o, "title:PPSA01234"));
    CHECK(lease_canon_key("title:PP SA", o, sizeof o, NULL) != 0);
    CHECK(lease_canon_key("install", o, sizeof o, &hint) == 0 && !strcmp(o, "slot:install") && hint == LEASE_EXCLUSIVE);
    CHECK(lease_canon_key("write:/data/g//", o, sizeof o, &hint) == 0 && !strcmp(o, "path:/data/g") && hint == LEASE_WRITE);
    CHECK(lease_canon_key("share:SMB://NAS/Games/PS5//X", o, sizeof o, NULL) == 0 &&
          !strcmp(o, "share:smb://nas/games/PS5/X"));
    CHECK(lease_canon_key("share:smb://nas", o, sizeof o, NULL) != 0);
    CHECK(lease_canon_key("bogus:/x", o, sizeof o, NULL) != 0);
    CHECK(lease_canon_key("drive:/mnt/usb0/", o, sizeof o, NULL) == 0 && !strcmp(o, "drive:/mnt/usb0"));
}

static int ov(const char *a, const char *b) {
    lease_req_t x = req(a, LEASE_READ), y = req(b, LEASE_READ);
    return lease_keys_overlap(&x, &y);
}

static void test_overlap(void) {
    CHECK(ov("path:/data/a", "path:/data/a/b"));
    CHECK(ov("path:/data/a/b", "path:/data/a")); /* both directions */
    CHECK(!ov("path:/data/a/b", "path:/data/a/bc")); /* sibling, not a prefix */
    CHECK(!ov("path:/data/a", "path:/data/ab"));
    CHECK(ov("path:/data/a/", "path:/data//a"));
    CHECK(ov("path:/mnt/usb0/Games", "path:/mnt/usb0/games/x")); /* exFAT folds case */
    CHECK(!ov("path:/data/Games", "path:/data/games"));            /* /data does not */
    CHECK(ov("drive:/mnt/usb0", "path:/mnt/usb0/x"));
    CHECK(!ov("drive:/mnt/usb0", "path:/mnt/usb1/x"));
    CHECK(ov("title:PPSA01234", "title:ppsa01234"));
    CHECK(!ov("title:PPSA01234", "path:/data/PPSA01234"));
    CHECK(ov("share:smb://nas/games", "share:smb://NAS/Games/ps5/x"));
    CHECK(!ov("share:smb://nas/games", "share:smb://nas/games2"));
    CHECK(!ov("share:smb://nas/games/x", "path:/x"));
    CHECK(ov("slot:install", "install"));
    /* the same USB drive under another number: dev + the part below the root */
    {
        lease_req_t a = req("path:/mnt/usb0/g/x", LEASE_WRITE), b = req("path:/mnt/usb1/G", LEASE_CHANGE);
        a.dev = b.dev = 77;
        a.rel = (uint16_t)strlen("path:/mnt/usb0");
        b.rel = (uint16_t)strlen("path:/mnt/usb1");
        CHECK(lease_keys_overlap(&a, &b));
        b.dev = 78;
        CHECK(!lease_keys_overlap(&a, &b));
    }
}

static int verdict(const char *k1, int m1, const char *k2, int m2, unsigned f) {
    lease_req_t a = req(k1, m1), b = req(k2, m2);
    a.flags = f;
    return lease_mode_verdict(&a, &b);
}

static void test_modes(void) {
    /* Generated from the table in leases.h (design 2.2). */
    static const struct {
        int held, want, same_file, v;
    } T[] = {
        { LEASE_READ, LEASE_READ, 0, LEASE_OK },         { LEASE_READ, LEASE_WRITE, 0, LEASE_WARN },
        { LEASE_READ, LEASE_CHANGE, 0, LEASE_CONFLICT }, { LEASE_WRITE, LEASE_READ, 0, LEASE_WARN },
        { LEASE_WRITE, LEASE_WRITE, 0, LEASE_WARN },     { LEASE_WRITE, LEASE_WRITE, 1, LEASE_CONFLICT },
        { LEASE_WRITE, LEASE_CHANGE, 0, LEASE_CONFLICT }, { LEASE_CHANGE, LEASE_READ, 0, LEASE_CONFLICT },
        { LEASE_CHANGE, LEASE_WRITE, 0, LEASE_CONFLICT }, { LEASE_CHANGE, LEASE_CHANGE, 0, LEASE_CONFLICT },
    };
    size_t i;
    for (i = 0; i < sizeof T / sizeof T[0]; i++) {
        int v = verdict("path:/data/a", T[i].held, "path:/data/a", T[i].want, T[i].same_file ? LEASE_F_FILE : 0);
        if (v != T[i].v) fprintf(stderr, "mode row %zu: got %d want %d\n", i, v, T[i].v);
        CHECK(v == T[i].v);
    }
    /* same folder, different files: write/write warns even with the file flag */
    CHECK(verdict("path:/data/a/x", LEASE_WRITE, "path:/data/a", LEASE_WRITE, LEASE_F_FILE) == LEASE_WARN);
    CHECK(verdict("title:PPSA01234", LEASE_READ, "title:PPSA01234", LEASE_READ, 0) == LEASE_CONFLICT);
}

static void test_take_ttl_fence(void) {
    lease_owner_t a = owner(DEV_A, "w1"), b = owner(DEV_B, "w2");
    lease_req_t k[2];
    lease_hit_t hit, warn[4];
    uint64_t id1 = 0, id2 = 0, id3 = 0;
    int nw;
    setup();
    k[0] = req("slot:install", 0);
    k[1] = req("title:PPSA01234", 0);
    CHECK(leases_take(k, 2, &a, "Installing Astro Bot", 90, 0, &id1, &hit, warn, 4, &nw) == 1);
    CHECK(id1 >= 5000);
    CHECK(count_ev("lease.taken") == 1);
    /* another device: refused with the holder named */
    CHECK(leases_take(k, 1, &b, "x", 90, 0, &id2, &hit, warn, 4, &nw) == 0);
    CHECK(!strcmp(hit.token, "install_busy") && !strcmp(hit.device_name, "Desktop") &&
          !strcmp(hit.label, "Installing Astro Bot") && hit.id == id1);
    /* same title from the same device, another window: title_busy */
    {
        lease_owner_t a2 = owner(DEV_A, "w9");
        lease_req_t t = req("title:ppsa01234", 0);
        CHECK(leases_take(&t, 1, &a2, "", 90, 0, &id2, &hit, warn, 4, &nw) == 0 && !strcmp(hit.token, "title_busy"));
    }
    /* its own window passes its own lease */
    CHECK(leases_check(k, 2, &a, &hit, warn, 4, &nw) == LEASE_OK);
    CHECK(leases_fence_ok(id1));
    /* renew keeps it past the first TTL */
    g_mono += 60000;
    CHECK(leases_renew(id1, &a, 90) == 1);
    g_mono += 60000;
    CHECK(leases_fence_ok(id1));
    /* TTL runs out: expired, and the fence fails */
    g_mono += 31000;
    CHECK(!leases_fence_ok(id1));
    CHECK(count_ev("lease.expired") == 1);
    CHECK(leases_renew(id1, &a, 90) == 0);
    /* ids only rise */
    CHECK(leases_take(k, 1, &b, "", 90, 0, &id3, &hit, warn, 4, &nw) == 1 && id3 > id1);
    /* its device goes offline: dropped at once */
    g_nonline = 1; /* only A */
    CHECK(!leases_fence_ok(id3));
    g_nonline = 2;
    /* release */
    CHECK(leases_take(k, 2, &a, "", 90, 0, &id1, &hit, warn, 4, &nw) == 1);
    CHECK(leases_release(id1, &b) == 0); /* not B's */
    CHECK(leases_release(id1, &a) == 1);
    CHECK(leases_count() == 0);
}

static void test_console_and_paths(void) {
    lease_owner_t con = owner("console", "inst:1"), a = owner(DEV_A, "w1"), page = owner("console", "page");
    lease_req_t k[3], d;
    lease_hit_t hit, warn[4];
    uint64_t id = 0, id2 = 0;
    int nw;
    setup();
    g_nonline = 0; /* no device online: the console still holds */
    k[0] = req("slot:install", 0);
    k[1] = req("title:PPSA09999", 0);
    k[2] = req("path:/data/pkg/game.pkg", LEASE_READ);
    CHECK(leases_take(k, 3, &con, "Installing Game", 90, 0, &id, &hit, warn, 4, &nw) == 1);
    CHECK(leases_fence_ok(id));
    g_nonline = 2;
    /* a delete of the package (or its folder) by the page itself is refused: another client */
    d = req("path:/data/pkg", LEASE_CHANGE);
    CHECK(leases_check(&d, 1, &page, &hit, warn, 4, &nw) == LEASE_CONFLICT);
    CHECK(!strcmp(hit.token, "path_reading") && !strcmp(hit.device_name, "This PS5"));
    /* and by an app */
    CHECK(leases_check(&d, 1, &a, &hit, warn, 4, &nw) == LEASE_CONFLICT);
    /* a copy out of it is fine */
    d = req("path:/data/pkg/game.pkg", LEASE_READ);
    CHECK(leases_check(&d, 1, &a, &hit, warn, 4, &nw) == LEASE_OK);
    /* the old app's mesh alias "install" waits for This PS5 */
    d = req("install", 0);
    CHECK(leases_take(&d, 1, &a, "", 90, 0, &id2, &hit, warn, 4, &nw) == 0 && !strcmp(hit.token, "install_busy") &&
          !strcmp(hit.device_name, "This PS5"));
    /* all or nothing: a batch with one conflicting key takes none */
    {
        lease_req_t b2[2];
        int before = leases_count();
        b2[0] = req("path:/data/other", LEASE_WRITE);
        b2[1] = req("title:PPSA09999", 0);
        CHECK(leases_take(b2, 2, &a, "", 90, 0, &id2, &hit, warn, 4, &nw) == 0);
        CHECK(leases_count() == before);
    }
    /* write/write in one folder warns */
    {
        lease_req_t w1 = req("write:/data/up", 0), w2 = req("path:/data/up/sub", LEASE_WRITE);
        lease_owner_t b = owner(DEV_B, "w2");
        CHECK(leases_take(&w1, 1, &a, "Uploading", 90, 0, &id2, &hit, warn, 4, &nw) == 1);
        CHECK(leases_take(&w2, 1, &b, "", 90, 0, &id2, &hit, warn, 4, &nw) == 1 && nw == 1 &&
              !strcmp(warn[0].token, "also_writing") && !strcmp(warn[0].device_name, "Desktop"));
    }
    CHECK(leases_release(id, NULL) == 1);
}

static void test_full(void) {
    lease_owner_t a = owner(DEV_A, "w1");
    lease_hit_t hit, warn[4];
    uint64_t id;
    int i, nw, r = 1;
    char key[64];
    setup();
    for (i = 0; i < LEASES_MAX - LEASES_IMPLICIT_RESERVE && r == 1; i++) {
        lease_req_t k;
        snprintf(key, sizeof key, "path:/data/f%d", i);
        k = req(key, LEASE_WRITE);
        r = leases_take(&k, 1, &a, "", 90, 0, &id, &hit, warn, 4, &nw);
    }
    CHECK(r == 1 && leases_count() == LEASES_MAX - LEASES_IMPLICIT_RESERVE);
    {
        lease_req_t k = req("path:/data/zz", LEASE_CHANGE);
        CHECK(leases_take(&k, 1, &a, "", 90, 0, &id, &hit, warn, 4, &nw) == -1); /* fail closed */
    }
    /* running work still shows up in a full table: an upload's implicit lease refuses a delete */
    memset(g_impl, 0, sizeof g_impl);
    g_impl[0].req = req("path:/data/up/X", LEASE_WRITE);
    snprintf(g_impl[0].owner.device, sizeof g_impl[0].owner.device, "%s", DEV_B);
    snprintf(g_impl[0].owner.surface, sizeof g_impl[0].owner.surface, "app");
    g_nimpl = 1;
    {
        lease_req_t d = req("path:/data/up", LEASE_CHANGE);
        CHECK(leases_check(&d, 1, &a, &hit, warn, 4, &nw) == LEASE_CONFLICT && hit.implicit);
    }
    g_nimpl = 0;
}

static void test_implicit(void) {
    lease_owner_t a = owner(DEV_A, "w1");
    lease_req_t d;
    lease_hit_t hit, warn[4];
    int nw;
    setup();
    memset(g_impl, 0, sizeof g_impl);
    g_impl[0].req = req("path:/data/games/X", LEASE_WRITE);
    snprintf(g_impl[0].owner.device, sizeof g_impl[0].owner.device, "%s", DEV_B);
    snprintf(g_impl[0].owner.surface, sizeof g_impl[0].owner.surface, "app");
    snprintf(g_impl[0].owner.job, sizeof g_impl[0].owner.job, "0011");
    snprintf(g_impl[0].label, sizeof g_impl[0].label, "Uploading X");
    g_nimpl = 1;
    d = req("path:/data/games", LEASE_CHANGE);
    CHECK(leases_check(&d, 1, &a, &hit, warn, 4, &nw) == LEASE_CONFLICT && !strcmp(hit.token, "path_writing") &&
          hit.implicit && !strcmp(hit.device_name, "Phone"));
    /* implicit leases count even against their own device */
    {
        lease_owner_t b = owner(DEV_B, "w2");
        CHECK(leases_check(&d, 1, &b, &hit, warn, 4, &nw) == LEASE_CONFLICT);
    }
    CHECK(count_ev("lease.taken") == 1);
    leases_refresh(); /* same set: no new events */
    CHECK(count_ev("lease.taken") == 1);
    g_nimpl = 0; /* the upload ended */
    CHECK(leases_check(&d, 1, &a, &hit, warn, 4, &nw) == LEASE_OK);
    CHECK(count_ev("lease.released") == 1);
}

/* The page's own install job (an implicit console lease with a job id) lets the page's mesh lock
 * through; a second holder of the same slot, from anywhere, does not, whatever the table order. */
static void set_impl(int i, const char *dev, const char *surface, const char *job) {
    g_impl[i].req = req("slot:install", LEASE_EXCLUSIVE);
    snprintf(g_impl[i].owner.device, sizeof g_impl[i].owner.device, "%s", dev);
    snprintf(g_impl[i].owner.surface, sizeof g_impl[i].owner.surface, "%s", surface);
    snprintf(g_impl[i].owner.job, sizeof g_impl[i].owner.job, "%s", job);
}

static void test_own_job(void) {
    lease_owner_t page = owner(LEASE_DEVICE_CONSOLE, "page");
    lease_req_t k;
    lease_hit_t hit, other;
    uint64_t id;
    int order;
    /* the page's own job alone: passes */
    setup();
    memset(g_impl, 0, sizeof g_impl);
    set_impl(0, LEASE_DEVICE_CONSOLE, "minion", "00aa");
    g_nimpl = 1;
    k = req("slot:install", 0);
    CHECK(leases_take(&k, 1, &page, "", 90, 0, &id, &hit, NULL, 0, NULL) == 0);
    CHECK(!strcmp(hit.owner.device, LEASE_DEVICE_CONSOLE) && leases_only_own_job(&k, 1, &page, &hit, &other) == 1);
    /* a phone's install job holds the slot too, before or after the page's in the table */
    for (order = 0; order < 2; order++) {
        setup();
        memset(g_impl, 0, sizeof g_impl);
        set_impl(order, LEASE_DEVICE_CONSOLE, "minion", "00aa");
        set_impl(1 - order, DEV_B, "app", "00bb");
        g_nimpl = 2;
        CHECK(leases_take(&k, 1, &page, "", 90, 0, &id, &hit, NULL, 0, NULL) == 0);
        CHECK(leases_only_own_job(&k, 1, &page, &hit, &other) == 0 && !strcmp(other.owner.device, DEV_B));
    }
    /* an explicit console lease (no job) is not "its own job" */
    setup();
    {
        lease_owner_t q = owner(LEASE_DEVICE_CONSOLE, "queue");
        k = req("slot:install", 0);
        CHECK(leases_take(&k, 1, &q, "", 90, 0, &id, &hit, NULL, 0, NULL) == 1);
        CHECK(leases_take(&k, 1, &page, "", 90, 0, &id, &hit, NULL, 0, NULL) == 0);
        CHECK(leases_only_own_job(&k, 1, &page, &hit, &other) == 0 && !strcmp(other.owner.client, "queue"));
    }
}

/* ---- waiting ---- */

typedef struct {
    int r;
    char client[8];
} waiter_t;

static void *wait_take(void *arg) {
    waiter_t *w = arg;
    lease_owner_t b = owner(DEV_B, w->client);
    lease_req_t k = req("slot:install", 0);
    lease_hit_t hit, warn[4];
    uint64_t id;
    int nw;
    w->r = leases_take(&k, 1, &b, "", 90, 3000, &id, &hit, warn, 4, &nw);
    return NULL;
}

static void test_waiting(void) {
    lease_owner_t a = owner(DEV_A, "w1");
    lease_req_t k;
    lease_hit_t hit, warn[4];
    uint64_t id;
    int nw, i;
    pthread_t t[LEASE_WAITERS_MAX];
    waiter_t w[LEASE_WAITERS_MAX];
    setup();
    k = req("slot:install", 0);
    CHECK(leases_take(&k, 1, &a, "", 90, 0, &id, &hit, warn, 4, &nw) == 1);
    for (i = 0; i < LEASE_WAITERS_MAX; i++) snprintf(w[i].client, sizeof w[i].client, "w%d", i);
    for (i = 0; i < LEASE_WAITERS_MAX; i++) pthread_create(&t[i], NULL, wait_take, &w[i]);
    usleep(200000);
    /* one past the cap answers at once */
    {
        lease_owner_t c = owner(DEV_B, "late");
        CHECK(leases_take(&k, 1, &c, "", 90, 3000, &id, &hit, warn, 4, &nw) == -2);
    }
    CHECK(leases_release(id, &a) == 1);
    for (i = 0; i < LEASE_WAITERS_MAX; i++) pthread_join(t[i], NULL);
    {
        int got = 0, lost = 0;
        for (i = 0; i < LEASE_WAITERS_MAX; i++) {
            got += w[i].r == 1;
            lost += w[i].r == 0;
        }
        CHECK(got == 1 && lost == LEASE_WAITERS_MAX - 1); /* one wins; the rest time out refused */
    }
}

/* ---- JSON (and fixtures for the engine) ---- */

static void fixture(const char *name, const char *json) {
    const char *dir = getenv("LEASE_FIXTURE_DIR");
    char path[512];
    FILE *f;
    if (!dir) return;
    snprintf(path, sizeof path, "%s/%s.json", dir, name);
    if (!(f = fopen(path, "w"))) {
        g_fail = 1;
        return;
    }
    fputs(json, f);
    fclose(f);
}

static void test_json(void) {
    static char out[LEASE_REPLY_MAX];
    const char *take =
        "{\"op\":\"take\",\"keys\":[{\"key\":\"install\"},{\"key\":\"title:PPSA01234\",\"mode\":\"exclusive\"},"
        "{\"key\":\"path:/data/pkg/a.pkg\",\"mode\":\"read\",\"file\":true}],\"label\":\"Installing A\","
        "\"surface\":\"engine_queue\",\"client\":\"eng1\",\"job\":\"q7\"}";
    int n;
    setup();
    n = leases_call(DEV_A, take, strlen(take), out, sizeof out);
    CHECK(n > 0 && strstr(out, "\"got\":true") && strstr(out, "\"id\":"));
    {
        /* no "ttl": the default 90 s, and "until" says so (it said "now") */
        char want[48];
        snprintf(want, sizeof want, "\"until\":%llu", (unsigned long long)(fake_wall() + LEASE_TTL_DEFAULT_S * 1000u));
        CHECK(strstr(out, want) != NULL);
    }
    fixture("lease_take_got", out);
    n = leases_call(DEV_B, take, strlen(take), out, sizeof out);
    CHECK(n > 0 && strstr(out, "\"got\":false") && strstr(out, "\"token\":\"install_busy\"") &&
          strstr(out, "\"device_name\":\"Desktop\"") && strstr(out, "\"message\":"));
    fixture("lease_take_refused", out);
    {
        const char *chk = "{\"op\":\"check\",\"keys\":[{\"key\":\"path:/data/pkg\",\"mode\":\"change\"}],\"client\":\"x\"}";
        n = leases_call(DEV_B, chk, strlen(chk), out, sizeof out);
        CHECK(n > 0 && strstr(out, "\"free\":false") && strstr(out, "path_reading"));
        fixture("lease_check_in_use", out);
        chk = "{\"op\":\"check\",\"keys\":[{\"key\":\"path:/data/elsewhere\",\"mode\":\"change\"}]}";
        n = leases_call(DEV_B, chk, strlen(chk), out, sizeof out);
        CHECK(n > 0 && strstr(out, "\"free\":true"));
        fixture("lease_check_free", out);
    }
    n = leases_call(DEV_B, "{\"op\":\"list\"}", 13, out, sizeof out);
    CHECK(n > 0 && strstr(out, "\"leases\":[{") && strstr(out, "\"surface\":\"engine_queue\"") &&
          strstr(out, "\"job\":\"q7\"") && strstr(out, "\"file\":true"));
    fixture("lease_list", out);
    n = leases_call(DEV_A, "{\"op\":\"fence\",\"id\":1}", 20, out, sizeof out);
    CHECK(n > 0 && strstr(out, "\"held\":false"));
    fixture("lease_fence", out);
    n = leases_call(DEV_A, "{\"op\":\"renew\",\"id\":3}", 20, out, sizeof out);
    CHECK(n > 0 && strstr(out, "lease_unknown"));
    n = leases_call(DEV_A, "{\"op\":\"take\",\"keys\":[{\"key\":\"path:../x\"}]}", 41, out, sizeof out);
    CHECK(n > 0 && strstr(out, "bad_keys"));
    n = leases_call(DEV_A, "{\"op\":\"nope\"}", 13, out, sizeof out);
    CHECK(n > 0 && strstr(out, "bad_op"));
}


/* ---- the RPC gate (lease_guard.c) ---- */

static const uint8_t PAGE[32] = "ps5upload-console-webui";
static uint8_t KEY_A[32], KEY_B[32];
static int g_notes;
static char g_note_src[256];
static void on_note(const uint8_t id[16], lease_op_t op, const char *src, const char *dest, const char *dev) {
    (void)id;
    (void)op;
    (void)dest;
    (void)dev;
    g_notes++;
    snprintf(g_note_src, sizeof g_note_src, "%s", src);
}

static int rpc_rename(const uint8_t who[32], const char *from, const char *to, char *cause) {
    uint8_t req[2300], out[512];
    ava1_fs_rename_t q;
    ava1_w_t w;
    size_t ol = 0;
    int st;
    memset(&q, 0, sizeof q);
    q.from = (const uint8_t *)from;
    q.from_len = (uint16_t)strlen(from);
    q.to = (const uint8_t *)to;
    q.to_len = (uint16_t)strlen(to);
    ava1_w_init(&w, req, sizeof req);
    if (ava1_fs_rename_encode(&q, &w) != 0) return -99;
    st = lease_guard_rpc(AVA1_METHOD_FS_RENAME, req, (uint32_t)w.len, who, out, sizeof out, &ol);
    if (cause) {
        memcpy(cause, out, ol);
        cause[ol] = 0;
    }
    return st;
}

static int rpc_run(const uint8_t who[32], int op, const char *field, const char *path, char *cause) {
    uint8_t req[2300], out[512];
    char args[1200];
    ava1_job_run_t q;
    ava1_w_t w;
    size_t ol = 0;
    int st;
    snprintf(args, sizeof args, "{\"%s\":\"%s\"}", field, path);
    memset(&q, 0, sizeof q);
    q.op = (uint8_t)op;
    q.job_id[0] = 9;
    q.args = (const uint8_t *)args;
    q.args_len = (uint32_t)strlen(args);
    ava1_w_init(&w, req, sizeof req);
    if (ava1_job_run_encode(&q, &w) != 0) return -99;
    st = lease_guard_rpc(AVA1_METHOD_JOB_RUN, req, (uint32_t)w.len, who, out, sizeof out, &ol);
    if (cause) {
        memcpy(cause, out, ol);
        cause[ol] = 0;
    }
    return st;
}

static int rpc_delete(const uint8_t who[32], const char *path, char *cause) {
    return rpc_run(who, AVA1_JOB_OP_DELETE, "path", path, cause);
}

static int rpc_copy(const uint8_t who[32], const char *src, const char *dest, uint32_t flags, uint8_t jid) {
    uint8_t req[2300], out[512];
    ava1_job_copy_t q;
    ava1_w_t w;
    size_t ol = 0;
    memset(&q, 0, sizeof q);
    q.job_id[0] = jid;
    q.src = (const uint8_t *)src;
    q.src_len = (uint16_t)strlen(src);
    q.dest = (const uint8_t *)dest;
    q.dest_len = (uint16_t)strlen(dest);
    q.flags = flags;
    ava1_w_init(&w, req, sizeof req);
    if (ava1_job_copy_encode(&q, &w) != 0) return -99;
    return lease_guard_rpc(AVA1_METHOD_JOB_COPY, req, (uint32_t)w.len, who, out, sizeof out, &ol);
}

static int rpc_unregister(const uint8_t who[32], const char *tid) {
    uint8_t req[512], out[512];
    char body[128];
    ava1_mgmt_text_t q;
    ava1_w_t w;
    size_t ol = 0;
    snprintf(body, sizeof body, "{\"title_id\":\"%s\"}", tid);
    memset(&q, 0, sizeof q);
    q.body = (const uint8_t *)body;
    q.body_len = (uint32_t)strlen(body);
    ava1_w_init(&w, req, sizeof req);
    if (ava1_mgmt_text_encode(&q, &w) != 0) return -99;
    return lease_guard_rpc(AVA1_METHOD_APP_UNREGISTER, req, (uint32_t)w.len, who, out, sizeof out, &ol);
}

static void test_guard(void) {
    char cause[512];
    lease_owner_t up, con = owner("console", "inst:4");
    lease_req_t k[3];
    lease_hit_t hit, warn[4];
    uint64_t id;
    int nw;
    setup();
    memset(KEY_A, 0xaa, 32);
    memset(KEY_B, 0xbb, 32);
    lease_guard_set_job_note(on_note);
    g_notes = 0;
    /* an engine upload (implicit, device B's key) into /data/games/X */
    memset(g_impl, 0, sizeof g_impl);
    g_impl[0].req = req("path:/data/games/X", LEASE_WRITE);
    snprintf(g_impl[0].owner.device, sizeof g_impl[0].owner.device, "%s",
             "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    snprintf(g_impl[0].label, sizeof g_impl[0].label, "Uploading X");
    g_nimpl = 1;
    up = g_impl[0].owner;
    (void)up;
    /* Minion deletes the folder above it: refused, with a readable cause for any app */
    CHECK(rpc_delete(PAGE, "/data/games", cause) == (int)AVA1_ERR_BUSY);
    CHECK(!strncmp(cause, "path_writing: X is still being copied", 37));
    /* an app renames it: refused; renames elsewhere pass */
    CHECK(rpc_rename(KEY_A, "/data/games/X", "/data/games/Y", cause) == (int)AVA1_ERR_BUSY);
    CHECK(rpc_rename(KEY_A, "/data/other", "/data/other2", cause) == -1);
    /* copying it out is a read: allowed (the copy may be incomplete; that is a warning only) */
    CHECK(rpc_copy(KEY_A, "/data/games/X", "/mnt/usb0/X", 0, 1) == -1);
    CHECK(g_notes == 1 && !strcmp(g_note_src, "/data/games/X"));
    /* moving it is a change: refused */
    CHECK(rpc_copy(KEY_A, "/data/games/X", "/data/games2", AVA1_JF_MOVE, 2) == (int)AVA1_ERR_BUSY);
    CHECK(g_notes == 1);
    g_nimpl = 0;
    CHECK(rpc_delete(PAGE, "/data/games", cause) == -1); /* the upload ended */
    /* an app installs a package in parts (#1317): its own hold on the install slot does not stop it,
     * another device's does, and the job is noted under the first part */
    {
        lease_owner_t app = owner("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "w1");
        memcpy(g_online[0], app.device, 65); /* a hold lapses with its device's connection */
        k[0] = req("slot:install", 0);
        CHECK(leases_take(k, 1, &app, "Installing", 90, 0, &id, &hit, warn, 4, &nw) == 1);
        CHECK(rpc_run(KEY_B, AVA1_JOB_OP_PKG_INSTALL, "parts_of", "/mnt/usb0/G_0.pkg", cause) == (int)AVA1_ERR_BUSY);
        CHECK(rpc_run(KEY_A, AVA1_JOB_OP_PKG_INSTALL, "parts_of", "/mnt/usb0/G_0.pkg", cause) == -1);
        CHECK(!strcmp(g_note_src, "/mnt/usb0/G_0.pkg"));
        CHECK(leases_release(id, &app) == 1);
        memcpy(g_online[0], DEV_A, 65);
    }
    /* Minion installs a title (console-held): an app unregister of that title and a delete of its
     * package are refused; the same device's engine passes its own explicit lease */
    k[0] = req("slot:install", 0);
    k[1] = req("title:PPSA05555", 0);
    k[2] = req("path:/mnt/usb0/pkgs/game.pkg", LEASE_READ);
    CHECK(leases_take(k, 3, &con, "Installing Game", 90, 0, &id, &hit, warn, 4, &nw) == 1);
    CHECK(rpc_unregister(KEY_A, "ppsa05555") == (int)AVA1_ERR_BUSY);
    CHECK(rpc_unregister(KEY_A, "PPSA06666") == -1);
    CHECK(rpc_delete(KEY_A, "/mnt/usb0/PKGS", cause) == (int)AVA1_ERR_BUSY); /* exFAT folds case */
    CHECK(strstr(cause, "path_reading: This PS5") == cause);
    CHECK(rpc_delete(PAGE, "/mnt/usb0/pkgs/game.pkg", cause) == (int)AVA1_ERR_BUSY); /* the page too */
    /* an install whose path no lease can name (a share URL, a relative path): the install slot and
     * the title still count (a bad path key used to switch the whole check off) */
    {
        const char *odd[1] = { "smb://nas/games/x.pkg" };
        const char *rel[1] = { "games/x.pkg" };
        CHECK(lease_guard_check(LEASE_OP_INSTALL, odd, 1, "", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                                "*", &hit, cause, sizeof cause, NULL, 0) == 1);
        CHECK(lease_guard_check(LEASE_OP_INSTALL, rel, 1, "", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                                "*", &hit, cause, sizeof cause, NULL, 0) == 1);
    }
    {
        lease_owner_t eng = owner("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "win1");
        lease_req_t mine = req("path:/data/organize", LEASE_CHANGE);
        uint64_t mid;
        snprintf(g_online[2], 65, "%s", eng.device);
        g_nonline = 3;
        CHECK(leases_take(&mine, 1, &eng, "Organizing", 90, 0, &mid, &hit, warn, 4, &nw) == 1);
        CHECK(rpc_rename(KEY_A, "/data/organize/a", "/data/organize/b", cause) == -1);       /* its own */
        CHECK(rpc_rename(KEY_B, "/data/organize/a", "/data/organize/b", cause) == (int)AVA1_ERR_BUSY);
        CHECK(lease_path_in_use("/data/organize/a/b", &hit) && !strcmp(hit.token, "path_changing"));
        CHECK(!lease_path_in_use("/data/unrelated", NULL));
    }
    /* Library care's share delete (webui_care_delete) takes a change lease on the file as its check,
     * then asks /api/smb/delete, which checks the same key for the page. Held across that call it
     * refused the delete itself ("This PS5 is moving or deleting dup.bin right now", 13.1.0 hardware
     * test), so care releases it first: while held the page check refuses, once released it passes,
     * and another device's lease still refuses. */
    {
        const lease_owner_t care = { "minion", LEASE_DEVICE_CONSOLE, "", "library-care" };
        lease_owner_t other = owner(DEV_B, "app1");
        const char *share[1] = { "share:smb://nas/games/care/b/dup.bin" };
        lease_req_t ck = req(share[0], LEASE_CHANGE);
        uint64_t cid, oid;
        CHECK(leases_take(&ck, 1, &care, "Deleting", 0, 0, &cid, &hit, NULL, 0, NULL) == 1);
        CHECK(lease_guard_check(LEASE_OP_DELETE, share, 1, NULL, LEASE_DEVICE_CONSOLE, "page", &hit, cause, sizeof cause,
                                NULL, 0) == 1);
        CHECK(leases_release(cid, &care) == 1);
        CHECK(lease_guard_check(LEASE_OP_DELETE, share, 1, NULL, LEASE_DEVICE_CONSOLE, "page", &hit, cause, sizeof cause,
                                NULL, 0) == 0);
        snprintf(g_online[3], 65, "%s", other.device);
        g_nonline = 4;
        ck = req(share[0], LEASE_READ);
        CHECK(leases_take(&ck, 1, &other, "Copying dup.bin", 90, 0, &oid, &hit, NULL, 0, NULL) == 1);
        CHECK(lease_guard_check(LEASE_OP_DELETE, share, 1, NULL, LEASE_DEVICE_CONSOLE, "page", &hit, cause, sizeof cause,
                                NULL, 0) == 1);
        (void)leases_release(oid, &other);
    }
    /* A page install while another device installs: the cause names it, so Minion's queue says who
     * it waits for (it said only "another install" while the engine held the slot, 13.1.0 hardware
     * test); the console's own work and the same title keep their causes. */
    {
        lease_owner_t eng = owner(DEV_B, "install:1");
        lease_req_t slot = req("slot:install", 0);
        const char *none[1] = { "" };
        char who[64];
        uint64_t sid;
        lease_hit_t h;
        CHECK(leases_release(id, NULL) == 1); /* Minion's install above has ended */
        snprintf(g_online[3], 65, "%s", eng.device);
        g_nonline = 4;
        CHECK(leases_take(&slot, 1, &eng, "Installing FAKE99270", 90, 0, &sid, &hit, NULL, 0, NULL) == 1);
        CHECK(lease_guard_check(LEASE_OP_INSTALL, none, 0, "", LEASE_DEVICE_CONSOLE, "page", &h, NULL, 0, NULL, 0) == 1);
        CHECK(!strcmp(lease_install_cause(&h, who, sizeof who), "pkg_install_busy_by"));
        CHECK(who[0] && !strcmp(who, h.device_name));
        CHECK(!strcmp(lease_install_cause(&h, NULL, 0), "pkg_install_busy")); /* nowhere to name it */
        (void)leases_release(sid, &eng);
        memset(&h, 0, sizeof h);
        snprintf(h.owner.device, sizeof h.owner.device, "%s", LEASE_DEVICE_CONSOLE);
        snprintf(h.device_name, sizeof h.device_name, "This PS5");
        CHECK(!strcmp(lease_install_cause(&h, who, sizeof who), "pkg_install_busy") && !who[0]);
        h.token = "title_busy";
        CHECK(!strcmp(lease_install_cause(&h, who, sizeof who), "title_busy"));
        CHECK(!strcmp(lease_install_cause(NULL, who, sizeof who), "pkg_install_busy"));
    }
    /* a method that is not guarded, or a body that does not decode, passes untouched */
    {
        uint8_t out[64];
        size_t ol = 0;
        CHECK(lease_guard_rpc(AVA1_METHOD_FS_LIST, (const uint8_t *)"x", 1, KEY_A, out, sizeof out, &ol) == -1);
        CHECK(lease_guard_rpc(AVA1_METHOD_FS_RENAME, (const uint8_t *)"x", 1, KEY_A, out, sizeof out, &ol) == -1);
    }
    lease_guard_set_job_note(NULL);
}

/* #1080: the app takes its "install" turn (the mesh lock, aliased to slot:install as its window)
 * before it asks its engine to install; the engine then takes the install's own lease from the same
 * device. Taken as another client ("install:<job>"), the window's turn refused it: "Another install is
 * running on this PS5" with nothing installing. Taken as the asking window (the request's
 * lease_client), it is that window's own work; another window or device is still refused. */
static void test_window_turn_then_engine_install(void) {
    lease_owner_t win = owner(DEV_A, "k3x9q2l0m1lz8w");
    lease_owner_t eng_old = owner(DEV_A, "install:1796357145-2");
    lease_owner_t eng = owner(DEV_A, "k3x9q2l0m1lz8w");
    lease_owner_t other_win = owner(DEV_A, "w9"), phone = owner(DEV_B, "w2");
    lease_req_t turn = req("slot:install", 0), k[2];
    lease_hit_t hit, warn[4];
    uint64_t turn_id = 0, id = 0, id2 = 0;
    int nw;
    setup();
    snprintf(eng_old.surface, sizeof eng_old.surface, "engine");
    snprintf(eng_old.job, sizeof eng_old.job, "1796357145-2");
    snprintf(eng.surface, sizeof eng.surface, "engine");
    snprintf(eng.job, sizeof eng.job, "1796357145-2");
    CHECK(leases_take(&turn, 1, &win, "Installing Game", 90, 0, &turn_id, &hit, warn, 4, &nw) == 1);
    k[0] = req("slot:install", 0);
    k[1] = req("title:FAKE99271", 0);
    /* the old owner: refused by its own window's turn, the holder being this very device */
    CHECK(leases_take(k, 2, &eng_old, "Installing FAKE99271", 90, 0, &id, &hit, warn, 4, &nw) == 0);
    CHECK(!strcmp(hit.token, "install_busy") && !strcmp(hit.device_name, "Desktop") && hit.id == turn_id);
    /* as the asking window: its own turn */
    CHECK(leases_take(k, 2, &eng, "Installing FAKE99271", 90, 0, &id, &hit, warn, 4, &nw) == 1);
    /* the window renews or takes its turn again while the install runs: still its own */
    CHECK(leases_renew(turn_id, &win, 90) == 1);
    CHECK(leases_check(&turn, 1, &win, &hit, warn, 4, &nw) == LEASE_OK);
    /* anyone else still waits: another window of the same computer, another device */
    CHECK(leases_take(&turn, 1, &other_win, "", 90, 0, &id2, &hit, warn, 4, &nw) == 0 &&
          !strcmp(hit.token, "install_busy"));
    CHECK(leases_take(&turn, 1, &phone, "", 90, 0, &id2, &hit, warn, 4, &nw) == 0 &&
          !strcmp(hit.token, "install_busy"));
}

/* #1101: a finished job holds nothing even inside the grace a just-noted job gets */
/* An engine holds the slot for its install and then asks for the installer: its own lease must not
 * count as "someone installs", or the older daemon is never replaced. Anyone else's does. */
static void test_installer_for_the_holder(void) {
    lease_owner_t eng = owner(DEV_A, "k3x9q2l0m1lz8w");
    lease_req_t slot = req("slot:install", 0);
    lease_hit_t hit, warn[4];
    uint64_t id = 0;
    int nw;
    setup();
    CHECK(lease_install_by_other(DEV_A) == 0); /* nobody installs */
    CHECK(leases_take(&slot, 1, &eng, "Installing Game", 90, 0, &id, &hit, warn, 4, &nw) == 1);
    CHECK(lease_install_by_other(DEV_A) == 0);
    CHECK(lease_install_by_other(DEV_B) == 1);
    CHECK(lease_install_by_other("") == 1 && lease_install_by_other(NULL) == 1);
    /* the holder's own, and a job of another device beside it (a copy started on the PS5's page) */
    memset(&g_impl[0], 0, sizeof g_impl[0]);
    g_impl[0].req = req("slot:install", LEASE_EXCLUSIVE);
    g_impl[0].owner = owner(DEV_B, "");
    snprintf(g_impl[0].owner.job, sizeof g_impl[0].owner.job, "job-b");
    g_nimpl = 1;
    CHECK(lease_install_by_other(DEV_A) == 1);
    g_nimpl = 0;
    CHECK(leases_release(id, &eng) == 1);
    CHECK(lease_install_by_other(DEV_B) == 0);
}

static void test_note_live(void) {
    CHECK(leases_note_live(100, 3000, 0, 0) == 1);  /* noted, not in the table yet: held */
    CHECK(leases_note_live(100, 3000, 0, 1) == 0);  /* the table shows it finished: not held */
    CHECK(leases_note_live(5000, 3000, 1, 0) == 1); /* running past the grace: held */
    CHECK(leases_note_live(5000, 3000, 0, 0) == 0); /* past the grace, not running: not held */
}

/* #1101 on 13.1.6: a delete's implicit lease, synced into the table while the delete ran, refused
 * the upload into its folder that came right after it (the upload's quick check reads the table as
 * it is). leases_drop_job, called when the delete ends, frees the folder at once. */
static void test_drop_job(void) {
    lease_req_t w = req("path:/data/ps5upload/save_mount", LEASE_WRITE);
    setup();
    memset(g_impl, 0, sizeof g_impl);
    g_impl[0].req = req("path:/data/ps5upload/save_mount/memory.dat", LEASE_CHANGE);
    snprintf(g_impl[0].owner.device, sizeof g_impl[0].owner.device, "%s", DEV_B);
    snprintf(g_impl[0].owner.job, sizeof g_impl[0].owner.job, "00aa");
    g_impl[1].req = req("path:/data/other", LEASE_CHANGE);
    snprintf(g_impl[1].owner.device, sizeof g_impl[1].owner.device, "%s", DEV_B);
    snprintf(g_impl[1].owner.job, sizeof g_impl[1].owner.job, "00bb");
    g_nimpl = 2;
    leases_refresh();
    g_nimpl = 0; /* the hook would no longer report it, but nothing has synced since */
    CHECK(leases_check_quick(&w, 1) == LEASE_CONFLICT); /* the bug: the stale lease refuses */
    CHECK(leases_drop_job("00aa") == 1);
    CHECK(leases_check_quick(&w, 1) != LEASE_CONFLICT);
    CHECK(leases_count() == 1); /* another job's lease stays */
    CHECK(leases_drop_job("00aa") == 0 && leases_drop_job("") == 0 && leases_drop_job(NULL) == 0);
}

/* #1101 on 13.1.36: a table sync between a delete's start and its own check put the delete's lease
 * there, and the delete refused itself. Its own lease is now not in its way; another job's is. */
static void test_quick_self(void) {
    lease_req_t w = req("path:/data/ps5upload/save_mount/memory.dat", LEASE_WRITE);
    lease_owner_t self;
    setup();
    memset(&self, 0, sizeof self);
    snprintf(self.device, sizeof self.device, "%s", DEV_B);
    snprintf(self.job, sizeof self.job, "00aa");
    memset(g_impl, 0, sizeof g_impl);
    g_impl[0].req = req("path:/data/ps5upload/save_mount/memory.dat", LEASE_CHANGE);
    snprintf(g_impl[0].owner.device, sizeof g_impl[0].owner.device, "%s", DEV_B);
    snprintf(g_impl[0].owner.job, sizeof g_impl[0].owner.job, "00aa");
    g_nimpl = 1;
    leases_refresh();
    CHECK(leases_check_quick(&w, 1) == LEASE_CONFLICT); /* the bug: the delete met itself */
    CHECK(leases_check_quick_self(&w, 1, &self) != LEASE_CONFLICT);
    g_impl[1].req = req("path:/data/ps5upload/save_mount", LEASE_CHANGE);
    snprintf(g_impl[1].owner.device, sizeof g_impl[1].owner.device, "%s", DEV_B);
    snprintf(g_impl[1].owner.job, sizeof g_impl[1].owner.job, "00bb");
    g_nimpl = 2;
    leases_refresh();
    CHECK(leases_check_quick_self(&w, 1, &self) == LEASE_CONFLICT); /* someone else holds the folder */
    g_nimpl = 0;
}

int main(void) {
    test_quick_self();
    test_note_live();
    test_drop_job();
    test_canon();
    test_overlap();
    test_modes();
    test_take_ttl_fence();
    test_console_and_paths();
    test_full();
    test_implicit();
    test_own_job();
    test_window_turn_then_engine_install();
    test_installer_for_the_holder();
    test_waiting();
    test_json();
    test_guard();
    if (g_fail) return 1;
    printf("lease selftest: ok\n");
    return 0;
}
