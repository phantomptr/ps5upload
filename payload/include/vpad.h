/* Play Together (#641): virtual DualSense controllers for Players 2-4, driven over AVA1.
 *
 * Each slot (2, 3, 4: the player the engine hands a guest) is one virtual controller the helper
 * makes with ioctls on /dev/hid, owned by a guest's token (128 bits, 32 hex characters, from the
 * engine). The pad is made for a signed-in user (the foreground user, else the first one in
 * /user/home): the console then asks "Who's using this controller?" on the first PS press and the
 * guest picks Quick Play (a one-time guest) or a user. When the host chose a user for that player
 * (bind_user), the pad is seated in that user at once instead and the console never asks. A pad
 * lives as long as the helper.
 *
 * Seven management methods (protocol/ps5upload-ava1/MGMT_METHODS.md, app.toml 188-194). A refusal is
 * {"ok":false,"err":"<token>"[,"code":-errno]} (kept as the call's error cause, like vinput.*):
 *
 *   vpad.open   {"slot":2..4,"token":"<32 hex>"[,"user":N]}
 *               -> {"ok":true,"slot":S,"handle":H,"user":U,"resumed":B}
 *               makes the pad (user N, or the foreground user when absent or 0). The same token on a
 *               live slot is a resume: nothing is made again, the pad keeps its place on the console.
 *               err vpad_busy (another token holds the slot), vpad_no_user (nobody to make it for),
 *               vpad_unsupported (no /dev/hid), vpad_failed (+code), vpad_stopping, bad_request.
 *   vpad.open   {"slot":S,"token":T,"bind_user":U[,"bind_owner":true]}
 *               -> the same, plus "bound":B,"bind_code":C,"owner":O
 *               Play Together's "Guests play as": the pad is made and at once seated in user U by
 *               the companion (vinput_relay_bind), so the console never asks who is using it. U
 *               must be signed in; the user in front (the console's owner) only with "bind_owner"
 *               (the host confirmed it). Never the foreground user instead: these are refused with
 *               no pad made, for the engine to decide: vpad_bind_starting (the companion is on its
 *               way: ask again), vpad_bind_unavailable (+"companion": its state), vpad_bind_signed_out,
 *               vpad_bind_unknown (the console did not say who is signed in), vpad_bind_owner. A
 *               pad made but not bound answers "bound":false with the code (the console will ask).
 *               A resume answers "bound" as the pad was.
 *   vpad.state  {"slot":S,"token":T,"seq":N[,"buttons":B,"lx":..,"ly":..,"rx":..,"ry":..,"l2":..,"r2":..]
 *                [,"touch":[{"id":I,"x":X,"y":Y}, at most 2]][,"gyro":[x,y,z]][,"accel":[x,y,z]]}
 *               -> {"ok":true,"applied":B}
 *               the whole controller state, inserted at once. Absent fields are at rest (sticks 128,
 *               triggers 0, no touch, gyro 0, accel {0,1,0}). `seq` grows per slot: a seq not above
 *               the last applied one is ignored ("applied":false). A state is also a heartbeat.
 *               err vpad_not_open, vpad_not_owner, vpad_failed (+code), bad_request.
 *   vpad.states {"items":[<vpad.state bodies>, at most VPAD_MAX_BATCH]}
 *               -> {"ok":true,"applied":N,"stale":M,"failed":[{"slot":S,"err":"<token>"[,"code":-errno]}..]}
 *               (code with vpad_failed: the console's answer to the insert, as vpad.state's)
 *   vpad.hb     {"slot":S,"token":T[,"live":true]}
 *               -> {"ok":true,"neutral":B,"has_user":B|null,"user":U,"made_for":M,"seen_ms":N}
 *               keeps the pad (the 90 s timer). "live":true also says the guest is still there with
 *               its last state (the 400 ms timer), for an engine that sends no unchanged states.
 *               user: the console user the pad is seated in now, read back about once a second
 *               (see "Who is on each pad" below; 0 while not read); made_for: the user the pad was
 *               made for. has_user: true once someone else than made_for is on it (a pick on the
 *               console's question: a Quick Play guest or another profile) or a bound pad sits in
 *               its bound user; false while the console still has the pad in made_for (nobody
 *               picked yet, or the guest picked that same user: these cannot be told apart); null
 *               when it cannot be read (no companion yet, the read failed). seen_ms: how old that
 *               reading is (-1: none yet).
 *   vpad.hb     {"companion":true} -> {"ok":true,"companion":"<state>","bind":B}
 *               Play Together is open with a profile chosen: the companion is kept up (started if it
 *               is not) for a minute, so a bind never waits for its start. B: binds can be done now.
 *   vpad.close  {"slot":S,"token":T} -> {"ok":true}   puts the pad at rest and removes it.
 *               Closing a free slot is ok; err vpad_not_owner.
 *   vpad.output {"slot":S} -> {"ok":true,"slot":S,"motors":[l,r],"color":[r,g,b]}
 *               the rumble and light bar the console last asked of that pad. err vpad_not_open,
 *               vpad_failed (+code).
 *   vpad.status {} -> {"ok":true,"slots":[{"slot":S,"player":S,"open":B[,"owner":"<hash>","user":U,
 *                "since_ms":N,"last_state_ms":N|-1,"neutral":B,"neutral_ms":N,"bound":U,
 *                "has_user":B|null,"seen_user":U,"seen_ms":N|-1,"seen_code":C]}..]}
 *               ages in ms; owner is a hash of the token (never the token); user the one the pad
 *               was made for (vpad.hb's made_for); bound the user it was seated in by a bind (0:
 *               none); has_user / seen_user as vpad.hb's has_user / user,
 *               seen_code the last reading's answer (0 read, else the Sony or companion code).
 *
 * Who is on each pad: while any pad is open, the watchdog thread asks the companion about once a
 * second (VPAD_OWNER_READ_MS) who each open pad is seated in (binder->owners: the companion's
 * OWNERS, sceMbusGetDeviceInfo_'s owner, include/vinput_wire.h), keeping it up meanwhile
 * (binder->hold). The engine drives Play Together's "PS works once a user is picked" rule and finds
 * guests stuck at "Who's using this controller?" with it (has_user false for long).
 * Measured on the Pro (13.60, 2026-11-27): a pad just made for the user in front reads back that
 * user as its owner at once, before anyone answered the console's question. A pick of another user
 * changes it (not yet seen on hardware: no one was at the TV to pick).
 *
 * Watchdog (vpad_tick, from a thread that runs while any pad is open): a slot with no state (and no
 * "live" hb) for VPAD_NEUTRAL_MS gets one neutral state (no stuck stick or button while a guest's
 * network drops); a slot with no state or hb for VPAD_IDLE_DELETE_MS loses its pad. vpad_stop (the
 * helper stopping, a takeover) removes every pad.
 *
 * The ioctls are those of ProsperoSunshine's src/platform/ps5/pad.c (see src/vpad.c). The device
 * layer is behind vpad_hid_t so a host test can fake /dev/hid (payload/tests/vpad_selftest.c). */
