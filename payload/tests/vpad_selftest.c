/* Host-side tests for Play Together's virtual controllers (vpad.c) over a fake /dev/hid: the
 * request layouts the console takes; open, resume and busy; who a pad is made for; seq ordering and
 * the batch; the watchdog resting a silent pad once and removing an abandoned one (by hand and on
 * its own thread); close; output; status; and the helper stopping.
 * Build: see the root Makefile test-payload. */
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "vpad.h"
#include "vpad_insert_abi.h"
#include "ps5_firmware.h"

static int failures = 0;

#define CHECK(expr)                                                 \
    do {                                                            \
        if (!(expr)) {                                              \
            fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #expr); \
            failures++;                                             \
        }                                                           \
    } while (0)

#define B(s) s, strlen(s)
#define HAS(s) (strstr(g_out, s) != NULL)

static char g_out[VPAD_OUT_MAX];

#define TOK_A "0123456789abcdef0123456789abcdef"
#define TOK_B "fedcba9876543210fedcba9876543210"

/* ---- a fake /dev/hid that keeps what each pad was sent ---- */

#define MAXH 16
typedef struct {
    int live;
    uint32_t user;
    uint8_t cls, subtype;
    uint8_t block[VPAD_BLOCK]; /* the last state inserted */
    int inserts;
    int deleted;
} fake_pad_t;

static pthread_mutex_t f_mtx = PTHREAD_MUTEX_INITIALIZER;
static fake_pad_t f_pads[MAXH];
static int f_next_handle = 1, f_next_fd = 100;
static int f_open_err, f_add_err, f_insert_err, f_output_err;
static int f_opens, f_closes, f_adds, f_deletes;
static unsigned long f_expect_insert = VPAD_IOCTL_INSERT, f_last_insert;
static int f_old_tries; /* 24-byte inserts sent */
static uint8_t f_motors[2] = {10, 20}, f_color[3] = {1, 2, 3};

static void fake_reset(void) {
    pthread_mutex_lock(&f_mtx);
    memset(f_pads, 0, sizeof f_pads);
    f_next_handle = 1;
    f_open_err = f_add_err = f_insert_err = f_output_err = 0;
    f_opens = f_closes = f_adds = f_deletes = 0;
    f_expect_insert = VPAD_IOCTL_INSERT;
    f_last_insert = 0;
    pthread_mutex_unlock(&f_mtx);
}

static int f_open(void) {
    if (f_open_err) return f_open_err;
    f_opens++;
    return f_next_fd++;
}
static void f_close(int fd) {
    (void)fd;
    f_closes++;
}
static uint64_t rd64(const uint8_t *p) {
    uint64_t v;
    memcpy(&v, p, 8);
    return v;
}
static uint32_t rd32(const uint8_t *p) {
    uint32_t v;
    memcpy(&v, p, 4);
    return v;
}
static int f_ioctl(int fd, unsigned long req, void *arg) {
    const uint8_t *a = arg;
    int rc = 0;
    (void)fd;
    pthread_mutex_lock(&f_mtx);
    if (req == VPAD_IOCTL_ADD) {
        /* {u32 op = 3; pad; u64 desc*; u64 int* handle} */
        const uint8_t *desc = (const uint8_t *)(uintptr_t)rd64(a + 8);
        int *h = (int *)(uintptr_t)rd64(a + 16);
        f_adds++;
        if (rd32(a) != 3) rc = -EINVAL;
        else if (f_add_err) rc = f_add_err;
        else if (f_next_handle >= MAXH) rc = -ENOSPC;
        else {
            fake_pad_t *p = &f_pads[f_next_handle];
            memset(p, 0, sizeof *p);
            p->live = 1;
            p->cls = desc[0];
            p->user = rd32(desc + 0x1C);
            p->subtype = desc[0x20];
            *h = f_next_handle++;
        }
    } else if (req == VPAD_IOCTL_INSERT || req == VPAD_INSERT_IOCTL_403) {
        /* {u32 handle; pad; u64 state*; u8 0} */
        uint32_t h = rd32(a);
        f_last_insert = req;
        f_old_tries += req == VPAD_IOCTL_INSERT;
        if (req != f_expect_insert) rc = -EIO;
        else if (f_insert_err) rc = f_insert_err;
        else if (h >= MAXH || !f_pads[h].live) rc = -ENOENT;
        else {
            memcpy(f_pads[h].block, (const uint8_t *)(uintptr_t)rd64(a + 8), VPAD_BLOCK);
            f_pads[h].inserts++;
        }
    } else if (req == VPAD_IOCTL_DELETE) {
        /* {u8 op = 5; pad7; u32 handle} */
        uint32_t h = rd32(a + 8);
        f_deletes++;
        if (a[0] != 5 || h >= MAXH || !f_pads[h].live) rc = -EINVAL;
        else {
            f_pads[h].live = 0;
            f_pads[h].deleted = 1;
        }
    } else if (req == VPAD_IOCTL_OUTPUT) {
        /* {u32 handle; pad; u64 fields[12]}: motors is field 2, color field 3 */
        uint32_t h = rd32(a);
        if (f_output_err) rc = f_output_err;
        else if (h >= MAXH || !f_pads[h].live) rc = -ENOENT;
        else {
            memcpy((uint8_t *)(uintptr_t)rd64(a + 8 + 2 * 8), f_motors, 2);
            memcpy((uint8_t *)(uintptr_t)rd64(a + 8 + 3 * 8), f_color, 3);
            *(uint32_t *)(uintptr_t)rd64(a + 8) = 1;      /* flag_a */
            *(uint32_t *)(uintptr_t)rd64(a + 8 + 11 * 8) = 1; /* flag_b */
        }
    } else {
        rc = -ENOTTY;
    }
    pthread_mutex_unlock(&f_mtx);
    return rc;
}
static const vpad_hid_t FAKE = {f_open, f_ioctl, f_close};

static int g_picks;
static uint32_t g_pick_uid = 0x10000002;
static uint32_t pick(void) {
    g_picks++;
    return g_pick_uid;
}

static int vopen(const char *body, long long now) {
    return vpad_open_json(B(body), now, pick, g_out, sizeof g_out);
}
static int vstate(const char *body, long long now) {
    return vpad_state_json(B(body), now, g_out, sizeof g_out);
}
static int vstates(const char *body, long long now) {
    return vpad_states_json(B(body), now, g_out, sizeof g_out);
}
static int vhb(const char *body, long long now) {
    return vpad_hb_json(B(body), now, g_out, sizeof g_out);
}
static int vclose(const char *body, long long now) {
    return vpad_close_json(B(body), now, g_out, sizeof g_out);
}
static int voutput(const char *body, long long now) {
    return vpad_output_json(B(body), now, g_out, sizeof g_out);
}

/* The handle a slot's pad got, from the open answer. */
static int handle_from_answer(void) {
    const char *p = strstr(g_out, "\"handle\":");
    return p ? atoi(p + 9) : -1;
}

