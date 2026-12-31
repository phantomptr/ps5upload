/* The devices that use this console, and what they share through it (8.0.0, the multi-device mesh).
 *
 * Every phone, computer and Docker engine that connects is a device. The console keeps:
 *   - the device list (MESH_DIR/v1/devices): name, kind, OS, app version, first/last seen, address,
 *     blocked; the user can rename, remove or block one;
 *   - settings (MESH_DIR/v1/settings): require approval for new devices, forget unseen devices after N
 *     days;
 *   - with approval on, the devices that asked to connect (memory only, 10 minutes each): any device
 *     already let in, or the console's own page, answers Allow (the device gets in on its next try)
 *     or Decline; how each listed device was let in (MESH_DIR/v1/via);
 *   - what each online device is doing (presence, memory only), locks that keep two devices from the
 *     same install / folder / power action (memory only, they lapse), and a short event list;
 *   - shared documents (MESH_DIR/v1/doc-<name>): opaque JSON objects with a revision, written only
 *     against the revision the writer read (the engine merges and retries).
 *
 * Every reply is JSON. A refusal is {"ok":false,"err":"<token>"}; a lock someone else holds or a stale
 * document write are answers, not refusals ({"ok":true,"got":false,...}, {"ok":true,"saved":false,...}).
 * The trust store itself (AVA1 peers) belongs to the AVA1 server; this module asks it to forget a key
 * through the hooks and answers its admission questions.
 *
 * Thread safety: one lock inside; hooks are always called with it released. */
#ifndef PS5UPLOAD_MESH_H
#define PS5UPLOAD_MESH_H

#include <stddef.h>
#include <stdint.h>

#define MESH_DIR "/data/ps5upload/mesh"
#define MESH_MAX_DEVICES 64
#define MESH_ACTIVITY_MAX 1536u        /* one device's presence (a JSON array) */
#define MESH_DOC_MAX (160u * 1024u)    /* one shared document */
#define MESH_DOCS_MAX 32
#define MESH_LOCKS_MAX 64
#define MESH_ASKS_MAX 8 /* devices waiting for the owner's Allow / Decline */
#define MESH_EVENTS_MAX 32
#define MESH_REQ_MAX (MESH_DOC_MAX + 1024u)
#define MESH_REPLY_MAX (200u * 1024u)
#define MESH_PRUNE_DEFAULT_DAYS 90u

typedef struct {
    uint8_t key[32];
    uint32_t ip;   /* network order */
    char name[64]; /* from the handshake: listed for a device that never says hello (an older app) */
} mesh_online_t;

typedef struct {
    /* Devices with a live session now; returns how many (<= max). */
    int (*online)(mesh_online_t *out, int max);
    /* Remove a key from the trust store and end its sessions; 0 or -1. */
    int (*forget)(const uint8_t key[32]);
    /* Wall-clock milliseconds since 1970. */
    uint64_t (*now_ms)(void);
    /* Milliseconds on a clock that never jumps (lock expiry); NULL: CLOCK_MONOTONIC. */
    uint64_t (*mono_ms)(void);
} mesh_hooks_t;

/* The console's own page (Minion) as a lock holder (#1073): the AVA1 owner key its jobs carry
 * (webui_api.c k_console_id). It has no session, so a lock it holds is always live (until its ttl)
 * and is shown as "This PS5". */
extern const uint8_t MESH_CONSOLE_KEY[32];

/* Take (take = 1) or release the lock `name` as the console's page, owner "minion". 1 taken or
 * released; 0 another holder has it (by_name and held_label say who and what, when given); -1 the
 * call failed. A take by the page while it holds the lock renews it. */
int mesh_console_lock(int take, const char *name, const char *label, unsigned ttl_s, char *by_name, size_t by_cap,
                      char *held_label, size_t label_cap);

/* Who holds the live lock `name`: 1 with the holder's shown name, its label and whether it is the
 * console's page; 0 when nobody does. */
int mesh_lock_holder(const char *name, char *by_name, size_t by_cap, char *label, size_t label_cap, int *console);

/* Up to `max` known devices' keys and shown names; how many. */
int mesh_device_names(uint8_t (*keys)[32], char (*names)[64], int max);

/* Wall-clock milliseconds since 1970: the clock the device list's dates use. */
uint64_t mesh_wall_ms(void);

/* Loads the device list and settings from dir (created when missing). 0, or -1 when dir cannot be
 * made (the module then keeps everything in memory). Calling it again replaces the state (tests). */
int mesh_start(const char *dir, const mesh_hooks_t *hooks, const char *helper_version);