#ifndef PS5UPLOAD_VPAD_H
#define PS5UPLOAD_VPAD_H

#include <stddef.h>
#include <stdint.h>

#define VPAD_FIRST_SLOT 2
#define VPAD_LAST_SLOT 4
#define VPAD_SLOTS (VPAD_LAST_SLOT - VPAD_FIRST_SLOT + 1)
#define VPAD_TOKEN_HEX 32
#define VPAD_MAX_TOUCH 2
#define VPAD_MAX_BATCH 16
#define VPAD_NEUTRAL_MS 400LL
#define VPAD_IDLE_DELETE_MS 90000LL
/* How often the watchdog looks: a silent pad is at rest 400-450 ms after its last state. */
#define VPAD_WATCHDOG_STEP_MS 50
/* How often the watchdog reads who each open pad is seated in, and how long the companion is kept
 * up for that per read (binder->hold's lease is the caller's: see runtime.c). */
#define VPAD_OWNER_READ_MS 1000LL
/* A request body's bound (a full batch with touch and motion fits), and every answer's. */
#define VPAD_REQ_MAX 8192u
#define VPAD_OUT_MAX 2048u

/* The device's state and description blocks, and its ioctls on /dev/hid. */
#define VPAD_BLOCK 0xA8
#define VPAD_IOCTL_ADD 0xC018482AUL
#define VPAD_IOCTL_INSERT 0x8018482CUL
#define VPAD_IOCTL_DELETE 0x80104850UL
#define VPAD_IOCTL_OUTPUT 0x80684830UL

