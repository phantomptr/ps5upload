/* Host-only tests of the fixed FW 4.03 banner policy. All operations below are in-memory
 * stand-ins: this binary does not discover a process, contact a console or call the SDK. */
#include <stdio.h>
#include <string.h>

#include "rp_banner_sdk_policy.h"

static int failures, cases;
#define CHECK(c) do { if (!(c)) { fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c); failures++; } } while (0)

static const unsigned char original[RP_BANNER_SDK_BYTES] = {
    0x55,0x48,0x89,0xe5,0x41,0x57,0x41,0x56,0x41,0x54,0x53,0x80,0x3d,0x9d,0xc0,0x48,
    0x00,0x00,0x48,0x89,0xfb,0x74,0x51,0xe8,0x34,0x8d,0x14,0x00,0x48,0x8b,0x4b,0x10,
    0x41,0x89,0xc6,0x48,0x8b,0x3d,0x4e,0x11,0x48,0x00,0xbe,0x11,0x00,0x00,0x00,0x48,
    0x8b,0x41,0x38,0x48,0x8b,0x08,0x4c,0x8b,0x78,0x18,0x4c,0x8b,0x63,0x18,0x48,0x8b,
    0x5b,0x20,0xe8,0xc9,0xb5,0x13,0x00,0x44,0x88,0x70,0x10,0x4c,0x89,0xff,0x4c,0x89,
    0xe6,0x48,0x89,0xda,0x49,0x8b,0x0f,0x48,0x89,0xc1,0xe8,0x29,0x86,0x14,0x00,0x5b,
    0x41,0x5c,0x41,0x5e,0x41,0x5f,0x5d,0xc3,0xbf,0x1f,0x0d,0x00,0x00,0xe8,0x8e,0x7c,
    0xf9,0xff,0xeb,0xa3,0x66,0x66,0x66,0x2e,0x0f,0x1f,0x84,0x00,0x00,0x00,0x00,0x00
};

typedef struct {
    uint32_t firmware;
    rp_banner_sdk_target target;
    unsigned char callback[RP_BANNER_SDK_BYTES];
    unsigned ids, reads, writes;
    unsigned identify_fail, read_fail, changed_read;
    unsigned changed_pid, changed_handle, changed_base, changed_extent;
    int write_error, ignore_write;
} fixture;

