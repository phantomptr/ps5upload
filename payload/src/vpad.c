/* Play Together's virtual controllers (Players 2-4): see include/vpad.h.
 *
 * The /dev/hid requests (ADD, INSERT, DELETE and OUTPUT, the description and state block layouts,
 * the output fields) are from ProsperoSunshine (https://github.com/Darkatek7/ProsperoSunshine,
 * Darkatek7), src/platform/ps5/pad.c, GPL-3.0-only, itself derived from ps5-mcp's RemoteEye. They
 * are written anew here, around slots, owners and a watchdog of our own. Seating a pad in a chosen
 * user right after its add (bind_user: the add's handle is the bus's device id, bound within
 * milliseconds so the console never asks) follows the same project's PR #33
 * (src/platform/ps5/profile_seat.c, measured on 10.20); the bind itself runs in the vinput
 * companion (src/vinput_companion.c). This file is GPL-3.0-only
 * (ps5upload is GPL-3.0-or-later, which takes it in as GPL-3.0); see LICENSES/README.md. */
#include "vpad.h"
#include "vpad_insert_abi.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <time.h>
#include <unistd.h>

#include "proc_identity.h"
#include "webui_codec.h"

/* ── /dev/hid ─────────────────────────────────────────────────────────────────────────────────── */

static int hid_open(void) {
    int fd = open("/dev/hid", O_RDONLY);
    return fd >= 0 ? fd : (errno ? -errno : -EIO);
}
static int hid_ioctl(int fd, unsigned long req, void *arg) {
    return ioctl(fd, req, arg) == 0 ? 0 : (errno ? -errno : -EIO);
}
static void hid_close(int fd) {
    close(fd);
}
static const vpad_hid_t HID = {hid_open, hid_ioctl, hid_close};

/* The requests; each one's size is the one its ioctl number carries (bits 16-28). */
typedef struct {
    uint32_t op; /* 3: add a device */
    uint32_t pad;
    uint64_t desc;       /* -> VPAD_BLOCK bytes: class @0, user id @0x1C, subtype @0x20 */
    uint64_t handle_out; /* -> int */
} add_req_t;
typedef struct {
    uint32_t handle;
    uint32_t pad;
    uint64_t state; /* -> VPAD_BLOCK bytes, the whole state */
    uint8_t zero;
    uint8_t pad2[7];
} insert_req_t;
typedef struct {
    uint8_t op; /* 5: remove a device */
    uint8_t pad[7];
    uint32_t handle;
    uint32_t pad2;
} delete_req_t;
typedef struct {
    uint32_t handle;
    uint32_t pad;
    /* -> flag_a (u32), flags (u8[2]), motors (u8[2]), color (u8[3]), triggers (u8[24]), six u32
     * values, flag_b (u32): the kernel writes each through its own pointer. */
    uint64_t fields[12];
} output_req_t;
_Static_assert(sizeof(add_req_t) == ((VPAD_IOCTL_ADD >> 16) & 0x1FFF), "ADD request size");
_Static_assert(sizeof(insert_req_t) == ((VPAD_IOCTL_INSERT >> 16) & 0x1FFF), "INSERT request size");
_Static_assert(sizeof(delete_req_t) == ((VPAD_IOCTL_DELETE >> 16) & 0x1FFF), "DELETE request size");
_Static_assert(sizeof(output_req_t) == ((VPAD_IOCTL_OUTPUT >> 16) & 0x1FFF), "OUTPUT request size");

#define DESC_CLASS 0x00
#define DESC_USER 0x1C
#define DESC_SUBTYPE 0x20
#define ST_BUTTONS 0x0C
#define ST_STICKS 0x10
#define ST_TRIGGERS 0x14
#define ST_PRESENT 0x17
#define ST_TOUCH_N 0x1C
#define ST_TOUCH 0x20
#define ST_TOUCH_SIZE 8
#define ST_ORIENTATION 0x78
#define ST_GYRO 0x88
#define ST_ACCEL 0x94

/* ── State blocks ─────────────────────────────────────────────────────────────────────────────── */

void vpad_state_neutral(vpad_state_t *s) {
    memset(s, 0, sizeof *s);
    s->lx = s->ly = s->rx = s->ry = 128;
    s->accel[1] = 1.0f;
}

static void put_u16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
}

void vpad_state_encode(const vpad_state_t *s, uint8_t block[VPAD_BLOCK]) {
    static const float orientation[4] = {0.0f, 0.0f, 0.0f, 1.0f};
    uint8_t n = s->touch_n > VPAD_MAX_TOUCH ? VPAD_MAX_TOUCH : s->touch_n;
    memset(block, 0, VPAD_BLOCK);
    block[ST_BUTTONS] = (uint8_t)s->buttons;
    block[ST_BUTTONS + 1] = (uint8_t)(s->buttons >> 8);
    block[ST_BUTTONS + 2] = (uint8_t)(s->buttons >> 16);
    block[ST_BUTTONS + 3] = (uint8_t)(s->buttons >> 24);
    block[ST_STICKS] = s->lx;
    block[ST_STICKS + 1] = s->ly;
    block[ST_STICKS + 2] = s->rx;
    block[ST_STICKS + 3] = s->ry;
    block[ST_TRIGGERS] = s->l2;
    block[ST_TRIGGERS + 1] = s->r2;
    block[ST_PRESENT] = 1;
    block[ST_TOUCH_N] = n;
    for (uint8_t i = 0; i < n; i++) {
        uint8_t *t = block + ST_TOUCH + i * ST_TOUCH_SIZE;
        t[0] = s->touch[i].id;
        put_u16(t + 4, s->touch[i].x);
        put_u16(t + 6, s->touch[i].y);
    }
    /* The console is little-endian like every host the tests run on: floats go in as they are. */
    memcpy(block + ST_ORIENTATION, orientation, sizeof orientation);
    memcpy(block + ST_GYRO, s->gyro, sizeof s->gyro);
    memcpy(block + ST_ACCEL, s->accel, sizeof s->accel);
}

/* ── Slots ────────────────────────────────────────────────────────────────────────────────────── */

