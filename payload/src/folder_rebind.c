/* Folder games put back after a restart (#1084): see folder_rebind.h. */
#include <dirent.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "folder_rebind.h"
#include "power_phase.h"
#include "proc_identity.h"
#include "proc_list.h"
#include "register.h"
#include "start_trace.h"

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

static int mounter_running(void) {
    struct stat st;
    if (proc_find_pid_matching(folder_rebind_is_mounter_process) > 0) return 1;
    return stat(REBIND_HYPERHEN_READY, &st) == 0;
}

static void rebind_pass(int first) {
    int bound = 0, failed = 0, waiting = 0, ours = 0;
    int mounter = mounter_running();
    DIR *d = opendir(REBIND_APP_BASE);
    if (!d) return;
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        const char *id = de->d_name;
        if (strlen(id) != 9) continue; /* a title id; register_rebind_folder_title checks the rest */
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
        start_tracef("FOLDER_REBIND_PASS titles=%d bound=%d failed=%d folder_missing=%d mounter=%d", ours, bound,
                     failed, waiting, mounter);
    }
}

static void *rebind_thread(void *arg) {
    (void)arg;
    proc_name_set_self("ps5upload-rebind");
    int first = 1;
    for (;;) {
        /* Not while the console goes to rest or settles after a wake (power_phase.h). */
        if (!power_phase_quiet()) {
            rebind_pass(first);
            first = 0;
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
