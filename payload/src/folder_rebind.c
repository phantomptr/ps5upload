/* Folder games put back after a restart (#1084): see folder_rebind.h. */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "folder_rebind.h"
#include "net_ports.h"
#include "power_phase.h"
#include "proc_identity.h"
#include "proc_list.h"
#include "register.h"
#include "start_trace.h"
#include "webui_codec.h"

#define REBIND_APP_BASE "/user/app"
#define REBIND_POLL_S 60
#define REBIND_TITLES_MAX 256
/* HyperHEN's readiness marker for its built-in mount engine (the PC app's check reads it too). */
#define REBIND_HYPERHEN_READY "/system_tmp/hyperhen/ready/automount"

typedef struct {
    char id[REGISTER_MAX_TITLE_ID];
    folder_rebind_action_t last;
    int failures;
} rebind_seen_t;

/* Only the pass thread touches these. */
static rebind_seen_t g_seen[REBIND_TITLES_MAX];
static int g_nseen;

static rebind_seen_t *seen_find(const char *id) {
    for (int i = 0; i < g_nseen; i++)
        if (strcmp(g_seen[i].id, id) == 0) return &g_seen[i];
    return NULL;
}

static rebind_seen_t *seen_add(const char *id) {
    if (g_nseen >= REBIND_TITLES_MAX) return NULL;
    rebind_seen_t *s = &g_seen[g_nseen++];
    snprintf(s->id, sizeof s->id, "%s", id);
    s->last = FOLDER_REBIND_NOT_OURS;
    s->failures = 0;
    return s;
}

static int kraken_dir_present(void) {
    struct stat st;
    return stat(FOLDER_REBIND_KRAKEN_DIR, &st) == 0 && S_ISDIR(st.st_mode);
}

/* Which mount payload runs now, "" when none: by process name, HyperHEN's readiness marker, or
 * Kraken Mount's folder plus its API port (a loader may list it as "payload.elf", #1184). */
static const char *mounter_running(int *kraken_dir_out, int *kraken_port_out) {
    struct stat st;
    int kdir = kraken_dir_present();
    int kport = kdir && net_ports_tcp_held(FOLDER_REBIND_KRAKEN_PORT) == 1;
    if (kraken_dir_out) *kraken_dir_out = kdir;
    if (kraken_port_out) *kraken_port_out = kport;
    if (proc_find_pid_matching(folder_rebind_is_mounter_process) > 0) return "process";
    if (stat(REBIND_HYPERHEN_READY, &st) == 0) return "hyperhen";
    if (folder_rebind_kraken_running(kdir, kport)) return "kraken";
    return "";
}

int folder_rebind_enabled(void) {
    return access(FOLDER_REBIND_OFF_PATH, F_OK) != 0;
}

int folder_rebind_set_enabled(int on) {
    if (on) return (unlink(FOLDER_REBIND_OFF_PATH) == 0 || errno == ENOENT) ? 0 : -1;
    int fd = open(FOLDER_REBIND_OFF_PATH, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) return -1;
    static const char note[] = "off\n";
    ssize_t w = write(fd, note, sizeof note - 1);
    int e = errno;
    close(fd);
    if (w != (ssize_t)(sizeof note - 1)) {
        errno = w < 0 ? e : EIO;
        return -1;
    }
    return 0;
}

int folder_rebind_call(const char *body, size_t n, char *out, size_t cap) {
    int on = 0, k;
    int has = webui_json_bool(body ? body : "", body ? n : 0, "enabled", &on);
    if (has < 0) {
        k = snprintf(out, cap, "{\"ok\":false,\"err\":\"bad_enabled\"}");
        return k < 0 || (size_t)k >= cap ? -1 : k;
    }
    if (has == 1) {
        int was = folder_rebind_enabled();
        if (folder_rebind_set_enabled(on) != 0) {
            k = snprintf(out, cap, "{\"ok\":false,\"err\":\"save_failed\",\"errno\":%d}", errno);
            return k < 0 || (size_t)k >= cap ? -1 : k;
        }
        if (was != on)
            fprintf(stderr, "[rebind] mount registered folder games again after a restart: %s\n", on ? "on" : "off");
    }
    k = snprintf(out, cap, "{\"ok\":true,\"enabled\":%s,\"mounter\":\"%s\"}",
                 folder_rebind_enabled() ? "true" : "false", mounter_running(NULL, NULL));
    return k < 0 || (size_t)k >= cap ? -1 : k;
}