typedef struct {
    int open;
    int fd;
    int handle;
    uint32_t user;
    char token[VPAD_TOKEN_HEX + 1];
    int have_seq;
    uint64_t seq;           /* the last applied state's */
    vpad_state_t last;      /* the owner's last state */
    long long opened_ms;
    long long last_state_ms; /* -1: none yet */
    long long last_live_ms;  /* the last state or "live" hb: the neutral timer */
    long long last_alive_ms; /* the last open, state or hb: the removal timer */
    long long neutral_ms;
    int neutral; /* at rest since neutral_ms (made so, or rested by the watchdog) */
    /* Play Together's "Guests play as": the user the pad was asked to be seated in (0: none, the
     * console asks), and the one it is seated in (0: not, or not yet). */
    uint32_t bind_user, bound;
    int bind_code;
    /* Who the console says owned the pad when it was seated (the companion's answer): what a resume
     * reports as `owner` again, never the bound user in its place. */
    uint32_t bind_owner;
    /* For the helper log (a guest whose presses do nothing): states the console took and refused,
     * the last refusal's errno, and when one was last logged (at most one line a minute). */
    unsigned taken, refused, resumes;
    int last_err;
    long long refuse_logged_ms, resume_logged_ms;
    /* Who the console has on the pad now (vpad_read_owners): seen_ms the last reading's time (0:
     * none yet), seen_ok whether it was read, seen_user its owner (0: nobody yet), seen_code the
     * answer (0, or the Sony / companion code). Logged when it changes. */
    long long seen_ms;
    int seen_ok, seen_code;
    uint32_t seen_user;
} slot_t;

#define VPAD_REFUSE_LOG_MS 60000

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static slot_t g_slots[VPAD_SLOTS];
static const vpad_hid_t *g_hid = &HID;
static const vpad_binder_t *g_binder;
static int g_stopped;
static unsigned long g_insert_ioctl = VPAD_IOCTL_INSERT;
static int g_insert_try_both; /* 4.xx/5.xx until the console takes one of the two requests */
static int g_wd_running;
static int g_no_watchdog;

long long vpad_now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static int player_of(const slot_t *s) {
    return (int)(s - g_slots) + VPAD_FIRST_SLOT;
}

static int insert_as_locked(slot_t *s, unsigned long req, const uint8_t block[VPAD_BLOCK]) {
    insert_req_t r;
    if (req == VPAD_INSERT_IOCTL_403) {
        vpad_insert_403_t legacy = {0};
        legacy.handle = (uint32_t)s->handle;
        legacy.state = (uint64_t)(uintptr_t)block;
        return g_hid->ioctl_hid(s->fd, req, &legacy);
    }
    memset(&r, 0, sizeof r);
    r.handle = (uint32_t)s->handle;
    r.state = (uint64_t)(uintptr_t)block;
    return g_hid->ioctl_hid(s->fd, req, &r);
}

static int insert_locked(slot_t *s, const vpad_state_t *st) {
    uint8_t block[VPAD_BLOCK];
    int rc;
    vpad_state_encode(st, block);
    rc = insert_as_locked(s, g_insert_ioctl, block);
    if (!g_insert_try_both) return rc;
    if (rc == 0) {
        g_insert_try_both = 0; /* taken: this is the one for good */
        return 0;
    }
    if (insert_as_locked(s, VPAD_INSERT_IOCTL_403, block) != 0) return rc; /* the first refusal's code */
    g_insert_ioctl = VPAD_INSERT_IOCTL_403;
    g_insert_try_both = 0;
    fprintf(stderr, "[vpad] controller input: refused (errno %d), taken as the 16-byte request: using that one\n", rc);
    return 0;
}

static int rest_locked(slot_t *s) {
    vpad_state_t st;
    vpad_state_neutral(&st);
    return insert_locked(s, &st);
}

/* Puts the pad at rest, removes it and frees the slot. Lock held. */
static void remove_locked(slot_t *s, const char *why) {
    delete_req_t d;
    int rc;
    if (!s->open) return;
    (void)rest_locked(s); /* nothing held when it goes */
    memset(&d, 0, sizeof d);
    d.op = 5;
    d.handle = (uint32_t)s->handle;
    rc = g_hid->ioctl_hid(s->fd, VPAD_IOCTL_DELETE, &d);
    g_hid->close_hid(s->fd);
    /* Its handle may be the next pad's: the companion must not keep it in the old user. */
    if (s->bind_user && g_binder && g_binder->forget) g_binder->forget(s->handle);
    fprintf(stderr, "[vpad] player %d: pad %d removed (%s)%s\n", player_of(s), s->handle, why,
            rc ? " (the console refused the removal)" : "");
    memset(s, 0, sizeof *s);
    s->fd = -1;
}

static void remove_all_locked(const char *why) {
    for (int i = 0; i < VPAD_SLOTS; i++) remove_locked(&g_slots[i], why);
}

static int open_count_locked(void) {
    int n = 0;
    for (int i = 0; i < VPAD_SLOTS; i++) n += g_slots[i].open;
    return n;
}

int vpad_set_firmware(const char *firmware) {
    pthread_mutex_lock(&g_lock);
    if (open_count_locked()) {
        pthread_mutex_unlock(&g_lock);
        return -EBUSY;
    }
    g_insert_ioctl = vpad_insert_ioctl_for_firmware(firmware);
    g_insert_try_both = vpad_insert_try_both(firmware);
    pthread_mutex_unlock(&g_lock);
    return 0;
}

static int tick_locked(long long now_ms) {
    int rested = 0, removed = 0;
    for (int i = 0; i < VPAD_SLOTS; i++) {
        slot_t *s = &g_slots[i];
        if (!s->open) continue;
        if (now_ms - s->last_alive_ms > VPAD_IDLE_DELETE_MS) {
            remove_locked(s, "no heartbeat for 90 s");
            removed++;
            continue;
        }
        if (!s->neutral && now_ms - s->last_live_ms > VPAD_NEUTRAL_MS) {
            int rc = rest_locked(s);
            s->neutral = 1;
            s->neutral_ms = now_ms;
            rested++;
            fprintf(stderr, "[vpad] player %d: no input for %lld ms: at rest%s\n", player_of(s),
                    now_ms - s->last_live_ms, rc ? " (insert failed)" : "");
        }
    }
    return rested + 100 * removed;
}