static float fl(const uint8_t *p) {
    float v;
    memcpy(&v, p, 4);
    return v;
}

static int block_is_neutral(const uint8_t *b) {
    return rd32(b + 0x0C) == 0 && b[0x10] == 128 && b[0x11] == 128 && b[0x12] == 128 && b[0x13] == 128 &&
           b[0x14] == 0 && b[0x15] == 0 && b[0x17] == 1 && b[0x1C] == 0 && fl(b + 0x78 + 12) == 1.0f &&
           fl(b + 0x88) == 0.0f && fl(b + 0x94 + 4) == 1.0f;
}

static void fresh(void) {
    vpad_set_hid(&FAKE); /* removes every pad and clears a stop */
    CHECK(vpad_set_firmware("unknown") == 0);
    fake_reset();
    g_picks = 0;
    g_pick_uid = 0x10000002;
}

/* ---- tests ---- */

static void test_encode(void) {
    vpad_state_t s;
    uint8_t b[VPAD_BLOCK];
    vpad_state_neutral(&s);
    vpad_state_encode(&s, b);
    CHECK(block_is_neutral(b));
    CHECK(fl(b + 0x78) == 0.0f && fl(b + 0x94) == 0.0f && fl(b + 0x94 + 8) == 0.0f);
    s.buttons = VPAD_BTN_CROSS | VPAD_BTN_PS;
    s.lx = 0;
    s.ly = 255;
    s.rx = 10;
    s.ry = 20;
    s.l2 = 30;
    s.r2 = 40;
    s.touch_n = 2;
    s.touch[0] = (vpad_touch_t){7, 1919, 1079};
    s.touch[1] = (vpad_touch_t){8, 0x1234, 2};
    s.gyro[2] = -1.5f;
    vpad_state_encode(&s, b);
    CHECK(rd32(b + 0x0C) == 0x14000u);
    CHECK(b[0x10] == 0 && b[0x11] == 255 && b[0x12] == 10 && b[0x13] == 20 && b[0x14] == 30 && b[0x15] == 40);
    CHECK(b[0x17] == 1 && b[0x1C] == 2);
    CHECK(b[0x20] == 7 && b[0x24] == (1919 & 0xFF) && b[0x25] == (1919 >> 8) && b[0x26] == (1079 & 0xFF) &&
          b[0x27] == (1079 >> 8));
    CHECK(b[0x28] == 8 && b[0x2C] == 0x34 && b[0x2D] == 0x12 && b[0x2E] == 2 && b[0x2F] == 0);
    CHECK(fl(b + 0x88 + 8) == -1.5f);
    /* more touches than the device takes are cut to two */
    s.touch_n = 9;
    vpad_state_encode(&s, b);
    CHECK(b[0x1C] == 2);
}

static void test_home_user(void) {
    char dir[] = "/tmp/vpad-home-XXXXXX", p[128];
    const char *names[] = {"zz", "10000002", "0000000a", "abc", "00000000", "1234567g"};
    CHECK(mkdtemp(dir) != NULL);
    for (size_t i = 0; i < sizeof names / sizeof names[0]; i++) {
        snprintf(p, sizeof p, "%s/%s", dir, names[i]);
        CHECK(mkdir(p, 0755) == 0);
    }
    CHECK(vpad_home_user(dir) == 0xa); /* the lowest real id; 0 and non-hex names are not users */
    for (size_t i = 0; i < sizeof names / sizeof names[0]; i++) {
        snprintf(p, sizeof p, "%s/%s", dir, names[i]);
        rmdir(p);
    }
    CHECK(vpad_home_user(dir) == 0);
    rmdir(dir);
    CHECK(vpad_home_user("/nonexistent-vpad-dir") == 0);
}

static void test_open_resume_busy(void) {
    int h;
    fresh();
    /* malformed */
    CHECK(vopen("{\"slot\":1,\"token\":\"" TOK_A "\"}", 0) > 0 && HAS("\"err\":\"bad_request\""));
    CHECK(vopen("{\"slot\":5,\"token\":\"" TOK_A "\"}", 0) > 0 && HAS("bad_request"));
    CHECK(vopen("{\"slot\":2,\"token\":\"0123\"}", 0) > 0 && HAS("bad_request"));
    CHECK(vopen("{\"slot\":2,\"token\":\"0123456789abcdef0123456789abcdeg\"}", 0) > 0 && HAS("bad_request"));
    CHECK(vopen("{\"slot\":2}", 0) > 0 && HAS("bad_request"));
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"user\":4294967296}", 0) > 0 && HAS("bad_request"));
    CHECK(f_adds == 0 && g_picks == 0);

    /* a named user: no pick */
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"user\":4660}", 1000) > 0);
    CHECK(HAS("\"ok\":true,\"slot\":2,") && HAS("\"user\":4660,\"resumed\":false"));
    h = handle_from_answer();
    CHECK(h > 0 && h < MAXH && g_picks == 0 && f_adds == 1 && f_opens == 1);
    CHECK(f_pads[h].live && f_pads[h].cls == 3 && f_pads[h].subtype == 1 && f_pads[h].user == 4660);
    CHECK(f_pads[h].inserts == 1 && block_is_neutral(f_pads[h].block)); /* made at rest */
    CHECK(vpad_open_count() == 1);

    /* the same token again (any case) resumes: nothing is made again */
    CHECK(vopen("{\"slot\":2,\"token\":\"0123456789ABCDEF0123456789ABCDEF\"}", 2000) > 0);
    CHECK(HAS("\"ok\":true") && HAS("\"resumed\":true") && handle_from_answer() == h);
    CHECK(f_adds == 1 && g_picks == 0);
    /* another token: busy, the pad untouched */
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_B "\"}", 2000) > 0 && HAS("\"err\":\"vpad_busy\""));
    CHECK(f_adds == 1 && f_pads[h].live);

    /* no user named: the foreground (pick) */
    CHECK(vopen("{\"slot\":3,\"token\":\"" TOK_B "\"}", 2000) > 0 && HAS("\"ok\":true") && HAS("\"user\":268435458"));
    CHECK(g_picks == 1 && f_adds == 2);
    /* nobody signed in */
    g_pick_uid = 0;
    CHECK(vopen("{\"slot\":4,\"token\":\"" TOK_B "\",\"user\":0}", 2000) > 0 && HAS("\"err\":\"vpad_no_user\""));
    CHECK(g_picks == 2 && f_adds == 2 && vpad_open_count() == 2);

    /* the device refuses */
    g_pick_uid = 7;
    f_open_err = -ENOENT;
    CHECK(vopen("{\"slot\":4,\"token\":\"" TOK_B "\"}", 2000) > 0 && HAS("\"err\":\"vpad_unsupported\",\"code\":-"));
    f_open_err = -EPERM;
    CHECK(vopen("{\"slot\":4,\"token\":\"" TOK_B "\"}", 2000) > 0 && HAS("\"err\":\"vpad_failed\",\"code\":-"));
    f_open_err = 0;
    f_add_err = -EINVAL;
    {
        int closes = f_closes;
        CHECK(vopen("{\"slot\":4,\"token\":\"" TOK_B "\"}", 2000) > 0 && HAS("\"err\":\"vpad_failed\""));
        CHECK(f_closes == closes + 1); /* the fd is not kept */
    }
    f_add_err = 0;
    CHECK(vpad_open_count() == 2);
    /* a third pad: all three players at once */
    CHECK(vopen("{\"slot\":4,\"token\":\"" TOK_B "\"}", 2000) > 0 && HAS("\"ok\":true") && vpad_open_count() == 3);
}