/* on = 1: a device that connects or says hello is not written to the drive yet. 0: written now if any
 * was. A person's own change (rename, block, settings) is always written at once (power_phase.c, #1454). */
void mesh_hold_saves(int on);

/* Handshake admission for a key that is not trusted yet: 1 trust it (added to the list), 0 the pairing
 * rules (approval is required: the device is listed as asking until someone allows or declines it;
 * once allowed, this answers 1), -1 refuse (blocked). */
int mesh_admit(const uint8_t key[32], const char *name, uint32_t ip);
/* Nonzero when key is blocked. */
int mesh_refused(const uint8_t key[32]);

enum {
    MESH_HELLO = 1,    /* {name,kind,os,app,proto[,play]} -> {you,helper,rev,settings,new} */
    MESH_STATE = 2,    /* {since,ev} -> {rev,same} | the whole picture (devices, asks, locks, events) */
    MESH_ACTIVITY = 3, /* {items:[...]} -> {ok,rev} */
    MESH_LOCK = 4,     /* {op:take|release,name,ttl,force,label} -> {ok,got,...} */
    MESH_DEVICE = 5,   /* {op:rename|remove|block|unblock|allow|decline,id,name} -> {ok} */
    MESH_SETTINGS = 6, /* {require_approval?,prune_days?} -> settings */
    MESH_DOC_GET = 7,  /* {name} -> {rev,doc} (doc null: never written; err doc_unreadable: unknown) */
    MESH_DOC_PUT = 8,  /* {name,base,doc} -> {ok,saved,rev[,doc]} (never over a doc_unreadable one) */
    MESH_ANNOUNCE = 9, /* {kind,text} -> {ok,rev} */
};

/* The lease table's mesh lock aliases (lease_runtime.c): `before` answers a MESH_LOCK call itself
 * (returns the reply length) or -1 to let the mesh go on; `after` sees the mesh's reply. Set once
 * at start; NULL: none (tests). */
void mesh_set_lock_hooks(int (*before)(const uint8_t *, const char *, size_t, char *, size_t),
                         void (*after)(const uint8_t *, const char *, size_t, const char *));

/* Runs one call as `caller`. Writes the JSON reply into out (NUL-terminated) and returns its length,
 * or -1 when even a refusal does not fit. */
int mesh_call(int which, const uint8_t caller[32], const char *body, size_t n, char *out, size_t cap);

/* The engines connected now, for PS5Upload Play (the helper's loopback app API, app_api.h):
 *   {"engine": E | null, "online": [E, ...]}
 *   E = {"id":"<64 hex>","name","kind","version","addr":"a.b.c.d","tailnet":bool,"port":N|null,
 *        "join_ws":"/..."|null,"app_ws":"/..."|null}
 * "id" is the engine's id (its AVA1 public key in hex, the engine's mesh_api::id_hex): the app keeps
 * computers and friend passes by it, never by address.
 * An engine says where PS5Upload Play reaches it in its hello (MESH_HELLO, engines from 13):
 *   "play":{"port":<its HTTP port>,"join_ws":"/api/join/ws","app_ws":"/api/play/app"}
 * kept in memory only (never saved, never in MESH_STATE, so older apps see nothing new) and
 * cleared by a hello without it; or with the same fields in one item of its presence
 * (MESH_ACTIVITY), which wins when both are there:
 *   {"kind":"play_host","port":...,"join_ws":...,"app_ws":...}
 * (no engine sends that item: older apps list every presence item as something the device is
 * doing). "engine" is the online device offering either (the one heard from last when there are
 * several: its presence's time for the item, its last contact for the hello); a port or path that
 * is missing or not valid is null. "addr" is the address its AVA1 session comes from, never one
 * the engine names. Blocked devices are left out. Returns the length, or -1. */
int mesh_engines_json(char *out, size_t cap);

/* One device as Play Rooms and PS5Upload Play's grants name it (play_host.c). */
typedef struct {
    char name[64];     /* its nickname, else its own name */
    char kind[16];     /* desktop, phone, docker, ... */
    uint32_t ip;       /* network order, where its AVA1 session came from (0: never) */
    int online;        /* a live session now */
    unsigned play_port;          /* where PS5Upload Play reaches it (0: not said) */
    char app_ws[128];            /* its app socket path ("": not said) */
} mesh_engine_t;
/* The device with this key: 1 and *out filled, 0 when unknown or blocked. */
int mesh_engine_info(const uint8_t key[32], mesh_engine_t *out);

#endif