static void *watchdog_main(void *arg) {
    long long next_read = 0;
    (void)arg;
    proc_name_set_self(PS5UPLOAD2_PROC_NAME);
    for (;;) {
        long long now;
        usleep(VPAD_WATCHDOG_STEP_MS * 1000u);
        pthread_mutex_lock(&g_lock);
        now = vpad_now_ms();
        (void)tick_locked(now);
        if (!open_count_locked()) {
            g_wd_running = 0;
            pthread_mutex_unlock(&g_lock);
            return NULL;
        }
        pthread_mutex_unlock(&g_lock);
        /* Who is on each pad: outside the lock (the companion answers within 200 ms, and the
         * other players' input must not wait for it). */
        if (now >= next_read) {
            next_read = now + VPAD_OWNER_READ_MS;
            (void)vpad_read_owners(now);
        }
    }
}

/* Runs the watchdog while a pad is open (it ends itself once none is). Lock held. */
static void watchdog_ensure_locked(void) {
    pthread_t t;
    pthread_attr_t attr;
    if (g_wd_running || g_no_watchdog) return;
    if (pthread_attr_init(&attr) != 0) return;
    (void)pthread_attr_setstacksize(&attr, 64u * 1024u);
    (void)pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    if (pthread_create(&t, &attr, watchdog_main, NULL) == 0) g_wd_running = 1;
    pthread_attr_destroy(&attr);
    /* No thread: pads still go on close and when the helper stops; vpad.status shows the ages. */
}

void vpad_set_hid(const vpad_hid_t *h) {
    pthread_mutex_lock(&g_lock);
    remove_all_locked("device layer replaced");
    g_hid = h ? h : &HID;
    g_stopped = 0;
    pthread_mutex_unlock(&g_lock);
}

void vpad_set_binder(const vpad_binder_t *b) {
    pthread_mutex_lock(&g_lock);
    g_binder = b;
    pthread_mutex_unlock(&g_lock);
}

void vpad_test_no_watchdog(int on) {
    g_no_watchdog = on;
}

int vpad_test_watchdog_running(void) {
    int r;
    pthread_mutex_lock(&g_lock);
    r = g_wd_running;
    pthread_mutex_unlock(&g_lock);
    return r;
}

int vpad_tick(long long now_ms) {
    int r;
    pthread_mutex_lock(&g_lock);
    r = tick_locked(now_ms);
    pthread_mutex_unlock(&g_lock);
    return r;
}

int vpad_read_owners(long long now_ms) {
    int handles[VPAD_SLOTS], codes[VPAD_SLOTS], idx[VPAD_SLOTS], n = 0, rc;
    uint32_t owners[VPAD_SLOTS];
    const vpad_binder_t *b;
    pthread_mutex_lock(&g_lock);
    b = g_binder;
    for (int i = 0; i < VPAD_SLOTS; i++)
        if (g_slots[i].open) {
            handles[n] = g_slots[i].handle;
            idx[n++] = i;
        }
    pthread_mutex_unlock(&g_lock);
    if (!n || !b || !b->owners) return 0;
    /* Keep the companion up while guests' pads are open (and start it): the reading needs it. */
    if (b->hold) (void)b->hold();
    memset(codes, 0, sizeof codes);
    memset(owners, 0, sizeof owners);
    rc = b->owners(handles, n, codes, owners);
    pthread_mutex_lock(&g_lock);
    for (int k = 0; k < n; k++) {
        slot_t *s = &g_slots[idx[k]];
        int ok = rc == 0 && codes[k] == 0;
        uint32_t user = ok ? owners[k] : 0;
        /* Still that pad (a close or another open may have come meanwhile)? */
        if (!s->open || s->handle != handles[k]) continue;
        if (!s->seen_ms || ok != s->seen_ok || user != s->seen_user)
            fprintf(stderr, "[vpad] player %d: pad %d %s (0x%08x, code %d)\n", player_of(s), s->handle,
                    !ok ? "owner unreadable" : user ? "is seated in a user" : "has nobody on it yet", (unsigned)user,
                    rc != 0 ? rc : codes[k]);
        s->seen_ok = ok;
        s->seen_user = user;
        s->seen_code = rc != 0 ? rc : codes[k];
        s->seen_ms = now_ms > 0 ? now_ms : 1;
    }
    pthread_mutex_unlock(&g_lock);
    return rc == 0 ? n : -1;
}

/* Whether someone is on the pad: -1 not known (not read yet, unreadable), 1, 0. Measured on the Pro
 * (13.60, 2026-11-27): a pad made for user U (the description's user, the user in front unless the
 * host chose one) reads back owner U at once, before anyone answered "Who's using this
 * controller?". So owner U is "nobody picked yet" (or the guest picked that same user: the two
 * cannot be told apart); another user is a pick (a Quick Play guest, another profile); a bound pad
 * still in its bound user is seated. Lock held. */
static int has_user_locked(const slot_t *s) {
    if (!s->open || !s->seen_ms || !s->seen_ok) return -1;
    if (s->bound && s->seen_user == s->bound) return 1;
    return s->seen_user != 0 && s->seen_user != s->user;
}

void vpad_seats(vpad_seat_t out[VPAD_SLOTS]) {
    pthread_mutex_lock(&g_lock);
    for (int i = 0; i < VPAD_SLOTS; i++) {
        const slot_t *s = &g_slots[i];
        out[i].slot = player_of(s);
        out[i].open = s->open;
        out[i].handle = s->open ? s->handle : -1;
        out[i].has_user = has_user_locked(s);
        out[i].user = s->open && s->seen_ok ? s->seen_user : 0;
        out[i].made_for = s->open ? s->user : 0;
    }
    pthread_mutex_unlock(&g_lock);
}

/* has_user as JSON: true, false or null (not read yet, or unreadable). */
static const char *has_user_json(const slot_t *s) {
    int h = has_user_locked(s);
    return h < 0 ? "null" : h ? "true" : "false";
}

int vpad_open_count(void) {
    int n;
    pthread_mutex_lock(&g_lock);
    n = open_count_locked();
    pthread_mutex_unlock(&g_lock);
    return n;
}

void vpad_stop(void) {
    pthread_mutex_lock(&g_lock);
    g_stopped = 1;
    remove_all_locked("helper stopping");
    /* The watchdog sees no pad at its next step and ends. */
    pthread_mutex_unlock(&g_lock);
}