static void test_state_and_seq(void) {
    int h;
    fresh();
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"user\":1}", 0) > 0 && HAS("\"ok\":true"));
    h = handle_from_answer();
    /* not open, not the owner */
    CHECK(vstate("{\"slot\":3,\"token\":\"" TOK_A "\",\"seq\":1}", 10) > 0 && HAS("\"err\":\"vpad_not_open\""));
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_B "\",\"seq\":1}", 10) > 0 && HAS("\"err\":\"vpad_not_owner\""));
    CHECK(f_pads[h].inserts == 1);
    /* malformed */
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\"}", 10) > 0 && HAS("bad_request"));                    /* no seq */
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":1,\"lx\":256}", 10) > 0 && HAS("bad_request")); /* > 255 */
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":1,\"buttons\":4294967296}", 10) > 0 && HAS("bad_request"));
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":1,\"touch\":[{\"x\":1,\"y\":1},{\"x\":1,\"y\":1},{\"x\":1,\"y\":1}]}",
                 10) > 0 && HAS("bad_request"));
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":1,\"touch\":[{\"x\":70000,\"y\":1}]}", 10) > 0 &&
          HAS("bad_request"));
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":1,\"touch\":[1]}", 10) > 0 && HAS("bad_request"));
    CHECK(f_pads[h].inserts == 1);

    /* a full state */
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":5,\"buttons\":16384,\"lx\":0,\"ly\":255,\"rx\":1,\"ry\":2,"
                 "\"l2\":3,\"r2\":4,\"touch\":[{\"id\":1,\"x\":100,\"y\":200}, {\"id\":2,\"x\":300,\"y\":400}],"
                 "\"gyro\":[0.5, -0.25, 1e-1],\"accel\":[0,-9.5,0]}",
                 20) > 0);
    CHECK(strcmp(g_out, "{\"ok\":true,\"applied\":true}") == 0);
    CHECK(f_pads[h].inserts == 2);
    {
        const uint8_t *b = f_pads[h].block;
        CHECK(rd32(b + 0x0C) == VPAD_BTN_CROSS && b[0x10] == 0 && b[0x11] == 255 && b[0x12] == 1 && b[0x13] == 2 &&
              b[0x14] == 3 && b[0x15] == 4 && b[0x1C] == 2 && b[0x20] == 1 && b[0x24] == 100 && b[0x26] == 200 &&
              b[0x28] == 2 && b[0x2C] == (300 & 0xFF) && b[0x2D] == (300 >> 8));
        CHECK(fl(b + 0x88) == 0.5f && fl(b + 0x8C) == -0.25f && fl(b + 0x90) == 0.1f && fl(b + 0x98) == -9.5f);
    }
    /* the same seq and an older one are ignored */
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":5}", 30) > 0 && strcmp(g_out, "{\"ok\":true,\"applied\":false}") == 0);
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":4}", 30) > 0 && HAS("\"applied\":false"));
    CHECK(f_pads[h].inserts == 2 && rd32(f_pads[h].block + 0x0C) == VPAD_BTN_CROSS);
    /* a newer one with only some fields: the rest is at rest (a state is the whole controller) */
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":6,\"buttons\":1,\"touch\":null}", 40) > 0 &&
          HAS("\"applied\":true"));
    CHECK(rd32(f_pads[h].block + 0x0C) == 1 && f_pads[h].block[0x10] == 128 && f_pads[h].block[0x1C] == 0 &&
          fl(f_pads[h].block + 0x94 + 4) == 1.0f);
    /* a resume starts the seq over */
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\"}", 50) > 0 && HAS("\"resumed\":true"));
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":1}", 60) > 0 && HAS("\"applied\":true"));
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":1}", 60) > 0 && HAS("\"applied\":false"));
    /* the device refuses an insert: the seq is not used up */
    f_insert_err = -EIO;
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":2}", 70) > 0 && HAS("\"err\":\"vpad_failed\",\"code\":-"));
    /* …and in a batch, the item says its errno too */
    CHECK(vstates("{\"items\":[{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":2}]}", 70) > 0 &&
          HAS("\"failed\":[{\"slot\":2,\"err\":\"vpad_failed\",\"code\":-5}]"));
    f_insert_err = 0;
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":2}", 70) > 0 && HAS("\"applied\":true"));
    /* a bad motion block is dropped (held still), the rest of the state still goes */
    {
        static const char *bad[] = {"\"gyro\":[1,2]", "\"gyro\":[1,2,3,4]", "\"gyro\":[1,\"x\",3]",
                                    "\"gyro\":[1e7,0,0]", "\"accel\":[0,-2e6,0]", "\"gyro\":[1,2,3],\"accel\":[1e300,0,0]"};
        char body[256];
        for (int i = 0; i < (int)(sizeof bad / sizeof bad[0]); i++) {
            snprintf(body, sizeof body, "{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":%d,\"buttons\":16384,\"lx\":7,%s}",
                     10 + i, bad[i]);
            CHECK(vstate(body, 80) > 0 && HAS("\"applied\":true"));
            CHECK(rd32(f_pads[h].block + 0x0C) == VPAD_BTN_CROSS && f_pads[h].block[0x10] == 7);
            CHECK(fl(f_pads[h].block + 0x88) == 0.0f && fl(f_pads[h].block + 0x94) == 0.0f &&
                  fl(f_pads[h].block + 0x98) == 1.0f);
        }
    }
}