/* Returns 0 when the pass waited (the first pass is then still to come), 1 otherwise. `may_wait`:
 * the first pass has not waited yet (it waits once at most). */
static int rebind_pass(int first, int may_wait) {
    int bound = 0, failed = 0, waiting = 0, ours = 0;
    int kdir = 0, kport = 0;
    int enabled = folder_rebind_enabled();
    const char *who = enabled ? mounter_running(&kdir, &kport) : "";
    int mounter = who[0] != '\0';
    /* No wait when another mount payload already runs: the pass leaves every title alone anyway
     * (seen on a PS5 Pro with a leftover /data/krakenmount and ShadowMount+ running). */
    switch (folder_rebind_pass_plan(enabled, first && may_wait && !mounter, kdir, kport)) {
    case FOLDER_REBIND_PASS_OFF:
        if (first) fprintf(stderr, "[rebind] off in Settings: registered folder games are left as they are\n");
        return 1;
    case FOLDER_REBIND_PASS_WAIT:
        fprintf(stderr, "[rebind] Kraken Mount is on this console but not up yet: first pass in a minute\n");
        return 0;
    case FOLDER_REBIND_PASS_RUN:
        break;
    }
    DIR *d = opendir(REBIND_APP_BASE);
    if (!d) return 1;
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        const char *id = de->d_name;
        if (strlen(id) != 9) continue; /* a title id; register_rebind_folder_title checks the rest */
        /* Asked before each game, not only before the pass: the console may start going down in
         * between (#1184). */
        if (power_phase_quiet()) break;
        rebind_seen_t *s = seen_find(id);
        char src[512];
        const char *err = NULL;
        folder_rebind_action_t a =
            register_rebind_folder_title(id, mounter, s ? s->failures : 0, src, sizeof src, &err);
        if (a == FOLDER_REBIND_NOT_OURS || a == FOLDER_REBIND_TILE) continue;
        ours++;
        if (!s) s = seen_add(id);
        if (a == FOLDER_REBIND_DONE) bound++;
        if (a == FOLDER_REBIND_FAILED) failed++;
        if (a == FOLDER_REBIND_NO_SOURCE) waiting++;
        if (!s || folder_rebind_worth_logging(s->last, a)) {
            fprintf(stderr, "[rebind] %s: %s (%s)%s%s\n", id, folder_rebind_action_name(a), src,
                    err ? ": " : "", err ? err : "");
        }
        if (s) {
            if (a == FOLDER_REBIND_FAILED) s->failures++;
            s->last = a;
        }
    }
    closedir(d);
    if (first || bound || failed) {
        start_tracef("FOLDER_REBIND_PASS titles=%d bound=%d failed=%d folder_missing=%d mounter=%d%s%s", ours,
                     bound, failed, waiting, mounter, mounter ? " by=" : "", who);
    }
    return 1;
}

static void *rebind_thread(void *arg) {
    (void)arg;
    proc_name_set_self("ps5upload-rebind");
    int first = 1, waited = 0;
    for (;;) {
        /* Not while the console goes to rest or settles after a wake (power_phase.h). */
        if (!power_phase_quiet()) {
            if (rebind_pass(first, !waited)) first = 0;
            else waited = 1;
        }
        sleep(REBIND_POLL_S);
    }
    return NULL;
}

void folder_rebind_start(void) {
    pthread_t t;
    pthread_attr_t a;
    if (pthread_attr_init(&a) != 0) return;
    (void)pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
    (void)pthread_attr_setstacksize(&a, 256u * 1024u);
    if (pthread_create(&t, &a, rebind_thread, NULL) != 0)
        fprintf(stderr, "[rebind] could not start: registered folder games are not bound again\n");
    pthread_attr_destroy(&a);
}