uint32_t vpad_home_user(const char *home_dir) {
    DIR *d = opendir(home_dir);
    struct dirent *de;
    uint32_t best = 0;
    if (!d) return 0;
    while ((de = readdir(d)) != NULL) {
        const char *n = de->d_name;
        uint32_t v = 0;
        int ok = strlen(n) == 8;
        for (int i = 0; ok && i < 8; i++) {
            char c = n[i];
            int h = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
            if (h < 0) ok = 0;
            v = v << 4 | (uint32_t)(h < 0 ? 0 : h);
        }
        if (ok && v && (!best || v < best)) best = v;
    }
    closedir(d);
    return best;
}

/* ── Request parsing ──────────────────────────────────────────────────────────────────────────── */

static int is_ws(char c) {
    return c == ' ' || c == '\t' || c == '\n' || c == '\r';
}
static const char *skip_ws(const char *p, const char *e) {
    while (p < e && is_ws(*p)) p++;
    return p;
}

/* Past one JSON value at p (object, array, string or scalar), or NULL. */
static const char *skip_value(const char *p, const char *e) {
    if (p >= e) return NULL;
    if (*p == '"') {
        for (p++; p < e; p++) {
            if (*p == '\\') {
                if (++p >= e) return NULL;
            } else if (*p == '"') {
                return p + 1;
            }
        }
        return NULL;
    }
    if (*p == '{' || *p == '[') {
        int depth = 0;
        while (p < e) {
            if (*p == '"') {
                p = skip_value(p, e);
                if (!p) return NULL;
                continue;
            }
            if (*p == '{' || *p == '[') {
                depth++;
            } else if (*p == '}' || *p == ']') {
                if (--depth == 0) return p + 1;
            }
            p++;
        }
        return NULL;
    }
    while (p < e && *p != ',' && *p != ']' && *p != '}' && !is_ws(*p)) p++;
    return p;
}

/* The next element of the JSON array `arr` (its whole text, '[' to ']'): 1 with *el and *el_len, 0 at
 * its end, -1 when malformed. *pos starts at 0. */
static int array_next(const char *arr, size_t len, size_t *pos, const char **el, size_t *el_len) {
    const char *e = arr + len, *p, *q;
    if (*pos >= len) return 0;
    if (*pos == 0) {
        p = skip_ws(arr, e);
        if (p >= e || *p != '[') return -1;
        p = skip_ws(p + 1, e);
    } else {
        p = skip_ws(arr + *pos, e);
        if (p < e && *p == ']') {
            *pos = len;
            return 0;
        }
        if (p >= e || *p != ',') return -1;
        p = skip_ws(p + 1, e);
    }
    if (p < e && *p == ']') {
        *pos = len;
        return 0;
    }
    q = skip_value(p, e);
    if (!q || q == p) return -1;
    *el = p;
    *el_len = (size_t)(q - p);
    *pos = (size_t)(q - arr);
    return 1;
}

/* An optional unsigned field no larger than max: 0 ok (absent keeps *out), -1 bad. */
static int opt_uint(const char *b, size_t n, const char *key, uint64_t max, uint64_t *out) {
    uint64_t v = 0;
    int r = webui_json_u64(b, n, key, &v);
    if (r == 0) return 0;
    if (r < 0 || v > max) return -1;
    *out = v;
    return 0;
}

static int opt_u8(const char *b, size_t n, const char *key, uint8_t *out) {
    uint64_t v = *out;
    if (opt_uint(b, n, key, 255, &v) < 0) return -1;
    *out = (uint8_t)v;
    return 0;
}

/* An optional array of three numbers: 0 ok (absent or null keeps out), -1 bad. */
static int opt_vec3(const char *b, size_t n, const char *key, float out[3]) {
    const char *arr, *p, *e;
    size_t len;
    float v[3];
    int r = webui_json_array(b, n, key, &arr, &len);
    if (r == 0) return 0;
    if (r < 0) return webui_json_null(b, n, key) ? 0 : -1;
    p = arr + 1;
    e = arr + len - 1; /* the closing ']' */
    for (int i = 0; i < 3; i++) {
        char num[40];
        size_t k = 0;
        char *end;
        double d;
        p = skip_ws(p, e);
        while (p < e && k + 1 < sizeof num && ((*p >= '0' && *p <= '9') || *p == '-' || *p == '+' || *p == '.' || *p == 'e' || *p == 'E'))
            num[k++] = *p++;
        num[k] = '\0';
        if (!k || (p < e && !is_ws(*p) && *p != ',')) return -1;
        d = strtod(num, &end);
        if (*end || d != d || d > 1e6 || d < -1e6) return -1;
        v[i] = (float)d;
        p = skip_ws(p, e);
        if (i < 2) {
            if (p >= e || *p != ',') return -1;
            p++;
        }
    }
    if (skip_ws(p, e) != e) return -1;
    memcpy(out, v, sizeof v);
    return 0;
}

/* The slot (2..4): 0, or -1. */
static int slot_of(const char *b, size_t n, int *slot) {
    uint64_t v = 0;
    if (webui_json_u64(b, n, "slot", &v) != 1 || v < VPAD_FIRST_SLOT || v > VPAD_LAST_SLOT) return -1;
    *slot = (int)v;
    return 0;
}

/* The owner token: exactly VPAD_TOKEN_HEX hex characters, kept in lower case. 0, or -1. */
static int token_of(const char *b, size_t n, char tok[VPAD_TOKEN_HEX + 1]) {
    char raw[VPAD_TOKEN_HEX + 2];
    if (webui_json_str(b, n, "token", raw, sizeof raw) != 1 || strlen(raw) != VPAD_TOKEN_HEX) return -1;
    for (int i = 0; i < VPAD_TOKEN_HEX; i++) {
        char c = raw[i];
        if (c >= 'A' && c <= 'F') c = (char)(c - 'A' + 'a');
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return -1;
        tok[i] = c;
    }
    tok[VPAD_TOKEN_HEX] = '\0';
    return 0;
}