static void test_batch(void) {
    char body[VPAD_REQ_MAX];
    int at;
    fresh();
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"user\":1}", 0) > 0);
    CHECK(vopen("{\"slot\":3,\"token\":\"" TOK_B "\",\"user\":1}", 0) > 0);
    CHECK(vstates("{\"items\":[{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":1,\"buttons\":2},"
                  "{\"slot\":3,\"token\":\"" TOK_B "\",\"seq\":9},"
                  "{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":1},"
                  "{\"slot\":3,\"token\":\"" TOK_A "\",\"seq\":10},"
                  "{\"slot\":4,\"token\":\"" TOK_A "\",\"seq\":1}]}",
                  10) > 0);
    CHECK(strcmp(g_out, "{\"ok\":true,\"applied\":2,\"stale\":1,\"failed\":[{\"slot\":3,\"err\":\"vpad_not_owner\"},"
                        "{\"slot\":4,\"err\":\"vpad_not_open\"}]}") == 0);
    CHECK(vstates("{\"items\":[]}", 10) > 0 && strcmp(g_out, "{\"ok\":true,\"applied\":0,\"stale\":0,\"failed\":[]}") == 0);
    /* a bad motion block in one item drops only that block: both items apply */
    CHECK(vstates("{\"items\":[{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":50,\"gyro\":[1e9,0,0],\"buttons\":2},"
                  "{\"slot\":3,\"token\":\"" TOK_B "\",\"seq\":50,\"accel\":[0,1,0]}]}",
                  10) > 0);
    CHECK(strcmp(g_out, "{\"ok\":true,\"applied\":2,\"stale\":0,\"failed\":[]}") == 0);
    /* a malformed item refuses the whole batch, nothing applied */
    CHECK(vstates("{\"items\":[{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":51},{\"slot\":2}]}", 10) > 0 &&
          HAS("bad_request"));
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":51}", 10) > 0 && HAS("\"applied\":true"));
    CHECK(vstates("{\"items\":{}}", 10) > 0 && HAS("bad_request"));
    CHECK(vstates("{}", 10) > 0 && HAS("bad_request"));
    /* VPAD_MAX_BATCH fits, one more does not */
    at = snprintf(body, sizeof body, "{\"items\":[");
    for (int i = 0; i < VPAD_MAX_BATCH; i++)
        at += snprintf(body + at, sizeof body - (size_t)at, "%s{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":%d}",
                       i ? "," : "", 100 + i);
    snprintf(body + at, sizeof body - (size_t)at, "]}");
    CHECK(vstates(body, 20) > 0 && HAS("\"applied\":16,"));
    snprintf(body + at, sizeof body - (size_t)at, ",{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":999}]}");
    CHECK(vstates(body, 20) > 0 && HAS("bad_request"));
    /* every item failing still fits the answer */
    at = snprintf(body, sizeof body, "{\"items\":[");
    for (int i = 0; i < VPAD_MAX_BATCH; i++)
        at += snprintf(body + at, sizeof body - (size_t)at, "%s{\"slot\":3,\"token\":\"" TOK_A "\",\"seq\":1}", i ? "," : "");
    snprintf(body + at, sizeof body - (size_t)at, "]}");
    CHECK(vstates(body, 20) > 0 && HAS("\"applied\":0,\"stale\":0,\"failed\":[{") && HAS("}]}"));
}

static void test_watchdog_by_hand(void) {
    int h, h3;
    const long long t0 = 100000;
    fresh();
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"user\":1}", t0) > 0);
    h = handle_from_answer();
    /* a pad made at rest is not rested again */
    CHECK(vpad_tick(t0 + 1000) == 0 && f_pads[h].inserts == 1);
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":1,\"buttons\":16384,\"lx\":0}", t0 + 1000) > 0);
    CHECK(f_pads[h].inserts == 2);
    /* 400 ms of silence is still fine, 401 rests it, once */
    CHECK(vpad_tick(t0 + 1400) == 0);
    CHECK(vpad_tick(t0 + 1401) == 1 && block_is_neutral(f_pads[h].block) && f_pads[h].inserts == 3);
    CHECK(vpad_tick(t0 + 1500) == 0 && vpad_tick(t0 + 5000) == 0 && f_pads[h].inserts == 3);
    CHECK(vpad_status_json(t0 + 5000, g_out, sizeof g_out) > 0 && HAS("\"neutral\":true,\"neutral_ms\":3599"));
    CHECK(vhb("{\"slot\":2,\"token\":\"" TOK_A "\"}", t0 + 5000) > 0 && HAS("{\"ok\":true,\"neutral\":true,\"has_user\":null,\"user\":0,\"made_for\":") && HAS("\"seen_ms\":-1}"));
    /* the next state takes over again */
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":2,\"buttons\":16384}", t0 + 6000) > 0 && HAS("\"applied\":true"));
    CHECK(rd32(f_pads[h].block + 0x0C) == VPAD_BTN_CROSS);
    CHECK(vpad_status_json(t0 + 6000, g_out, sizeof g_out) > 0 && HAS("\"neutral\":false,\"neutral_ms\":0"));
    /* a plain hb does not hold the state, a "live" one does */
    CHECK(vhb("{\"slot\":2,\"token\":\"" TOK_A "\"}", t0 + 6300) > 0 && HAS("\"neutral\":false"));
    CHECK(vpad_tick(t0 + 6401) == 1);
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":3,\"buttons\":16384}", t0 + 7000) > 0);
    CHECK(vhb("{\"slot\":2,\"token\":\"" TOK_A "\",\"live\":true}", t0 + 7300) > 0);
    CHECK(vpad_tick(t0 + 7401) == 0 && rd32(f_pads[h].block + 0x0C) == VPAD_BTN_CROSS);
    CHECK(vpad_tick(t0 + 7701) == 1);
    CHECK(vhb("{\"slot\":2,\"token\":\"" TOK_A "\",\"live\":7}", t0 + 7800) > 0 && HAS("bad_request"));
    CHECK(vhb("{\"slot\":2,\"token\":\"" TOK_B "\"}", t0 + 7800) > 0 && HAS("vpad_not_owner"));
    CHECK(vhb("{\"slot\":3,\"token\":\"" TOK_A "\"}", t0 + 7800) > 0 && HAS("vpad_not_open"));
    CHECK(vhb("{\"slot\":2,\"token\":\"" TOK_A "\"}", t0 + 7800) > 0 && HAS("\"ok\":true"));

    /* removal: 90 s after the last open, state or hb (a refused hb does not count) */
    CHECK(vopen("{\"slot\":3,\"token\":\"" TOK_B "\",\"user\":1}", t0 + 7300) > 0);
    h3 = handle_from_answer();
    CHECK(vpad_tick(t0 + 7300 + 90000) == 0);
    CHECK(vpad_tick(t0 + 7300 + 90001) == 100 + 0 && !f_pads[h3].live && f_pads[h3].deleted);
    CHECK(block_is_neutral(f_pads[h3].block));
    CHECK(f_pads[h].live); /* its last hb was at +7800 */
    CHECK(vpad_tick(t0 + 7800 + 90001) == 100 && !f_pads[h].live && block_is_neutral(f_pads[h].block));
    CHECK(vpad_open_count() == 0 && f_closes == 2);
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":9}", t0 + 200000) > 0 && HAS("vpad_not_open"));
    /* the slot is free for anyone */
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_B "\",\"user\":1}", t0 + 200000) > 0 && HAS("\"resumed\":false"));
}

