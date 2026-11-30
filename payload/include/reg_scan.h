/* Read-only registry reads for automation and diagnosis: `reg.read` (protocol/ps5upload-ava1/MGMT_METHODS.md).
 *
 * The engine asks for a list of keys and key ranges in one compact string, the helper reads each
 * one through sceRegMgrGet* (sys_registry.c) and answers the keys that exist with their values.
 * Nothing is ever written: there is no set here.
 *
 *   {"q":"<item>,<item>,...","skip":N,"budget_ms":N,"misses":true}
 *
 *   item:  <type>[<size>]:<key>[+<count>[/<step>]]
 *   type:  i  an int (4 bytes)
 *          s  a string, read into a buffer of <size> bytes (default 2048)
 *          b  binary, exactly <size> bytes (1..2048; required)
 *          a  any: int first, then string; then binary: of exactly <size> bytes when given, else
 *             (the key exists but is neither) the size Sony accepts, found by trying 1..2048
 *   key:   decimal or 0x hex; +count reads count keys from it, step apart (default 1)
 *
 * Every probe is numbered in request order; "skip" leaves out the first N (to go on from an
 * answer's "next"). One call reads at most REG_SCAN_MAX_PROBES keys and stops early when its time
 * (budget_ms, default 6000, at most 20000) or its answer room runs out: "next" is then the probe
 * to start from, else -1.
 *
 *   -> {"ok":true,"probed":P,"found":F,"next":N|-1,"elapsed_ms":E,
 *       "entries":[{"key":K,"type":"int","value":V}
 *                 |{"key":K,"type":"str","value":"..."}
 *                 |{"key":K,"type":"bin","size":S,"hex":"..."}
 *                 |{"key":K,"type":"str"|"bin"|"int","redacted":true,"size":S,"hash":"<fnv1a32>"}],
 *       "miss":{"i:0x...":n,"s:0x...":n,"b:0x...":n}}       (with "misses":true: Sony's answers to keys not found)
 *   refused: {"ok":false,"err":"bad_request"|"too_many"|"no_registry"}
 *
 * Secrets never leave the console: a value that could be a password, token, account id, email,
 * Wi-Fi key or Remote Play key is answered as "redacted" with a short hash, so a diff still sees
 * it change (reg_scan_redacted).
 *
 * The Sony calls run under sony_api_lock, taken for at most REG_SCAN_LOCK_CHUNK probes at a time,
 * so a long scan never holds other Sony calls off for long. The calls are behind reg_scan_ops_t so
 * a host test can fake them (payload/tests/reg_scan_selftest.c). */
#ifndef PS5UPLOAD_REG_SCAN_H
#define PS5UPLOAD_REG_SCAN_H

#include <stddef.h>
#include <stdint.h>

#define REG_SCAN_MAX_PROBES 8192u
#define REG_SCAN_MAX_ITEMS 256u
#define REG_SCAN_REQ_MAX 8192u
#define REG_SCAN_OUT_MAX (60u * 1024u)
#define REG_SCAN_STR_DEFAULT 2048u
#define REG_SCAN_VALUE_MAX 2048u
#define REG_SCAN_LOCK_CHUNK 64u
#define REG_SCAN_BUDGET_DEFAULT_MS 6000
#define REG_SCAN_BUDGET_MAX_MS 20000
/* Sony's answers, measured on 13.60 (2026-11-29): no such key, a key of another type, a binary
 * key read with another size. A full 2048-key auto sweep took 38 ms. */
#define REG_RC_NOT_FOUND 0x800d0203u
#define REG_RC_WRONG_TYPE 0x800d0207u
#define REG_RC_WRONG_SIZE 0x800d0208u

typedef struct {
    /* 0 found, else Sony's answer (or a SYS_REGISTRY_ERR_*) in *rc. */
    int (*get_int)(uint32_t key, int *val, uint32_t *rc);
    int (*get_str)(uint32_t key, char *buf, size_t cap, uint32_t *rc);
    int (*get_bin)(uint32_t key, void *buf, size_t size, uint32_t *rc);
    void (*lock)(void);
    void (*unlock)(void);
    long long (*now_ms)(void);
} reg_scan_ops_t;

/* The console's own ops (sys_registry.c, sony_api_lock). */
const reg_scan_ops_t *reg_scan_console_ops(void);

/* 1 when a key's value must not leave the console (see the header comment). `is_int` lets plain
 * settings numbers through outside the few keys where an int is itself a secret. */
int reg_scan_redacted(uint32_t key, int is_int);

/* Runs one request; writes the answer (always JSON) and returns its length, or -1 when `cap` is
 * too small for even a refusal. */
int reg_scan_json(const reg_scan_ops_t *ops, const char *body, size_t n, char *out, size_t cap);

#endif /* PS5UPLOAD_REG_SCAN_H */