/* Compares in time independent of where the tokens differ. */
static int token_eq(const char *a, const char *b) {
    unsigned diff = 0;
    for (int i = 0; i < VPAD_TOKEN_HEX; i++) diff |= (unsigned)(a[i] ^ b[i]);
    return diff == 0;
}

static uint32_t token_hash(const char *t) {
    uint32_t h = 2166136261u;
    for (int i = 0; i < VPAD_TOKEN_HEX; i++) h = (h ^ (uint8_t)t[i]) * 16777619u;
    return h;
}

typedef struct {
    int slot;
    char token[VPAD_TOKEN_HEX + 1];
    uint64_t seq;
    vpad_state_t st;
} state_req_t;

/* One vpad.state body (or batch item): 0, or -1 malformed. */
static int parse_state(const char *b, size_t n, state_req_t *r) {
    uint64_t buttons = 0;
    const char *arr;
    size_t alen;
    int t;
    memset(r, 0, sizeof *r);
    vpad_state_neutral(&r->st);
    if (slot_of(b, n, &r->slot) < 0 || token_of(b, n, r->token) < 0 || webui_json_u64(b, n, "seq", &r->seq) != 1)
        return -1;
    if (opt_uint(b, n, "buttons", 0xFFFFFFFFu, &buttons) < 0 || opt_u8(b, n, "lx", &r->st.lx) < 0 ||
        opt_u8(b, n, "ly", &r->st.ly) < 0 || opt_u8(b, n, "rx", &r->st.rx) < 0 || opt_u8(b, n, "ry", &r->st.ry) < 0 ||
        opt_u8(b, n, "l2", &r->st.l2) < 0 || opt_u8(b, n, "r2", &r->st.r2) < 0)
        return -1;
    r->st.buttons = (uint32_t)buttons;
    /* A bad motion block (not three numbers, or one beyond +-1e6) is dropped: the pad keeps the
     * rest of the state, held still. It never refuses the state (or the batch it is in), so one
     * guest's odd sensor cannot stop every other player. */
    if (opt_vec3(b, n, "gyro", r->st.gyro) < 0 || opt_vec3(b, n, "accel", r->st.accel) < 0) {
        memset(r->st.gyro, 0, sizeof r->st.gyro);
        memset(r->st.accel, 0, sizeof r->st.accel);
        r->st.accel[1] = 1.0f;
    }
    t = webui_json_array(b, n, "touch", &arr, &alen);
    if (t < 0 && !webui_json_null(b, n, "touch")) return -1;
    if (t == 1) {
        size_t pos = 0;
        const char *el;
        size_t el_len;
        int k;
        while ((k = array_next(arr, alen, &pos, &el, &el_len)) == 1) {
            uint64_t id = 0, x = 0, y = 0;
            vpad_touch_t *p;
            if (r->st.touch_n >= VPAD_MAX_TOUCH || el[0] != '{') return -1;
            if (opt_uint(el, el_len, "id", 255, &id) < 0 || webui_json_u64(el, el_len, "x", &x) != 1 ||
                webui_json_u64(el, el_len, "y", &y) != 1 || x > 0xFFFF || y > 0xFFFF)
                return -1;
            p = &r->st.touch[r->st.touch_n++];
            p->id = (uint8_t)id;
            p->x = (uint16_t)x;
            p->y = (uint16_t)y;
        }
        if (k < 0) return -1;
    }
    return 0;
}

/* ── Answers ──────────────────────────────────────────────────────────────────────────────────── */

static int answer(size_t cap, int n) {
    if (n < 0 || (size_t)n >= cap) return -1;
    return n;
}

static int refuse(char *out, size_t cap, const char *err) {
    return answer(cap, snprintf(out, cap, "{\"ok\":false,\"err\":\"%s\"}", err));
}

static int refuse_code(char *out, size_t cap, const char *err, int code) {
    return answer(cap, snprintf(out, cap, "{\"ok\":false,\"err\":\"%s\",\"code\":%d}", err, code));
}

/* ── The methods ──────────────────────────────────────────────────────────────────────────────── */

static int opened_answer(char *out, size_t cap, const slot_t *s, int resumed, uint32_t owner) {
    if (s->bind_user)
        return answer(cap, snprintf(out, cap,
                                    "{\"ok\":true,\"slot\":%d,\"handle\":%d,\"user\":%u,\"resumed\":%s,\"bound\":%s,"
                                    "\"bind_code\":%d,\"owner\":%u}",
                                    player_of(s), s->handle, (unsigned)s->user, resumed ? "true" : "false",
                                    s->bound ? "true" : "false", s->bind_code, (unsigned)owner));
    return answer(cap, snprintf(out, cap, "{\"ok\":true,\"slot\":%d,\"handle\":%d,\"user\":%u,\"resumed\":%s}",
                                player_of(s), s->handle, (unsigned)s->user, resumed ? "true" : "false"));
}

/* A bind refused before any pad is made, with the companion's state when that is why. */
static int refuse_bind(char *out, size_t cap, const char *err, const char *companion) {
    if (companion)
        return answer(cap, snprintf(out, cap, "{\"ok\":false,\"err\":\"%s\",\"companion\":\"%s\"}", err, companion));
    return refuse(out, cap, err);
}

/* The same owner opening a live slot again: nothing is made again, and its next state counts
 * whatever its seq (its link may have started over). Lock held. */
static int resume_locked(slot_t *s, long long now_ms, char *out, size_t cap) {
    s->last_alive_ms = now_ms;
    s->have_seq = 0;
    /* The engine opens again after any refused state, so a pad the console refuses resumes once
     * per state: a line a minute at most here too. */
    if (s->resumes++ == 0 || now_ms - s->resume_logged_ms >= VPAD_REFUSE_LOG_MS) {
        s->resume_logged_ms = now_ms;
        fprintf(stderr, "[vpad] player %d: pad %d resumed (%u times; %u states taken, %u refused)\n", player_of(s),
                s->handle, s->resumes, s->taken, s->refused);
    }
    return opened_answer(out, cap, s, 1, s->bind_owner);
}

