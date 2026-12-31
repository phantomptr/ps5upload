/* Host selftest for who may use the installer daemon's port (installer/peer_gate.c, #1440), over the
 * files the helper itself writes: the real mesh.c blocks, allows and asks here, so a change of its
 * file format fails this test. */
#include <arpa/inet.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "mesh.h"
#include "peer_gate.h"

static int failures;

#define CHECK(expr)                                                         \
    do {                                                                    \
        if (!(expr)) {                                                      \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #expr); \
            failures++;                                                     \
        }                                                                   \
    } while (0)

static char g_dir[256], g_v1[300];
static const uint8_t PC[32] = { 1 }, PHONE[32] = { 2 }, DOCKER[32] = { 3 };

static int allowed(const char *ip) { return inst_peer_allowed(g_v1, inet_addr(ip)); }

static void device_op(const char *op, const uint8_t key[32]) {
    char body[200], out[4096], hex[65];
    for (int i = 0; i < 32; i++) snprintf(hex + 2 * i, 3, "%02x", key[i]);
    snprintf(body, sizeof body, "{\"op\":\"%s\",\"id\":\"%s\"}", op, hex);
    CHECK(mesh_call(MESH_DEVICE, PC, body, strlen(body), out, sizeof out) > 0 && strstr(out, "\"ok\":true"));
}

static void ask_first(int on) {
    char body[64], out[4096];
    snprintf(body, sizeof body, "{\"require_approval\":%s}", on ? "true" : "false");
    CHECK(mesh_call(MESH_SETTINGS, PC, body, strlen(body), out, sizeof out) > 0);
}

int main(void) {
    char cmd[320], path[400];
    FILE *f;
    snprintf(g_dir, sizeof g_dir, "%s/inst-peer-XXXXXX", getenv("TMPDIR") ? getenv("TMPDIR") : "/tmp");
    if (!mkdtemp(g_dir)) return 2;
    snprintf(g_v1, sizeof g_v1, "%s/v1", g_dir);

    /* No list yet: the defaults, everyone on the network. */
    CHECK(allowed("192.168.1.9"));
    CHECK(mesh_start(g_dir, NULL, "test") == 0);
    CHECK(allowed("192.168.1.9"));

    /* The default setting: a stranger is let in, a blocked device is not, until it is unblocked. */
    CHECK(mesh_admit(PC, "PC", inet_addr("192.168.1.10")) == 1);
    CHECK(mesh_admit(PHONE, "Phone", inet_addr("192.168.1.11")) == 1);
    device_op("block", PHONE);
    CHECK(!allowed("192.168.1.11"));
    CHECK(allowed("192.168.1.10"));
    CHECK(allowed("192.168.1.12"));
    device_op("unblock", PHONE);
    CHECK(allowed("192.168.1.11"));

    /* Asking first: only listed devices, and never a blocked one. */
    ask_first(1);
    CHECK(allowed("192.168.1.10"));
    CHECK(!allowed("192.168.1.12"));
    CHECK(mesh_admit(DOCKER, "NAS", inet_addr("192.168.1.12")) == 0); /* asks */
    CHECK(!allowed("192.168.1.12"));
    device_op("allow", DOCKER);
    CHECK(mesh_admit(DOCKER, "NAS", inet_addr("192.168.1.12")) == 1);
    CHECK(allowed("192.168.1.12"));
    device_op("block", PHONE);
    CHECK(!allowed("192.168.1.11"));
    /* This console's own page installs through the port too. */
    CHECK(allowed("127.0.0.1"));

    /* An address shared with a device that is let in. */
    CHECK(mesh_admit((const uint8_t[32]){ 4 }, "x", inet_addr("192.168.1.11")) == 0);
    device_op("allow", (const uint8_t[32]){ 4 });
    CHECK(mesh_admit((const uint8_t[32]){ 4 }, "x", inet_addr("192.168.1.11")) == 1);
    CHECK(allowed("192.168.1.11"));

    /* Damaged lines say nothing about anyone; address 0 (never seen) is nobody's. */
    snprintf(path, sizeof path, "%s/devices", g_v1);
    f = fopen(path, "w");
    if (!f) return 2;
    fprintf(f, "\n\t\t\nkey\t1\t2\t%u\nkey\t1\t2\t0\t0\ta\nkey\t1\t2\tx\t0\ta\nkey\t1\t2\t%u\t7\ta\n",
            (unsigned)inet_addr("192.168.1.10"), (unsigned)inet_addr("192.168.1.10"));
    for (int i = 0; i < 5000; i++) fputc('9', f);
    fclose(f);
    CHECK(!allowed("192.168.1.10"));
    CHECK(!allowed("0.0.0.0"));

    /* Settings that are there and cannot be read: as if asking. (A folder in their place.) */
    snprintf(path, sizeof path, "%s/settings", g_v1);
    CHECK(unlink(path) == 0 && allowed("192.168.1.10"));
    CHECK(mkdir(path, 0700) == 0 && !allowed("192.168.1.10"));

    snprintf(cmd, sizeof cmd, "rm -rf '%s'", g_dir);
    if (system(cmd) != 0) return 2;
    if (failures) return 1;
    puts("installer peer gate: ok");
    return 0;
}