static void test_close_output_status(void) {
    int h;
    fresh();
    CHECK(vopen("{\"slot\":4,\"token\":\"" TOK_A "\",\"user\":9}", 1000) > 0);
    h = handle_from_answer();
    /* output */
    CHECK(voutput("{\"slot\":4}", 1100) > 0 &&
          strcmp(g_out, "{\"ok\":true,\"slot\":4,\"motors\":[10,20],\"color\":[1,2,3]}") == 0);
    f_motors[0] = 255;
    f_color[2] = 200;
    CHECK(voutput("{\"slot\":4}", 1100) > 0 && HAS("\"motors\":[255,20],\"color\":[1,2,200]"));
    CHECK(voutput("{\"slot\":3}", 1100) > 0 && HAS("vpad_not_open"));
    CHECK(voutput("{\"slot\":9}", 1100) > 0 && HAS("bad_request"));
    f_output_err = -EIO;
    CHECK(voutput("{\"slot\":4}", 1100) > 0 && HAS("\"err\":\"vpad_failed\""));
    f_output_err = 0;

    /* status */
    CHECK(vstate("{\"slot\":4,\"token\":\"" TOK_A "\",\"seq\":1}", 1200) > 0);
    CHECK(vpad_status_json(1500, g_out, sizeof g_out) > 0);
    CHECK(HAS("{\"ok\":true,\"slots\":[{\"slot\":2,\"player\":2,\"open\":false},{\"slot\":3,\"player\":3,\"open\":false},"
              "{\"slot\":4,\"player\":4,\"open\":true,\"owner\":\""));
    CHECK(HAS("\"user\":9,\"since_ms\":500,\"last_state_ms\":300,\"neutral\":false,\"neutral_ms\":0,\"bound\":0,"
              "\"taken\":1,\"refused\":0,\"last_err\":0,\"has_user\":null,\"seen_user\":0,\"seen_ms\":-1,\"seen_code\":0}]}"));
    /* a state the console refuses is counted with its errno (the helper log says so too) */
    f_insert_err = -EIO;
    CHECK(vstate("{\"slot\":4,\"token\":\"" TOK_A "\",\"seq\":2}", 1300) > 0 && HAS("vpad_failed"));
    CHECK(vstate("{\"slot\":4,\"token\":\"" TOK_A "\",\"seq\":3}", 1300) > 0 && HAS("vpad_failed"));
    f_insert_err = 0;
    CHECK(vpad_status_json(1500, g_out, sizeof g_out) > 0 && HAS("\"taken\":1,\"refused\":2,\"last_err\":-5,\"has_user\":null"));
    CHECK(!HAS(TOK_A) && !HAS("0123456789")); /* the token never shows */
    {
        char tiny[16];
        CHECK(vpad_status_json(1500, tiny, sizeof tiny) == -1);
        CHECK(vpad_state_json(B("{\"slot\":4,\"token\":\"" TOK_A "\",\"seq\":1}"), 1500, tiny, 8) == -1);
    }

    /* close: only the owner; a free slot is fine */
    CHECK(vclose("{\"slot\":4,\"token\":\"" TOK_B "\"}", 1600) > 0 && HAS("vpad_not_owner") && f_pads[h].live);
    CHECK(vclose("{\"slot\":4}", 1600) > 0 && HAS("bad_request"));
    CHECK(vclose("{\"slot\":4,\"token\":\"" TOK_A "\"}", 1600) > 0 && strcmp(g_out, "{\"ok\":true}") == 0);
    CHECK(!f_pads[h].live && f_pads[h].deleted && block_is_neutral(f_pads[h].block) && f_closes == 1);
    CHECK(vclose("{\"slot\":4,\"token\":\"" TOK_A "\"}", 1700) > 0 && strcmp(g_out, "{\"ok\":true}") == 0);
    CHECK(f_deletes == 1);
    CHECK(vpad_status_json(1700, g_out, sizeof g_out) > 0 && HAS("{\"slot\":4,\"player\":4,\"open\":false}]}"));
}

static void test_stop(void) {
    fresh();
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"user\":1}", 0) > 0);
    CHECK(vopen("{\"slot\":3,\"token\":\"" TOK_B "\",\"user\":1}", 0) > 0);
    vpad_stop();
    CHECK(vpad_open_count() == 0 && f_deletes == 2 && f_closes == 2);
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"user\":1}", 10) > 0 && HAS("\"err\":\"vpad_stopping\""));
    vpad_stop(); /* again: nothing to do */
    CHECK(f_deletes == 2);
    vpad_set_hid(&FAKE); /* clears the stop */
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"user\":1}", 10) > 0 && HAS("\"ok\":true"));
    vpad_set_hid(&FAKE); /* replacing the device layer removes the pad first */
    CHECK(vpad_open_count() == 0 && f_deletes == 3);
}

/* The watchdog thread rests a silent pad on its own (real clock). */
static void test_watchdog_thread(void) {
    int h;
    char body[160];
    fresh();
    vpad_test_no_watchdog(0);
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"user\":1}", vpad_now_ms()) > 0);
    h = handle_from_answer();
    snprintf(body, sizeof body, "{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":1,\"buttons\":%u}", VPAD_BTN_CROSS);
    long long t0 = vpad_now_ms();
    CHECK(vstate(body, t0) > 0 && HAS("\"applied\":true"));
    usleep(200 * 1000);
    {
        uint32_t held = rd32(f_pads[h].block + 0x0C);
        /* Still held, unless a loaded runner slept past the rest time (then resting is right). */
        if (vpad_now_ms() - t0 <= VPAD_NEUTRAL_MS) CHECK(held == VPAD_BTN_CROSS);
    }
    for (int i = 0; i < 40 && !block_is_neutral(f_pads[h].block); i++) usleep(50 * 1000);
    CHECK(block_is_neutral(f_pads[h].block));
    CHECK(vclose("{\"slot\":2,\"token\":\"" TOK_A "\"}", vpad_now_ms()) > 0 && HAS("\"ok\":true"));
    /* The thread ends with no pad open. Wait for it (a slow runner can take more than one step):
     * a thread still alive here reads the real clock and removes the next test's pads, which
     * use a fake clock at 0. */
    for (int i = 0; i < 100 && vpad_test_watchdog_running(); i++) usleep(20 * 1000);
    CHECK(!vpad_test_watchdog_running());
    vpad_test_no_watchdog(1);
}