int vpad_open_json(const char *body, size_t n, long long now_ms, vpad_user_fn pick_user, char *out, size_t cap) {
    char tok[VPAD_TOKEN_HEX + 1];
    uint8_t desc[VPAD_BLOCK];
    add_req_t r;
    uint64_t user = 0, bind_user = 0;
    int slot, fd, handle = -1, rc, bind_owner = 0;
    long long added_ms = 0;
    slot_t *s;
    if (!body || n > VPAD_REQ_MAX || slot_of(body, n, &slot) < 0 || token_of(body, n, tok) < 0 ||
        opt_uint(body, n, "user", 0xFFFFFFFFu, &user) < 0 || opt_uint(body, n, "bind_user", 0xFFFFFFFEu, &bind_user) < 0 ||
        webui_json_bool(body, n, "bind_owner", &bind_owner) < 0 ||
        (webui_json_u64(body, n, "bind_user", &(uint64_t){0}) == 1 && !bind_user))
        return refuse(out, cap, "bad_request");
    s = &g_slots[slot - VPAD_FIRST_SLOT];
    pthread_mutex_lock(&g_lock);
    if (g_stopped) {
        rc = refuse(out, cap, "vpad_stopping");
    } else if (s->open) {
        rc = token_eq(s->token, tok) ? resume_locked(s, now_ms, out, cap) : refuse(out, cap, "vpad_busy");
    } else {
        rc = 0;
    }
    pthread_mutex_unlock(&g_lock);
    if (rc) return rc;

    /* Who the pad is for, outside the lock: the foreground user is a Sony call behind the Sony API
     * lock, which a launch can hold for seconds, and the other players' input must not wait. */
    if (bind_user) {
        /* The host chose who this player is: that user or no pad at all, never the foreground user
         * in its place. Checked before the pad is made: a refusal leaves nothing behind. */
        const vpad_binder_t *b;
        const char *st;
        int fg = 0, in;
        pthread_mutex_lock(&g_lock);
        b = g_binder;
        pthread_mutex_unlock(&g_lock);
        if (!b || !b->hold || !b->signed_in || !b->bind) return refuse_bind(out, cap, "vpad_bind_unavailable", "off");
        st = b->hold();
        if (strcmp(st, "starting") == 0) return refuse_bind(out, cap, "vpad_bind_starting", st);
        if (strcmp(st, "running") != 0) return refuse_bind(out, cap, "vpad_bind_unavailable", st);
        in = b->signed_in((uint32_t)bind_user, &fg);
        if (in < 0) return refuse(out, cap, "vpad_bind_unknown");
        if (in == 0) return refuse(out, cap, "vpad_bind_signed_out");
        if (fg && !bind_owner) return refuse(out, cap, "vpad_bind_owner");
        user = bind_user;
    }
    if (!user) user = pick_user ? pick_user() : vpad_home_user("/user/home");
    if (!user) return refuse(out, cap, "vpad_no_user");

    pthread_mutex_lock(&g_lock);
    if (g_stopped) {
        rc = refuse(out, cap, "vpad_stopping");
        goto done;
    }
    if (s->open) { /* another open of this slot got here first */
        rc = token_eq(s->token, tok) ? resume_locked(s, now_ms, out, cap) : refuse(out, cap, "vpad_busy");
        goto done;
    }
    fd = g_hid->open_hid();
    if (fd < 0) {
        rc = fd == -ENOENT || fd == -ENXIO || fd == -ENODEV ? refuse_code(out, cap, "vpad_unsupported", fd)
                                                            : refuse_code(out, cap, "vpad_failed", fd);
        goto done;
    }
    memset(desc, 0, sizeof desc);
    desc[DESC_CLASS] = 3; /* a standard controller: class 3, subtype 1 */
    desc[DESC_USER] = (uint8_t)user;
    desc[DESC_USER + 1] = (uint8_t)(user >> 8);
    desc[DESC_USER + 2] = (uint8_t)(user >> 16);
    desc[DESC_USER + 3] = (uint8_t)(user >> 24);
    desc[DESC_SUBTYPE] = 1;
    memset(&r, 0, sizeof r);
    r.op = 3;
    r.desc = (uint64_t)(uintptr_t)desc;
    r.handle_out = (uint64_t)(uintptr_t)&handle;
    rc = g_hid->ioctl_hid(fd, VPAD_IOCTL_ADD, &r);
    added_ms = vpad_now_ms();
    if (rc != 0 || handle < 0) {
        g_hid->close_hid(fd);
        fprintf(stderr, "[vpad] player %d: the console did not add a pad for user 0x%08x (%d)\n", slot,
                (unsigned)user, rc ? rc : -EIO);
        rc = refuse_code(out, cap, "vpad_failed", rc ? rc : -EIO);
        goto done;
    }
    memset(s, 0, sizeof *s);
    s->open = 1;
    s->fd = fd;
    s->handle = handle;
    s->user = (uint32_t)user;
    memcpy(s->token, tok, sizeof s->token);
    vpad_state_neutral(&s->last);
    s->opened_ms = s->last_live_ms = s->last_alive_ms = s->neutral_ms = now_ms;
    s->last_state_ms = -1;
    s->neutral = 1; /* made at rest */
    if (rest_locked(s) != 0) fprintf(stderr, "[vpad] player %d: first state not taken\n", slot);
    s->bind_user = (uint32_t)bind_user;
    if (bind_user) {
        /* Seated first, before anything else: the console decides about a new pad ~10 ms after
         * it is added. The slot is published (its input flows meanwhile); the lock is not held
         * across the companion's answer. */
        const vpad_binder_t *b = g_binder;
        int code = 0, brc;
        uint32_t owner = 0;
        long long t0;
        pthread_mutex_unlock(&g_lock);
        t0 = vpad_now_ms();
        brc = b && b->bind ? b->bind(handle, (uint32_t)bind_user, (uint32_t)(t0 - added_ms), &code, &owner) : -1;
        pthread_mutex_lock(&g_lock);
        /* Still this pad (a close, or a stop, may have come meanwhile)? */
        if (!s->open || s->handle != handle || !token_eq(s->token, tok)) {
            rc = refuse(out, cap, g_stopped ? "vpad_stopping" : "vpad_not_open");
            goto done;
        }
        s->bound = brc == 0 ? (uint32_t)bind_user : 0;
        s->bind_code = brc == 0 ? 0 : code;
        s->bind_owner = owner;
        fprintf(stderr, "[vpad] player %d: pad %d made for user 0x%08x: %s (0x%08x, owner 0x%08x, %lld ms)\n", slot,
                handle, (unsigned)bind_user, brc == 0 ? "bound" : "NOT bound, the console will ask", (unsigned)code,
                (unsigned)owner, vpad_now_ms() - added_ms);
        watchdog_ensure_locked();
        rc = opened_answer(out, cap, s, 0, owner);
        goto done;
    }
    fprintf(stderr, "[vpad] player %d: pad %d made for user 0x%08x\n", slot, handle, (unsigned)user);
    watchdog_ensure_locked();
    rc = opened_answer(out, cap, s, 0, 0);
done:
    pthread_mutex_unlock(&g_lock);
    return rc;
}