/* Buttons (libScePad's bits; the state's u32 at 0x0C). */
#define VPAD_BTN_CREATE 0x00000001u
#define VPAD_BTN_L3 0x00000002u
#define VPAD_BTN_R3 0x00000004u
#define VPAD_BTN_OPTIONS 0x00000008u
#define VPAD_BTN_UP 0x00000010u
#define VPAD_BTN_RIGHT 0x00000020u
#define VPAD_BTN_DOWN 0x00000040u
#define VPAD_BTN_LEFT 0x00000080u
#define VPAD_BTN_L2 0x00000100u
#define VPAD_BTN_R2 0x00000200u
#define VPAD_BTN_L1 0x00000400u
#define VPAD_BTN_R1 0x00000800u
#define VPAD_BTN_TRIANGLE 0x00001000u
#define VPAD_BTN_CIRCLE 0x00002000u
#define VPAD_BTN_CROSS 0x00004000u
#define VPAD_BTN_SQUARE 0x00008000u
#define VPAD_BTN_PS 0x00010000u
#define VPAD_BTN_TOUCHPAD 0x00100000u

typedef struct {
    uint8_t id;
    uint16_t x, y; /* the touchpad is 1920 x 1080 */
} vpad_touch_t;

typedef struct {
    uint32_t buttons;
    uint8_t lx, ly, rx, ry; /* 0..255, 128 = centre */
    uint8_t l2, r2;         /* 0..255 */
    uint8_t touch_n;        /* 0..VPAD_MAX_TOUCH */
    vpad_touch_t touch[VPAD_MAX_TOUCH];
    float gyro[3];  /* angular velocity */
    float accel[3]; /* acceleration; {0,1,0} at rest */
} vpad_state_t;

/* The device layer: /dev/hid, or a test's fake. Each returns 0 / an fd, or -errno. */
typedef struct {
    int (*open_hid)(void);
    int (*ioctl_hid)(int fd, unsigned long req, void *arg);
    void (*close_hid)(int fd);
} vpad_hid_t;

/* The device layer in use: NULL restores /dev/hid. Removes every pad first and clears a vpad_stop. */
void vpad_set_hid(const vpad_hid_t *h);
/* Call before making pads. FW 4.03 uses a 16-byte insert ioctl; other 4.xx and 5.xx use the
 * 24-byte one unless the console refuses it and takes the 16-byte one; all others keep the
 * 24-byte ABI. Returns -EBUSY with a pad open. */
int vpad_set_firmware(const char *firmware);

/* Who a new pad is for: a signed-in user id, 0 when nobody. */
typedef uint32_t (*vpad_user_fn)(void);

/* Seating a guest's pad in the console user the host chose (the companion's BIND,
 * include/vinput_wire.h): runtime.c's goes through the relay (src/vinput_relay.c), the tests' is a
 * fake. Every call is made outside vpad's lock except forget. */