/* Three players' states at once from three threads, with status and output polls in between. */
typedef struct {
    int slot;
    const char *tok;
} hammer_arg_t;
static void *hammer(void *p) {
    const hammer_arg_t *a = p;
    char body[192], out[VPAD_OUT_MAX];
    for (int i = 1; i <= 2000; i++) {
        snprintf(body, sizeof body, "{\"slot\":%d,\"token\":\"%s\",\"seq\":%d,\"buttons\":%d}", a->slot, a->tok, i, i & 0xFF);
        if (vpad_state_json(B(body), 0, out, sizeof out) <= 0 || !strstr(out, "\"applied\":true")) return (void *)1;
        if (i % 100 == 0) {
            (void)vpad_status_json(0, out, sizeof out);
            snprintf(body, sizeof body, "{\"slot\":%d}", a->slot);
            (void)vpad_output_json(B(body), 0, out, sizeof out);
        }
    }
    return NULL;
}
static void test_threads(void) {
    static const char *toks[3] = {TOK_A, TOK_B, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"};
    pthread_t t[3];
    hammer_arg_t a[3];
    void *r;
    char body[96];
    fresh();
    for (int i = 0; i < 3; i++) {
        a[i].slot = 2 + i;
        a[i].tok = toks[i];
        snprintf(body, sizeof body, "{\"slot\":%d,\"token\":\"%s\",\"user\":1}", a[i].slot, a[i].tok);
        CHECK(vopen(body, 0) > 0 && HAS("\"ok\":true"));
    }
    for (int i = 0; i < 3; i++) CHECK(pthread_create(&t[i], NULL, hammer, &a[i]) == 0);
    for (int i = 0; i < 3; i++) {
        CHECK(pthread_join(t[i], &r) == 0 && r == NULL);
    }
    for (int h = 1; h <= 3; h++) CHECK(f_pads[h].inserts == 2001 && f_pads[h].block[0x0C] == (2000 & 0xFF));
    vpad_stop();
}

/* ---- Play Together's "Guests play as": a fake companion (the binder) ---- */

static const char *fb_hold = "running";
static uint32_t fb_signed[4] = {0x2000, 0x3000, 0x10000002, 0};
static int fb_unknown, fb_bind_rc, fb_code, fb_binds, fb_holds, fb_stop_in_bind;
static uint32_t fb_fg = 0x10000002, fb_owner_shift;
static int fb_last_handle = -1, fb_forgot[8], fb_nforgot;
static uint32_t fb_last_user, fb_last_age;

static const char *fb_hold_fn(void) {
    fb_holds++;
    return fb_hold;
}
static int fb_signed_in(uint32_t user, int *fg) {
    if (fb_unknown) return -1;
    *fg = user == fb_fg;
    for (int i = 0; fb_signed[i]; i++)
        if (fb_signed[i] == user) return 1;
    return 0;
}
static int fb_bind(int handle, uint32_t user, uint32_t age_ms, int *code, uint32_t *owner) {
    fb_binds++;
    fb_last_handle = handle;
    fb_last_user = user;
    fb_last_age = age_ms;
    /* the pad is there and published while the companion answers */
    pthread_mutex_lock(&f_mtx);
    CHECK(handle > 0 && handle < MAXH && f_pads[handle].live && f_pads[handle].inserts >= 1);
    pthread_mutex_unlock(&f_mtx);
    if (fb_stop_in_bind) vpad_stop();
    *code = fb_code;
    *owner = fb_bind_rc == 0 ? user : user + fb_owner_shift;
    return fb_bind_rc;
}
static void fb_forget(int handle) {
    if (fb_nforgot < 8) fb_forgot[fb_nforgot++] = handle;
}
/* Who the console has on each pad (the companion's OWNERS): by handle; fo_rc a failed read. */
static uint32_t fo_owner[MAXH];
static int fo_code[MAXH], fo_rc, fo_reads, fo_last_n, fo_stop_in_read;
static int fb_owners(const int *handles, int n, int *codes, uint32_t *owners) {
    fo_reads++;
    fo_last_n = n;
    if (fo_stop_in_read) vpad_stop();
    if (fo_rc) return fo_rc;
    for (int i = 0; i < n; i++) {
        CHECK(handles[i] > 0 && handles[i] < MAXH);
        codes[i] = fo_code[handles[i]];
        owners[i] = fo_owner[handles[i]];
    }
    return 0;
}
static const vpad_binder_t FB = {fb_hold_fn, fb_signed_in, fb_bind, fb_forget, fb_owners};
static const vpad_binder_t FB_NO_READ = {fb_hold_fn, fb_signed_in, fb_bind, fb_forget, NULL};

static void fb_reset(void) {
    fb_hold = "running";
    fb_unknown = fb_bind_rc = fb_code = fb_binds = fb_holds = fb_stop_in_bind = fb_nforgot = 0;
    fb_fg = 0x10000002;
    fb_owner_shift = 0;
    fb_last_handle = -1;
}

/* A pad asked for a user: made for that user and seated by the companion at once, never the
 * foreground user in its place; refused with nothing made when the companion is not up, the user is
 * not signed in (or the console does not say), or it is the user in front without the host's
 * confirmation; a failed bind keeps the pad (the console asks); resume, status, close and the
 * companion heartbeat. */
static void test_bind(void) {
    int h, n;
    fresh();
    fb_reset();
    vpad_set_binder(NULL);
    /* no binder (a helper without the companion) */
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"bind_user\":8192}", 0) > 0 &&
          HAS("\"err\":\"vpad_bind_unavailable\",\"companion\":\"off\""));
    CHECK(vhb("{\"companion\":true}", 0) > 0 && HAS("\"companion\":\"off\",\"bind\":false"));
    vpad_set_binder(&FB);
    /* malformed: 0 and "nobody" are no user */
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"bind_user\":0}", 0) > 0 && HAS("bad_request"));
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"bind_user\":4294967295}", 0) > 0 && HAS("bad_request"));
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"bind_user\":8192,\"bind_owner\":1}", 0) > 0 &&
          HAS("bad_request"));
    /* the companion on its way, or without the bus: nothing made, no foreground pick */
    fb_hold = "starting";
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"bind_user\":8192}", 0) > 0 &&
          HAS("\"err\":\"vpad_bind_starting\""));
    fb_hold = "no_bind";
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"bind_user\":8192}", 0) > 0 &&
          HAS("\"err\":\"vpad_bind_unavailable\",\"companion\":\"no_bind\""));
    fb_hold = "running";
    /* not signed in, or the console does not say */
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"bind_user\":16384}", 0) > 0 &&
          HAS("\"err\":\"vpad_bind_signed_out\""));
    fb_unknown = 1;
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"bind_user\":8192}", 0) > 0 &&
          HAS("\"err\":\"vpad_bind_unknown\""));
    fb_unknown = 0;
    /* the user in front (the owner) only with the host's confirmation */
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"bind_user\":268435458}", 0) > 0 &&
          HAS("\"err\":\"vpad_bind_owner\""));
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"bind_user\":268435458,\"bind_owner\":false}", 0) > 0 &&
          HAS("\"err\":\"vpad_bind_owner\""));
    CHECK(f_adds == 0 && g_picks == 0 && fb_binds == 0 && vpad_open_count() == 0);

    /* seated: made for that user, bound right after the add, never the foreground pick */
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"bind_user\":8192,\"user\":7}", 1000) > 0);
    CHECK(HAS("\"ok\":true,\"slot\":2,") && HAS("\"user\":8192") && HAS("\"bound\":true,\"bind_code\":0,\"owner\":8192"));
    h = handle_from_answer();
    CHECK(h > 0 && f_pads[h].user == 8192 && fb_last_handle == h && fb_last_user == 8192 && fb_last_age < 1000);
    CHECK(g_picks == 0 && fb_binds == 1);
    CHECK(vpad_status_json(1000, g_out, sizeof g_out) > 0 && HAS("\"bound\":8192"));
    /* a resume says it is still seated, and seats nothing again */
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\",\"bind_user\":8192}", 2000) > 0 &&
          HAS("\"resumed\":true,\"bound\":true"));
    CHECK(fb_binds == 1 && f_adds == 1);
    /* the owner, confirmed by the host */
    CHECK(vopen("{\"slot\":3,\"token\":\"" TOK_B "\",\"bind_user\":268435458,\"bind_owner\":true}", 0) > 0 &&
          HAS("\"bound\":true"));
    /* a bind that fails: the pad stays, unbound (the console will ask), with the code */
    fb_bind_rc = -1;
    fb_code = (int)0x809b0005u;
    fb_owner_shift = 1;
    CHECK(vopen("{\"slot\":4,\"token\":\"" TOK_B "\",\"bind_user\":12288}", 0) > 0);
    CHECK(HAS("\"ok\":true") && HAS("\"bound\":false,\"bind_code\":-2137325563,\"owner\":12289"));
    n = handle_from_answer();
    CHECK(n > 0 && f_pads[n].live && f_pads[n].user == 12288 && g_picks == 0);
    /* a resume reports the owner the console named, not the bound user (none here) */
    CHECK(vopen("{\"slot\":4,\"token\":\"" TOK_B "\",\"bind_user\":12288}", 0) > 0 &&
          HAS("\"resumed\":true,\"bound\":false,\"bind_code\":-2137325563,\"owner\":12289"));
    CHECK(fb_binds == 3 && handle_from_answer() == n);
    CHECK(vpad_open_count() == 3);
    /* close: a pad asked for a user is forgotten by the companion; one that was not is not */
    CHECK(vclose("{\"slot\":2,\"token\":\"" TOK_A "\"}", 0) > 0 && HAS("\"ok\":true"));
    CHECK(fb_nforgot == 1 && fb_forgot[0] == h);
    CHECK(vclose("{\"slot\":4,\"token\":\"" TOK_B "\"}", 0) > 0 && fb_nforgot == 2 && fb_forgot[1] == n);
    fb_bind_rc = 0;
    fb_owner_shift = 0;
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\"}", 0) > 0 && HAS("\"ok\":true") && !HAS("\"bound\""));
    CHECK(vclose("{\"slot\":2,\"token\":\"" TOK_A "\"}", 0) > 0 && fb_nforgot == 2);
    /* the companion heartbeat (no slot): its state, and whether binds can be done */
    CHECK(vhb("{\"companion\":true}", 0) > 0 && HAS("\"ok\":true,\"companion\":\"running\",\"bind\":true"));
    fb_hold = "starting";
    CHECK(vhb("{\"companion\":true}", 0) > 0 && HAS("\"companion\":\"starting\",\"bind\":false"));
    fb_hold = "running";
    CHECK(vhb("{\"companion\":true,\"slot\":2}", 0) > 0 && HAS("bad_request")); /* a slot's hb needs a token */
    /* the helper stopping while the companion answers: no pad answered as made */
    fb_stop_in_bind = 1;
    CHECK(vopen("{\"slot\":4,\"token\":\"" TOK_B "\",\"bind_user\":12288}", 0) > 0 && HAS("\"err\":\"vpad_stopping\""));
    CHECK(vpad_open_count() == 0);
    vpad_set_binder(NULL);
    fresh();
}