/* Applies one state: NULL (with *applied 1, or 0 for an old seq) or the refusal's token (*code an
 * errno for vpad_failed). Lock held. */
static const char *apply_locked(const state_req_t *q, long long now_ms, int *applied, int *code) {
    slot_t *s = &g_slots[q->slot - VPAD_FIRST_SLOT];
    int rc;
    *applied = 0;
    *code = 0;
    if (!s->open) return "vpad_not_open";
    if (!token_eq(s->token, q->token)) return "vpad_not_owner";
    s->last_alive_ms = now_ms;
    if (s->have_seq && q->seq <= s->seq) return NULL;
    rc = insert_locked(s, &q->st);
    if (rc != 0) {
        /* The pad was made but the console will not take its input: on a firmware whose pad layout
         * differs this is all a guest sees (nothing moves). Logged, a line a minute at most. */
        s->refused++;
        s->last_err = rc;
        if (s->refused == 1 || now_ms - s->refuse_logged_ms >= VPAD_REFUSE_LOG_MS) {
            s->refuse_logged_ms = now_ms;
            fprintf(stderr, "[vpad] player %d: pad %d refused a state (%d; %u refused, %u taken)\n", q->slot,
                    s->handle, rc, s->refused, s->taken);
        }
        *code = rc;
        return "vpad_failed";
    }
    if (s->taken++ == 0)
        fprintf(stderr, "[vpad] player %d: pad %d took its first input (%lld ms after it was made)\n", q->slot, s->handle,
                now_ms - s->opened_ms);
    s->have_seq = 1;
    s->seq = q->seq;
    s->last = q->st;
    s->last_state_ms = s->last_live_ms = now_ms;
    s->neutral = 0;
    *applied = 1;
    return NULL;
}

int vpad_state_json(const char *body, size_t n, long long now_ms, char *out, size_t cap) {
    state_req_t q;
    const char *err;
    int applied, code;
    if (!body || n > VPAD_REQ_MAX || parse_state(body, n, &q) < 0) return refuse(out, cap, "bad_request");
    pthread_mutex_lock(&g_lock);
    err = apply_locked(&q, now_ms, &applied, &code);
    pthread_mutex_unlock(&g_lock);
    if (err) return code ? refuse_code(out, cap, err, code) : refuse(out, cap, err);
    return answer(cap, snprintf(out, cap, "{\"ok\":true,\"applied\":%s}", applied ? "true" : "false"));
}

int vpad_states_json(const char *body, size_t n, long long now_ms, char *out, size_t cap) {
    state_req_t q[VPAD_MAX_BATCH];
    char fails[VPAD_MAX_BATCH * 72 + 1];
    const char *arr, *el;
    size_t alen, el_len, pos = 0, fl = 0;
    int count = 0, k, applied = 0, stale = 0;
    if (!body || n > VPAD_REQ_MAX || webui_json_array(body, n, "items", &arr, &alen) != 1)
        return refuse(out, cap, "bad_request");
    /* A malformed item refuses the whole batch (the engine's bug, not a guest's). */
    while ((k = array_next(arr, alen, &pos, &el, &el_len)) == 1) {
        if (count >= VPAD_MAX_BATCH || el[0] != '{' || parse_state(el, el_len, &q[count]) < 0)
            return refuse(out, cap, "bad_request");
        count++;
    }
    if (k < 0) return refuse(out, cap, "bad_request");
    fails[0] = '\0';
    pthread_mutex_lock(&g_lock);
    for (int i = 0; i < count; i++) {
        int one, code, w;
        const char *err = apply_locked(&q[i], now_ms, &one, &code);
        if (err) {
            /* vpad_failed carries the console's errno, as vpad.state's refusal does: the engine's
             * log and bug report say why a friend's presses do nothing. */
            if (code)
                w = snprintf(fails + fl, sizeof fails - fl, "%s{\"slot\":%d,\"err\":\"%s\",\"code\":%d}", fl ? "," : "",
                             q[i].slot, err, code);
            else
                w = snprintf(fails + fl, sizeof fails - fl, "%s{\"slot\":%d,\"err\":\"%s\"}", fl ? "," : "", q[i].slot,
                             err);
            if (w > 0 && (size_t)w < sizeof fails - fl)
                fl += (size_t)w;
            else
                fails[fl] = '\0'; /* cannot happen (72 bytes each at most), but never a cut entry */
        } else if (one) {
            applied++;
        } else {
            stale++;
        }
    }
    pthread_mutex_unlock(&g_lock);
    return answer(cap, snprintf(out, cap, "{\"ok\":true,\"applied\":%d,\"stale\":%d,\"failed\":[%s]}", applied, stale,
                                fails));
}