static void active(unsigned char out[RP_BANNER_SDK_BYTES]) {
    memcpy(out, original, sizeof original);
    out[32] = 0x45;
    out[33] = 0x31;
    out[34] = 0xf6;
}
static uint32_t firmware(void *ctx) { return ((fixture *)ctx)->firmware; }
static int identify(void *ctx, rp_banner_sdk_target *out) {
    fixture *f = ctx;
    ++f->ids;
    if (f->ids == f->identify_fail) return -1;
    *out = f->target;
    if (f->ids == f->changed_pid) ++out->pid;
    if (f->ids == f->changed_handle) ++out->handle;
    if (f->ids == f->changed_base) out->base += 0x1000;
    if (f->ids == f->changed_extent) out->mapped_size += 0x4000;
    return 0;
}
static int read_callback(void *ctx, const rp_banner_sdk_target *target,
                         unsigned char out[RP_BANNER_SDK_BYTES]) {
    fixture *f = ctx;
    (void)target;
    ++f->reads;
    if (f->reads == f->read_fail) return -1;
    memcpy(out, f->callback, sizeof f->callback);
    if (f->reads == f->changed_read) out[80] ^= 1;
    return 0;
}
static int write_false(void *ctx, const rp_banner_sdk_target *target) {
    fixture *f = ctx;
    ++f->writes;
    /* The policy must have validated the full original immediately before its sole write. */
    CHECK(f->writes == 1);
    CHECK(f->ids == 3 && f->reads == 3);
    CHECK(!memcmp(f->callback, original, sizeof original));
    CHECK(target->pid == f->target.pid && target->handle == f->target.handle);
    CHECK(target->base == f->target.base && target->mapped_size == f->target.mapped_size);
    if (f->write_error) return -1;
    if (!f->ignore_write) active(f->callback);
    return 0;
}
static fixture setup(void) {
    fixture f;
    memset(&f, 0, sizeof f);
    f.firmware = 0x04030000u;
    f.target.pid = 42;
    f.target.handle = 7;
    f.target.base = 0x800000000ull;
    f.target.mapped_size = 5275648;
    memcpy(f.callback, original, sizeof original);
    return f;
}
static rp_banner_sdk_ops operations(fixture *f) {
    rp_banner_sdk_ops ops = {f, firmware, identify, read_callback, write_false};
    return ops;
}
static void run(fixture *f, int apply, int expected, unsigned writes) {
    rp_banner_sdk_ops ops = operations(f);
    ++cases;
    CHECK(rp_banner_sdk_run(&ops, apply) == expected);
    CHECK(f->writes == writes);
}
static void success_and_noop(void) {
    unsigned char expected[RP_BANNER_SDK_BYTES];
    fixture f = setup();
    active(expected);
    run(&f, 1, RP_BANNER_APPLIED, 1);
    CHECK(f.ids == 4 && f.reads == 4);
    CHECK(!memcmp(f.callback, expected, sizeof expected));
    f = setup();
    run(&f, 0, RP_BANNER_READY, 0);
    CHECK(f.ids == 2 && f.reads == 2);
    CHECK(!memcmp(f.callback, original, sizeof original));
    f = setup();
    active(f.callback);
    run(&f, 1, RP_BANNER_ALREADY, 0);
    CHECK(f.ids == 2 && f.reads == 2);
    f = setup();
    active(f.callback);
    run(&f, 0, RP_BANNER_ALREADY, 0);
}
static void firmware_and_bounds(void) {
    const uint32_t unsupported[] = {0, 0x04030001u, 0x04500000u, 0x13000000u};
    fixture f;
    for (size_t i = 0; i < sizeof unsupported / sizeof unsupported[0]; ++i) {
        f = setup();
        f.firmware = unsupported[i];
        run(&f, 1, RP_BANNER_FIRMWARE, 0);
        CHECK(f.ids == 0 && f.reads == 0);
    }
    f = setup(); f.target.pid = 1;
    run(&f, 1, RP_BANNER_TARGET, 0); CHECK(f.reads == 0);
    f = setup(); f.target.pid = -1;
    run(&f, 1, RP_BANNER_TARGET, 0); CHECK(f.reads == 0);
    f = setup(); f.target.base = 0xffff;
    run(&f, 1, RP_BANNER_TARGET, 0); CHECK(f.reads == 0);
    f = setup(); f.target.base = 0xffffffffffff0000ull;
    run(&f, 1, RP_BANNER_TARGET, 0); CHECK(f.reads == 0);
    f = setup(); f.target.base = 0x800000000000ull - 0x10000;
    run(&f, 1, RP_BANNER_TARGET, 0); CHECK(f.reads == 0);
    f = setup(); f.target.mapped_size = RP_BANNER_SDK_OFFSET + RP_BANNER_SDK_BYTES - 1;
    run(&f, 1, RP_BANNER_TARGET, 0); CHECK(f.reads == 0);
    f = setup(); f.target.mapped_size = RP_BANNER_SDK_OFFSET + RP_BANNER_SDK_BYTES;
    run(&f, 1, RP_BANNER_APPLIED, 1);
    f = setup(); f.target.mapped_size = 0x10000001;
    run(&f, 1, RP_BANNER_TARGET, 0); CHECK(f.reads == 0);
}
static void exact_bytes_and_discovery(void) {
    fixture f = setup();
    memset(f.callback, 0, sizeof f.callback);
    run(&f, 1, RP_BANNER_TARGET, 0);
    f = setup(); f.callback[80] ^= 1;
    run(&f, 1, RP_BANNER_TARGET, 0);
    /* A partial previous change must not be accepted as either complete known state. */
    f = setup(); f.callback[32] = 0x45;
    run(&f, 1, RP_BANNER_TARGET, 0);
    f = setup(); f.identify_fail = 1;
    run(&f, 1, RP_BANNER_TARGET, 0); CHECK(f.reads == 0);
    for (unsigned n = 1; n <= 2; ++n) {
        f = setup(); f.read_fail = n;
        run(&f, 1, RP_BANNER_TRANSPORT, 0);
    }
    for (unsigned n = 2; n <= 3; ++n) {
        f = setup(); f.identify_fail = n;
        run(&f, 1, RP_BANNER_CHANGED, 0);
        f = setup(); f.changed_read = n;
        run(&f, 1, RP_BANNER_CHANGED, 0);
        f = setup(); f.changed_pid = n;
        run(&f, 1, RP_BANNER_CHANGED, 0);
        f = setup(); f.changed_handle = n;
        run(&f, 1, RP_BANNER_CHANGED, 0);
        f = setup(); f.changed_base = n;
        run(&f, 1, RP_BANNER_CHANGED, 0);
        f = setup(); f.changed_extent = n;
        run(&f, 1, RP_BANNER_CHANGED, 0);
    }
    f = setup(); f.read_fail = 3;
    run(&f, 1, RP_BANNER_CHANGED, 0);
    f = setup(); active(f.callback); f.changed_read = 2;
    run(&f, 1, RP_BANNER_CHANGED, 0);
    f = setup(); f.changed_pid = 2;
    run(&f, 0, RP_BANNER_CHANGED, 0);
}
static void uncertain_and_postwrite(void) {
    fixture f = setup(); f.write_error = 1;
    run(&f, 1, RP_BANNER_WRITE_UNCERTAIN, 1);
    CHECK(f.ids == 3 && f.reads == 3); /* no retry or second write after uncertainty */
    f = setup(); f.ignore_write = 1;
    run(&f, 1, RP_BANNER_VERIFY_FAILED, 1);
    f = setup(); f.identify_fail = 4;
    run(&f, 1, RP_BANNER_VERIFY_FAILED, 1);
    f = setup(); f.read_fail = 4;
    run(&f, 1, RP_BANNER_VERIFY_FAILED, 1);
    f = setup(); f.changed_pid = 4;
    run(&f, 1, RP_BANNER_VERIFY_FAILED, 1);
    f = setup(); f.changed_handle = 4;
    run(&f, 1, RP_BANNER_VERIFY_FAILED, 1);
    f = setup(); f.changed_base = 4;
    run(&f, 1, RP_BANNER_VERIFY_FAILED, 1);
    f = setup(); f.changed_extent = 4;
    run(&f, 1, RP_BANNER_VERIFY_FAILED, 1);
    f = setup(); f.changed_read = 4;
    run(&f, 1, RP_BANNER_VERIFY_FAILED, 1);
}
static void missing_operations(void) {
    fixture f = setup();
    rp_banner_sdk_ops ops = operations(&f);
    ++cases;
    CHECK(rp_banner_sdk_run(NULL, 1) == RP_BANNER_TARGET);
    for (unsigned n = 0; n < 4; ++n) {
        ops = operations(&f);
        switch (n) {
        case 0: ops.firmware = NULL; break;
        case 1: ops.identify = NULL; break;
        case 2: ops.read_callback = NULL; break;
        default: ops.write_false = NULL; break;
        }
        ++cases;
        CHECK(rp_banner_sdk_run(&ops, 1) == RP_BANNER_TARGET);
        CHECK(f.ids == 0 && f.reads == 0 && f.writes == 0);
    }
    /* A read-only caller does not need a write callback. */
    ops = operations(&f); ops.write_false = NULL;
    ++cases;
    CHECK(rp_banner_sdk_run(&ops, 0) == RP_BANNER_READY);
    CHECK(f.writes == 0);
}
int main(void) {
    success_and_noop();
    firmware_and_bounds();
    exact_bytes_and_discovery();
    uncertain_and_postwrite();
    missing_operations();
    if (failures) return 1;
    printf("rp_banner_selftest: %d cases passed (mock operations only)\n", cases);
    return 0;
}