typedef struct {
    /* Keeps the companion up a while (and starts it): "running" (binds can be done), "starting",
     * "no_bind", "unavailable" or "off". */
    const char *(*hold)(void);
    /* Whether `user` is signed in now: 1, 0, or -1 when the console did not say; *foreground 1 when
     * it is the user in front (the console's owner, as far as Play Together is concerned). */
    int (*signed_in)(uint32_t user, int *foreground);
    /* Seats pad `handle`, made `age_ms` ago, in `user`: 0 when bound (the owner read back is
     * `user`), else nonzero with *code (the Sony or the companion's answer) and *owner. */
    int (*bind)(int handle, uint32_t user, uint32_t age_ms, int *code, uint32_t *owner);
    /* The pad was removed: no longer watched. Called with vpad's lock held. */
    void (*forget)(int handle);
    /* Who each of `n` pads is seated in now (the companion's OWNERS, read only): 0 with codes[i]
     * (0: read) and owners[i] (0: nobody yet), else nonzero (the companion is not there, or cannot
     * read). Called outside vpad's lock, about once a second while a pad is open. NULL: no readback
     * (has_user stays null). */
    int (*owners)(const int *handles, int n, int *codes, uint32_t *owners);
} vpad_binder_t;

/* The binder in use (NULL: none, a vpad.open with bind_user is refused vpad_bind_unavailable). */
void vpad_set_binder(const vpad_binder_t *b);
/* The first user folder (8 hex digits, not 0) in `home_dir` (/user/home), 0 when none. */
uint32_t vpad_home_user(const char *home_dir);

/* A state at rest, and the 0xA8-byte block it is inserted as. */
void vpad_state_neutral(vpad_state_t *s);
void vpad_state_encode(const vpad_state_t *s, uint8_t block[VPAD_BLOCK]);

/* The methods' bodies: each writes a JSON answer into out (cap >= VPAD_OUT_MAX) and returns its
 * length, -1 only when cap cannot hold it. now_ms is CLOCK_MONOTONIC in ms. vpad.open asks
 * pick_user (outside the module's lock: it may wait for the Sony API lock) only when it makes a pad
 * and the body names no user; NULL means /user/home. */
int vpad_open_json(const char *body, size_t n, long long now_ms, vpad_user_fn pick_user, char *out, size_t cap);
int vpad_state_json(const char *body, size_t n, long long now_ms, char *out, size_t cap);
int vpad_states_json(const char *body, size_t n, long long now_ms, char *out, size_t cap);
int vpad_hb_json(const char *body, size_t n, long long now_ms, char *out, size_t cap);
int vpad_close_json(const char *body, size_t n, long long now_ms, char *out, size_t cap);
int vpad_output_json(const char *body, size_t n, long long now_ms, char *out, size_t cap);
int vpad_status_json(long long now_ms, char *out, size_t cap);

/* The watchdog's step at now_ms: rests silent pads, removes abandoned ones. Returns how many pads it
 * rested plus 100 x how many it removed (tests). */
int vpad_tick(long long now_ms);
/* Reads who each open pad is seated in (binder->owners) and keeps the answers (the watchdog does
 * this every VPAD_OWNER_READ_MS; tests call it by hand). Takes the lock itself; the binder is called
 * outside it. Returns how many pads were read, -1 when the binder could not read. */
int vpad_read_owners(long long now_ms);

/* One pad as pads.list sees it. */
typedef struct {
    int slot;     /* 2..4 */
    int open;
    int handle;
    int has_user; /* 1, 0, or -1 not known (vpad.hb's has_user) */
    uint32_t user;     /* the owner read back (0: not read) */
    uint32_t made_for; /* the user the pad was made for */
} vpad_seat_t;
/* The VPAD_SLOTS slots, in order. */
void vpad_seats(vpad_seat_t out[VPAD_SLOTS]);
/* How many pads are open. */
int vpad_open_count(void);
/* Removes every pad (the helper is stopping). Later opens answer vpad_stopping. Safe any time. */
void vpad_stop(void);

/* Tests: no watchdog thread (vpad_tick is called by hand). */
void vpad_test_no_watchdog(int on);
/* Tests: 1 while the watchdog thread is still running. */
int vpad_test_watchdog_running(void);
/* CLOCK_MONOTONIC in ms. */
long long vpad_now_ms(void);

#endif