int vpad_hb_json(const char *body, size_t n, long long now_ms, char *out, size_t cap) {
    char tok[VPAD_TOKEN_HEX + 1];
    int slot, live = 0, rc, companion = 0;
    slot_t *s;
    if (body && n <= VPAD_REQ_MAX && webui_json_bool(body, n, "companion", &companion) == 1 && companion &&
        webui_json_u64(body, n, "slot", &(uint64_t){0}) == 0) {
        /* Play Together keeps the companion up (outside the lock: it may start it). */
        const vpad_binder_t *b;
        const char *st;
        pthread_mutex_lock(&g_lock);
        b = g_binder;
        pthread_mutex_unlock(&g_lock);
        st = b && b->hold ? b->hold() : "off";
        return answer(cap, snprintf(out, cap, "{\"ok\":true,\"companion\":\"%s\",\"bind\":%s}", st,
                                    strcmp(st, "running") == 0 ? "true" : "false"));
    }
    if (!body || n > VPAD_REQ_MAX || slot_of(body, n, &slot) < 0 || token_of(body, n, tok) < 0 ||
        webui_json_bool(body, n, "live", &live) < 0)
        return refuse(out, cap, "bad_request");
    s = &g_slots[slot - VPAD_FIRST_SLOT];
    pthread_mutex_lock(&g_lock);
    if (!s->open) {
        rc = refuse(out, cap, "vpad_not_open");
    } else if (!token_eq(s->token, tok)) {
        rc = refuse(out, cap, "vpad_not_owner");
    } else {
        s->last_alive_ms = now_ms;
        if (live) s->last_live_ms = now_ms;
        rc = answer(cap, snprintf(out, cap,
                                  "{\"ok\":true,\"neutral\":%s,\"has_user\":%s,\"user\":%u,\"made_for\":%u,\"seen_ms\":%lld}",
                                  s->neutral ? "true" : "false", has_user_json(s),
                                  (unsigned)(s->seen_ok ? s->seen_user : 0), (unsigned)s->user,
                                  s->seen_ms ? now_ms - s->seen_ms : -1LL));
    }
    pthread_mutex_unlock(&g_lock);
    return rc;
}

int vpad_close_json(const char *body, size_t n, long long now_ms, char *out, size_t cap) {
    char tok[VPAD_TOKEN_HEX + 1];
    int slot, rc;
    slot_t *s;
    (void)now_ms;
    if (!body || n > VPAD_REQ_MAX || slot_of(body, n, &slot) < 0 || token_of(body, n, tok) < 0)
        return refuse(out, cap, "bad_request");
    s = &g_slots[slot - VPAD_FIRST_SLOT];
    pthread_mutex_lock(&g_lock);
    if (s->open && !token_eq(s->token, tok)) {
        rc = refuse(out, cap, "vpad_not_owner");
    } else {
        remove_locked(s, "closed");
        rc = answer(cap, snprintf(out, cap, "{\"ok\":true}"));
    }
    pthread_mutex_unlock(&g_lock);
    return rc;
}

int vpad_output_json(const char *body, size_t n, long long now_ms, char *out, size_t cap) {
    uint8_t flags[4] = {0}, motors[4] = {0}, color[4] = {0}, triggers[24] = {0};
    uint32_t flag_a = 0, flag_b = 0, values[6] = {0};
    output_req_t r;
    int slot, rc;
    slot_t *s;
    (void)now_ms;
    if (!body || n > VPAD_REQ_MAX || slot_of(body, n, &slot) < 0) return refuse(out, cap, "bad_request");
    s = &g_slots[slot - VPAD_FIRST_SLOT];
    memset(&r, 0, sizeof r);
    r.fields[0] = (uint64_t)(uintptr_t)&flag_a;
    r.fields[1] = (uint64_t)(uintptr_t)flags;
    r.fields[2] = (uint64_t)(uintptr_t)motors;
    r.fields[3] = (uint64_t)(uintptr_t)color;
    r.fields[4] = (uint64_t)(uintptr_t)triggers;
    for (int i = 0; i < 6; i++) r.fields[5 + i] = (uint64_t)(uintptr_t)&values[i];
    r.fields[11] = (uint64_t)(uintptr_t)&flag_b;
    pthread_mutex_lock(&g_lock);
    if (!s->open) {
        pthread_mutex_unlock(&g_lock);
        return refuse(out, cap, "vpad_not_open");
    }
    /* Remote Play polls this every 10 ms: it answers at once. */
    r.handle = (uint32_t)s->handle;
    rc = g_hid->ioctl_hid(s->fd, VPAD_IOCTL_OUTPUT, &r);
    pthread_mutex_unlock(&g_lock);
    if (rc != 0) return refuse_code(out, cap, "vpad_failed", rc);
    return answer(cap, snprintf(out, cap, "{\"ok\":true,\"slot\":%d,\"motors\":[%u,%u],\"color\":[%u,%u,%u]}", slot,
                                motors[0], motors[1], color[0], color[1], color[2]));
}

int vpad_status_json(long long now_ms, char *out, size_t cap) {
    size_t len;
    int w;
    pthread_mutex_lock(&g_lock);
    w = snprintf(out, cap, "{\"ok\":true,\"slots\":[");
    if (w < 0 || (size_t)w >= cap) goto full;
    len = (size_t)w;
    for (int i = 0; i < VPAD_SLOTS; i++) {
        const slot_t *s = &g_slots[i];
        if (s->open)
            w = snprintf(out + len, cap - len,
                         "%s{\"slot\":%d,\"player\":%d,\"open\":true,\"owner\":\"%08x\",\"user\":%u,\"since_ms\":%lld,"
                         "\"last_state_ms\":%lld,\"neutral\":%s,\"neutral_ms\":%lld,\"bound\":%u,\"taken\":%u,\"refused\":%u,"
                         "\"last_err\":%d,\"has_user\":%s,\"seen_user\":%u,\"seen_ms\":%lld,\"seen_code\":%d}",
                         i ? "," : "", player_of(s), player_of(s), (unsigned)token_hash(s->token), (unsigned)s->user,
                         now_ms - s->opened_ms, s->last_state_ms < 0 ? -1LL : now_ms - s->last_state_ms,
                         s->neutral ? "true" : "false", s->neutral ? now_ms - s->neutral_ms : 0LL, (unsigned)s->bound,
                         s->taken, s->refused, s->last_err, has_user_json(s), (unsigned)(s->seen_ok ? s->seen_user : 0),
                         s->seen_ms ? now_ms - s->seen_ms : -1LL, s->seen_code);
        else
            w = snprintf(out + len, cap - len, "%s{\"slot\":%d,\"player\":%d,\"open\":false}", i ? "," : "",
                         player_of(s), player_of(s));
        if (w < 0 || (size_t)w >= cap - len) goto full;
        len += (size_t)w;
    }
    w = snprintf(out + len, cap - len, "]}");
    if (w < 0 || (size_t)w >= cap - len) goto full;
    len += (size_t)w;
    pthread_mutex_unlock(&g_lock);
    return (int)len;
full:
    pthread_mutex_unlock(&g_lock);
    return -1;
}
