/* tailnet_node.c on the host: the tailnet call's ops, settings on disk, start/stop/logout
 * and the status JSON. The control server here is a closed local port, so the node runs
 * and retries; the protocol and the forwarder are tested in tailnet/ (make -C tailnet test,
 * tailnet/testbed/m2-check.sh and m3-check.sh). Built with ASan + UBSan. */
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "tailnet_node.h"
#include "webui_codec.h"

static int fails, passes;
#define CHECK(c)                                                                   \
    do {                                                                           \
        if (c) passes++;                                                           \
        else {                                                                     \
            fails++;                                                               \
            fprintf(stderr, "%s:%d: FAIL: %s\n", __FILE__, __LINE__, #c);          \
        }                                                                          \
    } while (0)

static char out[65536];

static int call(const char *body) {
    int n = tailnet_node_call(body, strlen(body), out, sizeof out);
    if (n >= 0) out[n] = 0;
    return n;
}

static int str(const char *key, char *v, size_t cap) { return webui_json_str(out, strlen(out), key, v, cap); }
static int boolean(const char *key) {
    int b = -1;
    webui_json_bool(out, strlen(out), key, &b);
    return b;
}

static int file_has(const char *path, const char *needle) {
    char buf[2048];
    FILE *f = fopen(path, "r");
    if (!f) return 0;
    size_t n = fread(buf, 1, sizeof buf - 1, f);
    fclose(f);
    buf[n] = 0;
    return strstr(buf, needle) != NULL;
}

int main(void) {
    char dir[] = "/tmp/tailnet-node-selftest-XXXXXX", v[256], path[512];
    if (!mkdtemp(dir)) return 2;
    tailnet_node_set_dir(dir);

    /* nothing saved: off, the default control server */
    CHECK(call("") > 0);
    CHECK(boolean("ok") == 1 && boolean("enabled") == 0);
    CHECK(str("state", v, sizeof v) == 1 && !strcmp(v, "off"));
    CHECK(str("control_url", v, sizeof v) == 1 && !strcmp(v, TAILNET_DEFAULT_CONTROL));
    CHECK(tailnet_node_boot() == 0); /* disabled: does nothing */

    /* refused requests */
    CHECK(call("{\"op\":\"reboot\"}") > 0 && strstr(out, "unknown_op"));
    CHECK(call("{\"op\":\"enable\",\"control_url\":\"ftp://x\"}") > 0 && strstr(out, "bad_request"));
    CHECK(call("{\"op\":7}") > 0 && strstr(out, "bad_request"));

    /* enable against a closed port: the node runs and retries; settings are saved */
    CHECK(call("{\"op\":\"enable\",\"control_url\":\"http://127.0.0.1:9\",\"hostname\":\"Living room \\\"PS5\\\"\","
               "\"control_addr\":\"127.0.0.1\",\"authkey\":\"tskey-test\"}") > 0);
    CHECK(boolean("ok") == 1 && boolean("enabled") == 1);
    CHECK(str("state", v, sizeof v) == 1 && strcmp(v, "off") != 0);
    CHECK(str("hostname", v, sizeof v) == 1 && !strcmp(v, "Living room \"PS5\""));
    snprintf(path, sizeof path, "%s/settings.json", dir);
    CHECK(file_has(path, "\"enabled\":true") && file_has(path, "http://127.0.0.1:9"));
    CHECK(!file_has(path, "tskey")); /* the auth key is used once, never stored */
    snprintf(path, sizeof path, "%s/tailnet-state.json", dir);
    CHECK(access(path, F_OK) == 0); /* keys created on start */
    usleep(300 * 1000);
    CHECK(call("{\"op\":\"status\"}") > 0 && boolean("ok") == 1);
    CHECK(strstr(out, "\"peers\":[]") && strstr(out, "\"serving\":{\"udp_flows\":0,\"tcp_conns\":0}"));

    /* disable keeps the keys; boot with enabled=false stays off */
    CHECK(call("{\"op\":\"disable\"}") > 0 && boolean("enabled") == 0);
    CHECK(str("state", v, sizeof v) == 1 && !strcmp(v, "off"));
    CHECK(access(path, F_OK) == 0);

    /* boot after a restart with enabled=true starts it again (settings re-read) */
    CHECK(call("{\"op\":\"enable\"}") > 0 && boolean("enabled") == 1);
    tailnet_node_shutdown();
    tailnet_node_set_dir(dir);
    CHECK(tailnet_node_boot() == 0);
    CHECK(call("") > 0 && str("state", v, sizeof v) == 1 && strcmp(v, "off") != 0);
    CHECK(str("control_url", v, sizeof v) == 1 && !strcmp(v, "http://127.0.0.1:9"));

    /* logout forgets the keys */
    CHECK(call("{\"op\":\"logout\"}") > 0 && boolean("enabled") == 0);
    CHECK(access(path, F_OK) != 0);
    snprintf(path, sizeof path, "%s/settings.json", dir);
    CHECK(file_has(path, "\"enabled\":false"));

    /* start/stop cycles do not leak or wedge (lwIP is global in the core) */
    for (int i = 0; i < 3; i++) {
        CHECK(call("{\"op\":\"enable\"}") > 0 && boolean("enabled") == 1);
        CHECK(call("{\"op\":\"disable\"}") > 0 && boolean("enabled") == 0);
    }
    /* A stop that meets the node's "connection error" (its thread reports it while the stop
     * waits for that thread) must not wedge: stop at a spread of moments after a start, so some
     * land on the error from the closed port. */
    for (int i = 0; i < 200; i++) {
        CHECK(call("{\"op\":\"enable\"}") > 0 && boolean("enabled") == 1);
        usleep((useconds_t)(i % 40) * 100);
        CHECK(call("{\"op\":\"disable\"}") > 0 && boolean("enabled") == 0);
    }
    /* rename: any time; kept while off, and the node starts again under it while on */
    CHECK(call("{\"op\":\"rename\"}") > 0 && strstr(out, "bad_request"));
    CHECK(call("{\"op\":\"rename\",\"hostname\":\"den-ps5u\"}") > 0 && boolean("enabled") == 0);
    CHECK(str("hostname", v, sizeof v) == 1 && !strcmp(v, "den-ps5u"));
    CHECK(file_has(path, "den-ps5u"));
    CHECK(call("{\"op\":\"enable\"}") > 0 && boolean("enabled") == 1);
    CHECK(call("{\"op\":\"rename\",\"hostname\":\"living-room-ps5u\"}") > 0 && boolean("enabled") == 1);
    CHECK(str("hostname", v, sizeof v) == 1 && !strcmp(v, "living-room-ps5u"));
    CHECK(str("state", v, sizeof v) == 1 && strcmp(v, "off") != 0);
    CHECK(boolean("signed_in") == 1);

    /* PS5Upload Play's forward: only to a peer the node knows (this node has none: no control
     * server), only a real port; its state follows the node. */
    {
        unsigned lp = 0;
        const char *ferr = NULL;
        char fj[160];
        CHECK(tailnet_node_forward_open(0x64650203u, 19113, &lp, &ferr) == -1 && !strcmp(ferr, "unknown_peer"));
        CHECK(tailnet_node_forward_open(0xC0A80102u, 19113, &lp, &ferr) == -1 && !strcmp(ferr, "unknown_peer"));
        CHECK(tailnet_node_forward_open(0x64650203u, 0, &lp, &ferr) == -1 && !strcmp(ferr, "bad_port"));
        CHECK(tailnet_node_forward_json(fj, sizeof fj) > 0 && !strcmp(fj, "{\"state\":\"off\"}"));
        tailnet_node_forward_close(); /* nothing open: a no-op */
    }

    /* renew: the same node signs in again; refused while off */
    CHECK(call("{\"op\":\"renew\"}") > 0 && boolean("ok") == 1 && boolean("enabled") == 1);
    CHECK(call("{\"op\":\"disable\"}") > 0 && boolean("enabled") == 0);
    {
        unsigned lp = 0;
        const char *ferr = NULL;
        char fj[160];
        CHECK(tailnet_node_forward_open(0x64650203u, 19113, &lp, &ferr) == -1 && !strcmp(ferr, "tailnet_off"));
        CHECK(tailnet_node_forward_json(fj, sizeof fj) > 0 && !strcmp(fj, "{\"state\":\"tailnet_off\"}"));
    }
    CHECK(call("{\"op\":\"renew\"}") > 0 && strstr(out, "not_running"));

    /* the allow-list: a fresh setup lets in only listed devices; "all" is an explicit choice */
    CHECK(call("") > 0 && str("allow_mode", v, sizeof v) == 1 && !strcmp(v, "listed"));
    CHECK(!tailnet_node_allows(0x64400005u));
    CHECK(call("{\"op\":\"allow_add\",\"ip\":\"100.64.0.5\"}") > 0 && boolean("ok") == 1);
    CHECK(call("{\"op\":\"allow_add\",\"ip\":\"100.64.0.5\"}") > 0); /* twice: listed once */
    CHECK(str("allow", v, sizeof v) == 1 && !strcmp(v, "100.64.0.5"));
    CHECK(tailnet_node_allows(0x64400005u) && !tailnet_node_allows(0x64400006u));
    CHECK(call("{\"op\":\"allow_add\",\"ip\":\"192.168.1.5\"}") > 0 && strstr(out, "bad_request"));
    CHECK(call("{\"op\":\"allow_add\",\"ip\":\"100.128.0.1\"}") > 0 && strstr(out, "bad_request"));
    CHECK(call("{\"op\":\"allow\",\"allow_mode\":\"listed\",\"allow\":\"100.64.0.5,100.101.2.3, 100.64.0.5\"}") > 0);
    CHECK(str("allow", v, sizeof v) == 1 && !strcmp(v, "100.64.0.5,100.101.2.3"));
    CHECK(call("{\"op\":\"allow\",\"allow\":\"100.64.0.5,nope\"}") > 0 && strstr(out, "bad_request"));
    CHECK(call("{\"op\":\"allow\",\"allow_mode\":\"some\"}") > 0 && strstr(out, "bad_request"));
    CHECK(call("{\"op\":\"allow\",\"allow_mode\":\"all\",\"allow\":\"100.64.0.5\"}") > 0);
    CHECK(str("allow_mode", v, sizeof v) == 1 && !strcmp(v, "all") && tailnet_node_allows(0x64400077u));
    CHECK(call("{\"op\":\"allow\",\"allow_mode\":\"listed\",\"allow\":\"100.64.0.5,100.101.2.3\"}") > 0);
    /* kept across a restart, and pushed into a running node */
    tailnet_node_shutdown();
    tailnet_node_set_dir(dir);
    CHECK(call("") > 0 && str("allow_mode", v, sizeof v) == 1 && !strcmp(v, "listed"));
    CHECK(str("allow", v, sizeof v) == 1 && !strcmp(v, "100.64.0.5,100.101.2.3"));
    CHECK(call("{\"op\":\"enable\"}") > 0 && boolean("enabled") == 1);
    CHECK(tailnet_node_allows(0x64650203u) && !tailnet_node_allows(0x64400006u));
    CHECK(call("{\"op\":\"disable\"}") > 0);

    /* Settings saved before the allow-list (12.0.0): listed, with nobody on it. Never started from
     * the whole tailnet: a device gets in once its PS5Upload app adds itself at home (allow_add)
     * or the user ticks it (allow). Kept across a restart and a run of the node. */
    {
        FILE *f = fopen(path, "w");
        CHECK(f != NULL);
        if (f) {
            fputs("{\"enabled\":true,\"control_url\":\"http://127.0.0.1:9\",\"hostname\":\"old\",\"control_addr\":\"\"}\n", f);
            fclose(f);
        }
        tailnet_node_set_dir(dir);
        CHECK(call("") > 0 && str("allow_mode", v, sizeof v) == 1 && !strcmp(v, "listed"));
        CHECK(str("allow", v, sizeof v) == 1 && v[0] == 0);
        CHECK(!tailnet_node_allows(0x64400009u));
        CHECK(tailnet_node_boot() == 0); /* the node runs: still nobody, nothing seeded */
        usleep(200 * 1000);
        CHECK(call("") > 0 && str("allow", v, sizeof v) == 1 && v[0] == 0 && !tailnet_node_allows(0x64400009u));
        CHECK(call("{\"op\":\"allow_add\",\"ip\":\"100.64.0.9\"}") > 0 && boolean("ok") == 1);
        CHECK(tailnet_node_allows(0x64400009u) && !tailnet_node_allows(0x6440000au));
        CHECK(file_has(path, "\"allow_mode\":\"listed\"") && file_has(path, "100.64.0.9"));
        tailnet_node_shutdown();
        tailnet_node_set_dir(dir);
        CHECK(call("") > 0 && str("allow", v, sizeof v) == 1 && !strcmp(v, "100.64.0.9"));
        CHECK(call("{\"op\":\"disable\"}") > 0);
    }

    /* blocked_recent: devices the list turned away, for the app's "<device> tried to reach this
     * PS5: Allow / Ignore". At most 8, one per address (a repeat counts), newest first; gone once
     * allowed (allow_add) or ignored (blocked_ignore, in memory); nothing while every device is
     * let in; nothing while the node is off. */
    {
        char ipv[32];
        CHECK(call("{\"op\":\"allow\",\"allow_mode\":\"listed\",\"allow\":\"100.64.0.5\"}") > 0);
        CHECK(call("") > 0 && strstr(out, "\"blocked_recent\":[]"));
        tailnet_node_test_denied(0x64400033u, 9120); /* off: no node, nothing noted */
        CHECK(call("") > 0 && strstr(out, "\"blocked_recent\":[]"));
        CHECK(call("{\"op\":\"enable\"}") > 0 && boolean("enabled") == 1);
        tailnet_node_test_denied(0x64400005u, 9120); /* listed: never noted */
        tailnet_node_test_denied(0x64400033u, 9120);
        tailnet_node_test_denied(0x64400033u, 9120);
        CHECK(call("") > 0 && strstr(out, "\"blocked_recent\":[{\"ip\":\"100.64.0.51\""));
        CHECK(strstr(out, "\"count\":2") && strstr(out, "\"port\":9120") && strstr(out, "\"proto\":\"tcp\""));
        CHECK(!strstr(out, "\"ip\":\"100.64.0.5\",\"name\""));
        /* a flood of addresses: still 8 */
        for (unsigned i = 0; i < 20; i++) tailnet_node_test_denied(0x64400100u + i, 9295);
        CHECK(call("") > 0);
        {
            int entries = 0;
            for (const char *p = strstr(out, "\"blocked_recent\""); p && (p = strstr(p, "\"first\":")); p++) entries++;
            CHECK(entries == 8);
        }
        snprintf(ipv, sizeof ipv, "\"ip\":\"100.64.1.19\""); /* 0x64400113: the newest */
        CHECK(strstr(out, ipv) && !strstr(out, "\"ip\":\"100.64.0.51\",\"name\""));
        /* Allow: off the list of turned-away devices */
        CHECK(call("{\"op\":\"allow_add\",\"ip\":\"100.64.1.19\"}") > 0 && boolean("ok") == 1);
        CHECK(!strstr(strstr(out, "\"blocked_recent\""), ipv));
        /* Ignore: hidden; a bad address is refused */
        CHECK(call("{\"op\":\"blocked_ignore\",\"ip\":\"100.64.1.18\"}") > 0 && boolean("ok") == 1);
        CHECK(!strstr(strstr(out, "\"blocked_recent\""), "\"ip\":\"100.64.1.18\""));
        CHECK(strstr(strstr(out, "\"blocked_recent\""), "\"ip\":\"100.64.1.17\""));
        CHECK(call("{\"op\":\"blocked_ignore\",\"ip\":\"10.0.0.1\"}") > 0 && strstr(out, "bad_request"));
        CHECK(call("{\"op\":\"blocked_ignore\"}") > 0 && strstr(out, "bad_request"));
        /* every device let in: nothing turned away */
        CHECK(call("{\"op\":\"allow\",\"allow_mode\":\"all\",\"allow\":\"100.64.0.5\"}") > 0);
        CHECK(strstr(out, "\"blocked_recent\":[]"));
        CHECK(call("{\"op\":\"allow\",\"allow_mode\":\"listed\",\"allow\":\"100.64.0.5,100.101.2.3\"}") > 0);
        CHECK(call("{\"op\":\"disable\"}") > 0 && strstr(out, "\"blocked_recent\":[]"));
    }

    /* Relay addresses the app resolved (#1044: a relay given only by name, no DNS on the console):
     * shown in the status, saved, kept across a restart, pushed into a running node; bad lists
     * are refused whole; an empty list clears. No DERP map here, so nothing to resolve. */
    {
        CHECK(call("") > 0 && str("derp_addrs", v, sizeof v) == 1 && v[0] == 0);
        CHECK(strstr(out, "\"derp_resolve\":[]") != NULL);
        CHECK(call("{\"op\":\"derp_addrs\",\"derp_addrs\":\"relay.example.com=192.0.2.9,Relay2.example.com=192.0.2.10,"
                   "relay.example.com=192.0.2.11\"}") > 0 &&
              boolean("ok") == 1);
        CHECK(str("derp_addrs", v, sizeof v) == 1 &&
              !strcmp(v, "relay.example.com=192.0.2.11,Relay2.example.com=192.0.2.10"));
        CHECK(file_has(path, "\"derp_addrs\":\"relay.example.com=192.0.2.11,Relay2.example.com=192.0.2.10\""));
        static const char *bad[] = {
            "{\"op\":\"derp_addrs\",\"derp_addrs\":\"relay.example.com\"}",           /* no address */
            "{\"op\":\"derp_addrs\",\"derp_addrs\":\"relay.example.com=0.0.0.0\"}",   /* zero */
            "{\"op\":\"derp_addrs\",\"derp_addrs\":\"relay.example.com=1.2.3\"}",     /* not IPv4 */
            "{\"op\":\"derp_addrs\",\"derp_addrs\":\"relay.example.com=::1\"}",       /* IPv6 */
            "{\"op\":\"derp_addrs\",\"derp_addrs\":\"re\\\"lay=192.0.2.1\"}",         /* not a host name */
            "{\"op\":\"derp_addrs\",\"derp_addrs\":\"=192.0.2.1\"}",
            "{\"op\":\"derp_addrs\",\"derp_addrs\":7}",
        };
        for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++)
            CHECK(call(bad[i]) > 0 && strstr(out, "bad_request"));
        char many[4096];
        size_t ml = (size_t)snprintf(many, sizeof many, "{\"op\":\"derp_addrs\",\"derp_addrs\":\"");
        for (int i = 0; i < 17; i++) ml += (size_t)snprintf(many + ml, sizeof many - ml, "%sr%d.example=192.0.2.%d", i ? "," : "", i, i + 1);
        snprintf(many + ml, sizeof many - ml, "\"}");
        CHECK(call(many) > 0 && strstr(out, "bad_request")); /* 17: one over the limit */
        CHECK(call("") > 0 && str("derp_addrs", v, sizeof v) == 1 &&
              !strcmp(v, "relay.example.com=192.0.2.11,Relay2.example.com=192.0.2.10")); /* unchanged */
        /* kept across a restart; pushed into a running node (and on every start) */
        tailnet_node_shutdown();
        tailnet_node_set_dir(dir);
        CHECK(call("") > 0 && str("derp_addrs", v, sizeof v) == 1 &&
              !strcmp(v, "relay.example.com=192.0.2.11,Relay2.example.com=192.0.2.10"));
        CHECK(call("{\"op\":\"enable\"}") > 0 && boolean("enabled") == 1);
        CHECK(call("{\"op\":\"derp_addrs\",\"derp_addrs\":\"relay.example.com=192.0.2.12\"}") > 0 && boolean("ok") == 1);
        CHECK(str("derp_addrs", v, sizeof v) == 1 && !strcmp(v, "relay.example.com=192.0.2.12"));
        CHECK(call("{\"op\":\"derp_addrs\",\"derp_addrs\":\"\"}") > 0 && boolean("ok") == 1);
        CHECK(str("derp_addrs", v, sizeof v) == 1 && v[0] == 0);
        CHECK(call("{\"op\":\"disable\"}") > 0);
    }

    /* Rest mode, in every state the host can reach. The PS5 freezes the process and the core
     * notices the wall clock jump on wake: tailnet_node_test_rest_wake runs that same wake
     * sequence. On: it rejoins (state not off); paused: nothing runs and it stays paused;
     * signed out: it stays signed out. Interleaved with pause/resume, renames and list changes;
     * ASan/UBSan and the 200-cycle loop catch a leak, a wedge or a use-after-free. */
    for (int i = 0; i < 60; i++) {
        CHECK(call("{\"op\":\"enable\"}") > 0 && boolean("enabled") == 1);
        usleep((useconds_t)(i % 10) * 300);
        tailnet_node_test_rest_wake(); /* on, mid connect */
        CHECK(call("") > 0 && str("state", v, sizeof v) == 1 && strcmp(v, "off") != 0);
        if (i % 3 == 0) {
            CHECK(call("{\"op\":\"renew\"}") > 0 && boolean("ok") == 1);
            tailnet_node_test_rest_wake(); /* mid sign-in renewal */
        }
        if (i % 4 == 0) {
            char req[128];
            snprintf(req, sizeof req, "{\"op\":\"rename\",\"hostname\":\"ps5-%d\"}", i);
            CHECK(call(req) > 0 && boolean("enabled") == 1);
            tailnet_node_test_rest_wake();
        }
        if (i % 5 == 0) CHECK(call("{\"op\":\"allow_add\",\"ip\":\"100.64.1.1\"}") > 0);
        CHECK(call("{\"op\":\"disable\"}") > 0 && boolean("enabled") == 0);
        tailnet_node_test_rest_wake(); /* paused: nothing to wake */
        CHECK(call("") > 0 && str("state", v, sizeof v) == 1 && !strcmp(v, "off") && boolean("enabled") == 0);
    }
    /* The console going to rest (power_phase.c pauses the node): no sockets, then rejoin. Paused
     * while off, a node switched on starts paused; interleaved with wakes, renames and stops. */
    CHECK(tailnet_node_paused() == 0);
    CHECK(call("{\"op\":\"enable\"}") > 0 && boolean("enabled") == 1);
    for (int i = 0; i < 40; i++) {
        CHECK(tailnet_node_set_paused(1) == 0 && tailnet_node_paused() == 1);
        CHECK(!strcmp(tailnet_node_brief(), "on,paused"));
        if (i % 3 == 0) tailnet_node_test_rest_wake(); /* a wake seen by the core while paused */
        usleep((useconds_t)(i % 5) * 400);
        CHECK(call("") > 0 && str("state", v, sizeof v) == 1 && strcmp(v, "off") != 0);
        if (i % 4 == 0) {
            char req[128];
            snprintf(req, sizeof req, "{\"op\":\"rename\",\"hostname\":\"rest-%d\"}", i);
            CHECK(call(req) > 0 && boolean("enabled") == 1); /* restarted under the new name, still paused */
            CHECK(tailnet_node_paused() == 1);
        }
        if (i % 5 == 0) {
            CHECK(call("{\"op\":\"disable\"}") > 0 && !strcmp(tailnet_node_brief(), "off,paused"));
            CHECK(call("{\"op\":\"enable\"}") > 0 && boolean("enabled") == 1); /* starts paused */
        }
        CHECK(tailnet_node_set_paused(0) == 0 && tailnet_node_paused() == 0);
        CHECK(tailnet_node_set_paused(0) == 0); /* again: nothing to do */
    }
    {
        /* a few seconds paused: the core reports it */
        CHECK(tailnet_node_set_paused(1) == 0);
        int seen = 0;
        for (int i = 0; i < 50 && !seen; i++) {
            usleep(100 * 1000);
            seen = call("") > 0 && str("state", v, sizeof v) == 1 && !strcmp(v, "paused");
        }
        CHECK(seen);
        CHECK(tailnet_node_set_paused(0) == 0);
        int left = 0;
        for (int i = 0; i < 50 && !left; i++) {
            usleep(100 * 1000);
            left = call("") > 0 && str("state", v, sizeof v) == 1 && strcmp(v, "paused") != 0;
        }
        CHECK(left);
    }
    {
        /* The core closing every socket by itself (errno 163 on one of them: a rest the console did
         * not announce). power_phase takes the signal once; the node stays closed (no self-resume
         * on the console) until power_phase resumes it, and a set_paused(0) never resumes an episode
         * power_phase has not taken. */
        int e = 0, got = 0;
        char what[160] = "";
        while (tailnet_node_take_down(&e, what, sizeof what)) {
        }
        tailnet_node_test_net_down(163);
        for (int i = 0; i < 50 && !got; i++) {
            usleep(50 * 1000);
            got = tailnet_node_take_down(&e, what, sizeof what);
        }
        CHECK(got && e == 163 && strstr(what, "errno 163"));
        CHECK(!tailnet_node_take_down(&e, what, sizeof what)); /* once per episode */
        CHECK(tailnet_node_net_down() && !strcmp(tailnet_node_brief(), "on,closed"));
        usleep(1200 * 1000);
        CHECK(tailnet_node_net_down()); /* never back by itself here */
        CHECK(call("") > 0 && str("state", v, sizeof v) == 1 && !strcmp(v, "paused"));
        /* power_phase: going down (pause), then settled (resume) */
        CHECK(tailnet_node_set_paused(1) == 0 && !strcmp(tailnet_node_brief(), "on,paused,closed"));
        CHECK(tailnet_node_set_paused(0) == 0 && !tailnet_node_net_down());
        int back = 0;
        for (int i = 0; i < 50 && !back; i++) {
            usleep(100 * 1000);
            back = call("") > 0 && str("state", v, sizeof v) == 1 && strcmp(v, "paused") != 0;
        }
        CHECK(back);
        /* its pause never landed: the settled poll's set_paused(0) resumes a taken episode */
        tailnet_node_test_net_down(163);
        got = 0;
        for (int i = 0; i < 50 && !got; i++) {
            usleep(50 * 1000);
            got = tailnet_node_take_down(&e, what, sizeof what);
        }
        CHECK(got && tailnet_node_net_down());
        CHECK(tailnet_node_set_paused(0) == 0 && !tailnet_node_net_down());
        /* ... but never one it has not taken yet (the signal still pending) */
        tailnet_node_test_net_down(163);
        for (int i = 0; i < 50 && !tailnet_node_net_down(); i++) usleep(20 * 1000);
        usleep(200 * 1000); /* the core's event is out: pending */
        CHECK(tailnet_node_set_paused(0) == 0 && tailnet_node_net_down());
        CHECK(tailnet_node_take_down(&e, what, sizeof what) == 1);
        CHECK(tailnet_node_set_paused(1) == 0 && tailnet_node_set_paused(0) == 0 && !tailnet_node_net_down());
        /* a stop and start while closed: the new node starts clean */
        tailnet_node_test_net_down(ENETDOWN);
        for (int i = 0; i < 50 && !tailnet_node_net_down(); i++) usleep(20 * 1000);
        CHECK(call("{\"op\":\"rename\",\"hostname\":\"after-close\"}") > 0 && boolean("enabled") == 1);
        CHECK(!tailnet_node_net_down());
        while (tailnet_node_take_down(&e, what, sizeof what)) {
        }
    }
    CHECK(call("{\"op\":\"disable\"}") > 0 && !strcmp(tailnet_node_brief(), "off"));

    /* "Also reach these ports": off by default; a list with ranges, "All TCP ports", the FTP
     * helper; refused: bad entries, the helper's own console-only ports, too many; kept across a
     * restart and pushed into a running node (counters in the status). */
    {
        char sp[512];
        snprintf(sp, sizeof sp, "%s/settings.json", dir);
        CHECK(call("") > 0 && strstr(out, "\"extra_ports\":{\"on\":false,\"all\":false,\"list\":\"\",\"ftp\":false,"
                                          "\"active\":0,\"total\":0,\"refused\":0}"));
        CHECK(call("{\"op\":\"ports\",\"extra_ports\":\"2121, 8084 744,2122-2130,8084\"}") > 0 && boolean("ok") == 1);
        CHECK(strstr(out, "\"extra_ports\":{\"on\":true,\"all\":false,\"list\":\"2121,8084,744,2122-2130\",\"ftp\":false"));
        CHECK(file_has(sp, "\"extra_ports\":\"2121,8084,744,2122-2130\"") && file_has(sp, "\"all_ports\":false"));
        const char *bad[] = {"0",     "65536", "2130-2122", "21a",  "-5",   "5-",          "1-2-3",
                             "9181",  "9187",  "1-1025",    "8,9,", "123456", "2121;2122", "9180"};
        for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
            char body[128];
            snprintf(body, sizeof body, "{\"op\":\"ports\",\"extra_ports\":\"%s\"}", bad[i]);
            int n = call(body);
            int refused = n > 0 && strstr(out, "\"ok\":false");
            /* "8,9," is fine (a trailing comma) */
            CHECK(!strcmp(bad[i], "8,9,") ? !refused : refused);
            if (!strcmp(bad[i], "9181") || !strcmp(bad[i], "9180")) CHECK(strstr(out, "reserved_port") != NULL);
            if (!strcmp(bad[i], "1-1025")) CHECK(strstr(out, "too_many_ports") != NULL);
        }
        CHECK(call("{\"op\":\"ports\",\"extra_ports\":\"9100-9200\"}") > 0 && boolean("ok") == 1); /* a range around 9181: fine */
        {
            /* more than TN_EXTRA_RANGES_MAX entries */
            char body[512] = "{\"op\":\"ports\",\"extra_ports\":\"";
            for (int i = 0; i < 33; i++) snprintf(body + strlen(body), sizeof body - strlen(body), "%d,", 3000 + i);
            snprintf(body + strlen(body), sizeof body - strlen(body), "\"}");
            CHECK(call(body) > 0 && strstr(out, "too_many_ports"));
        }
        CHECK(call("{\"op\":\"ports\",\"extra_ports\":\"2121\",\"all_ports\":\"yes\"}") > 0 && strstr(out, "bad_request"));
        CHECK(call("{\"op\":\"ports\",\"all_ports\":true,\"ftp_pasv\":true}") > 0 && boolean("ok") == 1);
        CHECK(strstr(out, "\"extra_ports\":{\"on\":true,\"all\":true,\"list\":\"9100-9200\",\"ftp\":true"));
        CHECK(file_has(sp, "\"all_ports\":true") && file_has(sp, "\"ftp_pasv\":true"));
        /* kept across a restart, pushed into a running node */
        tailnet_node_shutdown();
        tailnet_node_set_dir(dir);
        CHECK(call("{\"op\":\"enable\"}") > 0 && boolean("enabled") == 1);
        CHECK(strstr(out, "\"extra_ports\":{\"on\":true,\"all\":true,\"list\":\"9100-9200\",\"ftp\":true,\"active\":0,"
                          "\"total\":0,\"refused\":0}"));
        /* off: an empty list and both switches off */
        CHECK(call("{\"op\":\"ports\",\"extra_ports\":\"\",\"all_ports\":false,\"ftp_pasv\":false}") > 0);
        CHECK(strstr(out, "\"extra_ports\":{\"on\":false,\"all\":false,\"list\":\"\",\"ftp\":false"));
        CHECK(call("{\"op\":\"disable\"}") > 0);
    }

    /* "Extra public address" (#1055): empty by default; IPv4 literals with a port, up to 4, repeats
     * dropped; refused: host names, IPv6, private and reserved addresses, too many, a missing field;
     * saved, kept across a restart, pushed into a running node; "" clears it. */
    {
        char sp[512];
        snprintf(sp, sizeof sp, "%s/settings.json", dir);
        CHECK(call("") > 0 && strstr(out, "\"extra_endpoints\":{\"list\":\"\",\"max\":4,\"hits\":0}"));
        CHECK(call("{\"op\":\"endpoints\",\"extra_endpoints\":\"203.0.113.5:40000, 198.51.100.7:41641,203.0.113.5:40000\"}") > 0 &&
              boolean("ok") == 1);
        CHECK(strstr(out, "\"extra_endpoints\":{\"list\":\"203.0.113.5:40000,198.51.100.7:41641\",\"max\":4"));
        CHECK(file_has(sp, "\"extra_endpoints\":\"203.0.113.5:40000,198.51.100.7:41641\""));
        struct {
            const char *in, *err;
        } bad[] = {
            {"vps.example.com:40000", "bad_endpoint"}, {"203.0.113.5", "bad_endpoint"},
            {"203.0.113.5:70000", "bad_endpoint"},     {"[2001:db8::1]:40000", "ipv6_unsupported"},
            {"192.168.1.20:41641", "not_public"},      {"100.101.102.103:41641", "not_public"},
            {"1.1.1.1:1,1.1.1.2:1,1.1.1.3:1,1.1.1.4:1,1.1.1.5:1", "too_many_endpoints"},
        };
        for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
            char body[160];
            snprintf(body, sizeof body, "{\"op\":\"endpoints\",\"extra_endpoints\":\"%s\"}", bad[i].in);
            CHECK(call(body) > 0 && strstr(out, "\"ok\":false") && strstr(out, bad[i].err));
        }
        CHECK(call("{\"op\":\"endpoints\"}") > 0 && strstr(out, "bad_request"));
        CHECK(call("{\"op\":\"endpoints\",\"extra_endpoints\":5}") > 0 && strstr(out, "\"ok\":false"));
        /* nothing changed by the refusals */
        CHECK(file_has(sp, "\"extra_endpoints\":\"203.0.113.5:40000,198.51.100.7:41641\""));
        /* kept across a restart, pushed into a running node */
        tailnet_node_shutdown();
        tailnet_node_set_dir(dir);
        CHECK(call("{\"op\":\"enable\"}") > 0 && boolean("enabled") == 1);
        CHECK(strstr(out, "\"extra_endpoints\":{\"list\":\"203.0.113.5:40000,198.51.100.7:41641\",\"max\":4,\"hits\":0}"));
        CHECK(call("{\"op\":\"endpoints\",\"extra_endpoints\":\"198.51.100.7:40001\"}") > 0 && boolean("ok") == 1);
        CHECK(strstr(out, "\"list\":\"198.51.100.7:40001\""));
        /* the other settings are untouched by it */
        CHECK(call("{\"op\":\"ports\",\"extra_ports\":\"2121\"}") > 0 && strstr(out, "\"list\":\"198.51.100.7:40001\""));
        CHECK(call("{\"op\":\"ports\",\"extra_ports\":\"\"}") > 0);
        CHECK(call("{\"op\":\"endpoints\",\"extra_endpoints\":\"\"}") > 0 && boolean("ok") == 1);
        CHECK(strstr(out, "\"extra_endpoints\":{\"list\":\"\",\"max\":4"));
        CHECK(file_has(sp, "\"extra_endpoints\":\"\""));
        CHECK(call("{\"op\":\"disable\"}") > 0);
    }

    /* a restart while paused stays paused; switched on later it starts cleanly */
    tailnet_node_shutdown();
    tailnet_node_set_dir(dir);
    CHECK(tailnet_node_boot() == 0);
    CHECK(call("") > 0 && boolean("enabled") == 0 && str("state", v, sizeof v) == 1 && !strcmp(v, "off"));
    CHECK(call("{\"op\":\"enable\"}") > 0 && boolean("enabled") == 1);
    for (int i = 0; i < 100; i++) tailnet_node_test_rest_wake(); /* many wakes in a row */
    CHECK(call("") > 0 && str("state", v, sizeof v) == 1 && strcmp(v, "off") != 0);
    /* signed out: rest and wake leave it signed out and off */
    CHECK(call("{\"op\":\"logout\"}") > 0 && boolean("enabled") == 0 && boolean("signed_in") == 0);
    tailnet_node_test_rest_wake();
    CHECK(call("") > 0 && boolean("enabled") == 0 && boolean("signed_in") == 0);
    tailnet_node_shutdown();

    unlink(path);
    snprintf(path, sizeof path, "%s/tailnet-state.json", dir);
    unlink(path);
    rmdir(dir);
    printf("tailnet_node_selftest: %d passed, %d failed\n", passes, fails);
    return fails ? 1 : 0;
}