/* Who is on each pad: nothing known before a reading (has_user null, user 0, seen_ms -1); nobody
 * picked yet (false); a user picked (true, that user); a failed read is null again; a pad closed
 * meanwhile keeps nothing; the readings ride in vpad.hb, vpad.status and vpad_seats, and the
 * companion is held for each reading. */
static void test_owners(void) {
    int h2, h3;
    vpad_seat_t seats[VPAD_SLOTS];
    fresh();
    fb_reset();
    memset(fo_owner, 0, sizeof fo_owner);
    memset(fo_code, 0, sizeof fo_code);
    fo_rc = fo_reads = fo_stop_in_read = 0;
    vpad_set_binder(&FB);
    CHECK(vpad_read_owners(100) == 0 && fo_reads == 0); /* no pad: nothing asked */
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\"}", 0) > 0);
    h2 = handle_from_answer();
    CHECK(vopen("{\"slot\":3,\"token\":\"" TOK_B "\"}", 0) > 0);
    h3 = handle_from_answer();
    /* not read yet */
    CHECK(vhb("{\"slot\":2,\"token\":\"" TOK_A "\"}", 10) > 0 &&
          HAS("\"has_user\":null,\"user\":0,\"made_for\":") && HAS("\"seen_ms\":-1"));
    CHECK(vpad_status_json(10, g_out, sizeof g_out) > 0 && HAS("\"has_user\":null,\"seen_user\":0,\"seen_ms\":-1"));
    /* nobody picked on either */
    fb_holds = 0;
    CHECK(vpad_read_owners(1000) == 2 && fo_last_n == 2 && fb_holds == 1);
    CHECK(vhb("{\"slot\":2,\"token\":\"" TOK_A "\"}", 1250) > 0 &&
          HAS("\"has_user\":false,\"user\":0,\"made_for\":268435458,\"seen_ms\":250"));
    /* a user picked on player 3's pad */
    fo_owner[h3] = 0x2000;
    CHECK(vpad_read_owners(2000) == 2);
    CHECK(vhb("{\"slot\":3,\"token\":\"" TOK_B "\"}", 2000) > 0 && HAS("\"has_user\":true,\"user\":8192,\"made_for\":268435458,\"seen_ms\":0"));
    CHECK(vhb("{\"slot\":2,\"token\":\"" TOK_A "\"}", 2000) > 0 && HAS("\"has_user\":false"));
    CHECK(vpad_status_json(2000, g_out, sizeof g_out) > 0 &&
          HAS("\"has_user\":true,\"seen_user\":8192,\"seen_ms\":0,\"seen_code\":0") &&
          HAS("\"has_user\":false,\"seen_user\":0,\"seen_ms\":0,\"seen_code\":0"));
    vpad_seats(seats);
    CHECK(seats[0].slot == 2 && seats[0].open && seats[0].handle == h2 && seats[0].has_user == 0 && seats[0].user == 0);
    CHECK(seats[1].slot == 3 && seats[1].open && seats[1].has_user == 1 && seats[1].user == 0x2000);
    CHECK(seats[2].slot == 4 && !seats[2].open && seats[2].handle == -1 && seats[2].has_user == -1);
    /* the console's own answer before anyone picked (measured on the Pro): the owner is the user the
     * pad was made for. Not a pick: has_user stays false, the user is reported */
    fo_owner[h2] = 0x10000002;
    CHECK(vpad_read_owners(2500) == 2);
    CHECK(vhb("{\"slot\":2,\"token\":\"" TOK_A "\"}", 2500) > 0 &&
          HAS("\"has_user\":false,\"user\":268435458,\"made_for\":268435458"));
    vpad_seats(seats);
    CHECK(seats[0].has_user == 0 && seats[0].user == 0x10000002 && seats[0].made_for == 0x10000002);
    /* one pad the bus does not answer for: that one is unknown, the other still read */
    fo_code[h2] = (int)0x809b0005u;
    CHECK(vpad_read_owners(3000) == 2);
    CHECK(vhb("{\"slot\":2,\"token\":\"" TOK_A "\"}", 3000) > 0 && HAS("\"has_user\":null,\"user\":0"));
    CHECK(vpad_status_json(3000, g_out, sizeof g_out) > 0 && HAS("\"seen_code\":-2137325563"));
    fo_code[h2] = 0;
    /* the companion away: every pad unknown, with its code */
    fo_rc = -20;
    CHECK(vpad_read_owners(4000) == -1);
    CHECK(vhb("{\"slot\":3,\"token\":\"" TOK_B "\"}", 4000) > 0 && HAS("\"has_user\":null,\"user\":0"));
    CHECK(vpad_status_json(4000, g_out, sizeof g_out) > 0 && HAS("\"seen_code\":-20"));
    fo_rc = 0;
    CHECK(vpad_read_owners(5000) == 2);
    CHECK(vhb("{\"slot\":3,\"token\":\"" TOK_B "\"}", 5000) > 0 && HAS("\"has_user\":true,\"user\":8192"));
    /* a pad that goes while the companion answers keeps nothing; a new pad in that slot starts unknown */
    fo_stop_in_read = 1;
    (void)vpad_read_owners(6000);
    fo_stop_in_read = 0;
    CHECK(vpad_open_count() == 0);
    fresh();
    vpad_set_binder(&FB);
    CHECK(vopen("{\"slot\":3,\"token\":\"" TOK_B "\"}", 0) > 0);
    CHECK(vhb("{\"slot\":3,\"token\":\"" TOK_B "\"}", 10) > 0 && HAS("\"has_user\":null"));
    /* a binder that cannot read (an older companion build): nothing asked, still null */
    vpad_set_binder(&FB_NO_READ);
    fo_reads = 0;
    CHECK(vpad_read_owners(7000) == 0 && fo_reads == 0);
    CHECK(vhb("{\"slot\":3,\"token\":\"" TOK_B "\"}", 7000) > 0 && HAS("\"has_user\":null"));
    (void)h2;
    vpad_set_binder(NULL);
    fresh();
}

static void test_fw403_insert(void) {
    char firmware[32];
    fresh();
    ps5_firmware_from_kernel("FreeBSD 11.0-RELEASE-p0 #1 releases/04.03: build", firmware, sizeof firmware);
    CHECK(strcmp(firmware, "4.03") == 0);
    CHECK(vpad_set_firmware(firmware) == 0);
    f_expect_insert = VPAD_INSERT_IOCTL_403;
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\"}", 0) > 0);
    CHECK(f_last_insert == VPAD_INSERT_IOCTL_403 && f_pads[1].inserts == 1);
    CHECK(block_is_neutral(f_pads[1].block));
    CHECK(vpad_set_firmware("13.60") == -EBUSY);
    CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":1,\"buttons\":16384}", 1) > 0);
    CHECK(f_last_insert == VPAD_INSERT_IOCTL_403 && rd32(f_pads[1].block + 0x0C) == VPAD_BTN_CROSS);
    vpad_stop();
    CHECK(f_deletes == 1 && f_pads[1].live == 0);
    fresh();
    CHECK(vpad_set_firmware("13.60") == 0);
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\"}", 0) > 0);
    CHECK(f_last_insert == VPAD_IOCTL_INSERT);
    vpad_stop();
    fresh();
    CHECK(vpad_set_firmware(NULL) == 0);
    CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\"}", 0) > 0);
    CHECK(f_last_insert == VPAD_IOCTL_INSERT);
    vpad_stop();
    fresh();
}

/* 4.xx/5.xx other than 4.03: the 24-byte request first, the 16-byte one only when refused. */
static void test_old_firmware_tries_both(void) {
    static const char *const OLD[] = {"4.00", "4.50", "4.51", "5.00", "5.10", "5.50"};
    static const char *const NEWER[] = {"6.00", "9.60", "13.60", "40.00", "unknown", "4", "", NULL};
    for (size_t i = 0; i < sizeof OLD / sizeof OLD[0]; i++) {
        /* refuses the 24-byte one: the open itself finds the other, and it stays */
        fresh();
        CHECK(vpad_set_firmware(OLD[i]) == 0);
        f_expect_insert = VPAD_INSERT_IOCTL_403;
        CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\"}", 0) > 0 && f_pads[1].inserts == 1);
        f_old_tries = 0;
        CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":1,\"buttons\":16384}", 1) > 0);
        CHECK(rd32(f_pads[1].block + 0x0C) == VPAD_BTN_CROSS && f_old_tries == 0);
        vpad_stop();
        /* takes the 24-byte one: the 16-byte one is never sent, even when a later one fails */
        fresh();
        CHECK(vpad_set_firmware(OLD[i]) == 0);
        CHECK(vopen("{\"slot\":2,\"token\":\"" TOK_A "\"}", 0) > 0 && f_pads[1].inserts == 1);
        f_insert_err = -EIO;
        CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":1}", 1) > 0 && HAS("\"code\":-5"));
        CHECK(f_last_insert == VPAD_IOCTL_INSERT);
        vpad_stop();
        /* refuses both: the first refusal's code, and no wrong choice is kept */
        fresh();
        CHECK(vpad_set_firmware(OLD[i]) == 0);
        f_insert_err = -EIO;
        (void)vopen("{\"slot\":2,\"token\":\"" TOK_A "\"}", 0);
        f_insert_err = 0;
        CHECK(vstate("{\"slot\":2,\"token\":\"" TOK_A "\",\"seq\":1}", 1) > 0 && !HAS("\"err\""));
        CHECK(f_last_insert == VPAD_IOCTL_INSERT);
        vpad_stop();
    }
    for (size_t i = 0; i < sizeof NEWER / sizeof NEWER[0]; i++) {
        fresh();
        CHECK(vpad_set_firmware(NEWER[i]) == 0);
        f_insert_err = -EIO;
        (void)vopen("{\"slot\":2,\"token\":\"" TOK_A "\"}", 0);
        CHECK(f_last_insert == VPAD_IOCTL_INSERT);
        vpad_stop();
    }
    fresh();
}

int main(void) {
    vpad_test_no_watchdog(1);
    test_encode();
    test_home_user();
    test_open_resume_busy();
    test_state_and_seq();
    test_fw403_insert();
    test_old_firmware_tries_both();
    test_batch();
    test_watchdog_by_hand();
    test_close_output_status();
    test_stop();
    test_watchdog_thread();
    test_threads();
    test_bind();
    test_owners();
    if (failures) {
        fprintf(stderr, "vpad selftest: %d failure(s)\n", failures);
        return 1;
    }
    printf("vpad selftest: ok\n");
    return 0;
}
