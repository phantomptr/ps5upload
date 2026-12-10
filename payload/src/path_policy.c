#include "path_policy.h"

#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>

#ifndef PATH_MAX
#define PATH_MAX 1024
#endif

#define PROTECTED_DEFAULT "/data/ps5upload/ava"
static char g_protected[PATH_MAX] = PROTECTED_DEFAULT;
/* The saved network shares' secrets (smb_shares.h: shares.jsonl and shares.key, the daemon's key
 * and log). Through fs.read or a download, anyone holding the page token could take the key and
 * the file and decrypt every saved share password offline, so the directory is denied like the
 * trust store. The helper and the daemon reach it with plain open(2), never through a policy. The
 * test hook (path_policy_set_protected) moves only the trust store; this one is fixed. */
#define PROTECTED_SMB "/data/ps5upload/smb"
/* More of the helper's own secrets, reached only with plain open(2) by the modules that own them and
 * by the apps through those modules' own calls (mesh.doc.*, the tailnet and profile calls):
 *   tailnet    this console's Tailscale node keys (tailnet_node.h)
 *   mesh       the shared documents (mesh.h); some hold Remote Play and wake keys
 *   np-backup  copies of each user's PSN sign-in files (profile.h) */
#define PROTECTED_TAILNET "/data/ps5upload/tailnet"
#define PROTECTED_MESH "/data/ps5upload/mesh"
#define PROTECTED_NP_BACKUP "/data/ps5upload/np-backup"

/* The i-th protected directory, NULL past the last (PATH_PROTECTED_DIRS of them). */
static const char *protected_dir(int i) {
    static const char *const fixed[PATH_PROTECTED_DIRS - 1] = {
        PROTECTED_SMB, PROTECTED_TAILNET, PROTECTED_MESH, PROTECTED_NP_BACKUP,
    };
    if (i == 0) return g_protected;
    return i > 0 && i < PATH_PROTECTED_DIRS ? fixed[i - 1] : NULL;
}

void path_policy_set_protected(const char *dir) {
    snprintf(g_protected, sizeof g_protected, "%s", dir && dir[0] ? dir : PROTECTED_DEFAULT);
}

/* `//`, `.` and `..` collapsed; always absolute; no trailing slash (except the root). */
static void lex_normalize(const char *src, char *out, size_t cap) {
    size_t o = 0;
    const char *p = src;
    if (cap < 2) return;
    out[0] = '\0';
    while (*p) {
        const char *start;
        size_t len;
        while (*p == '/') p++;
        if (!*p) break;
        start = p;
        while (*p && *p != '/') p++;
        len = (size_t)(p - start);
        if (len == 1 && start[0] == '.') continue;
        if (len == 2 && start[0] == '.' && start[1] == '.') {
            while (o > 0 && out[o - 1] != '/') o--;
            if (o > 0) o--;
            out[o] = '\0';
            continue;
        }
        if (o + 1 + len + 1 > cap) {
            /* Too long to judge: the result is "/", which path_in_protected does NOT flag. That
             * is safe because every caller fails closed on such a path anyway:
             * path_resolve_allowed refuses it (its `len >= sizeof tmp` check) and
             * path_contains_protected flags it (the protected dir is "inside" "/"). Do not
             * "fix" this by returning the truncated prefix: that would judge a different path. */
            snprintf(out, cap, "%s", "/");
            return;
        }
        out[o++] = '/';
        memcpy(out + o, start, len);
        o += len;
        out[o] = '\0';
    }
    if (o == 0) snprintf(out, cap, "/");
}

/* The canonical form: realpath, else the canonical deepest existing ancestor joined with the rest. */
static void canonical_of(const char *p, char *out, size_t cap) {
    char norm[PATH_MAX], tmp[PATH_MAX], res[PATH_MAX];
    lex_normalize(p, norm, sizeof norm);
    if (realpath(norm, out) != NULL) return;
    snprintf(tmp, sizeof tmp, "%s", norm);
    for (;;) {
        char *slash = strrchr(tmp, '/');
        if (!slash || slash == tmp) {
            snprintf(out, cap, "%s", norm);
            return;
        }
        *slash = '\0';
        if (realpath(tmp, res) != NULL) break;
    }
    if (strcmp(res, "/") == 0) snprintf(out, cap, "%s", norm + strlen(tmp));
    else snprintf(out, cap, "%s%s", res, norm + strlen(tmp));
}

/* p equals dir, or is below it (case-insensitive). */
static int under(const char *p, const char *dir) {
    size_t n = strlen(dir);
    while (n > 1 && dir[n - 1] == '/') n--;
    if (n == 1) return p[0] == '/'; /* "/" contains every absolute path */
    return strncasecmp(p, dir, n) == 0 && (p[n] == '\0' || p[n] == '/');
}

/* A `..` component cannot be judged: collapsing it lexically BEFORE resolving symlinks gives a different
 * answer than the kernel (`link/../x`). Every allowed path is `..`-free already (the lexical rule and
 * is_safe_unsafe_read_path reject it), so such a path is treated as protected: fail closed. */
static int has_dotdot(const char *p) {
    const char *seg = p;
    while (*seg) {
        const char *end;
        while (*seg == '/') seg++;
        if (!*seg) break;
        end = seg;
        while (*end && *end != '/') end++;
        if (end - seg == 2 && seg[0] == '.' && seg[1] == '.') return 1;
        seg = end;
    }
    return 0;
}

/* /data is a nullfs mount of /user/data (the mount table says so, see volumes.rs), some consoles list
 * /user again as /original_user, and realpath does not see through a mount: /user/data/ps5upload/ava
 * is the store under a name the forms above do not match. Every other name of `dir`, for a dir
 * under /data: the i-th in `out`, returning 1; 0 past the last. */
static int data_alias(const char *dir, int i, char *out, size_t cap) {
    static const char *const roots[] = { "/user", "/original_user" };
    if (strncasecmp(dir, "/data/", 6) != 0 || i >= (int)(sizeof roots / sizeof roots[0])) return 0;
    return snprintf(out, cap, "%s%s", roots[i], dir) < (int)cap;
}

/* `norm`/`canon` (the path's two forms) against one protected directory: in_dir = the path is the
 * directory or below it; contains_dir = the directory is the path or below it. */
static int in_dir(const char *norm, const char *canon, const char *dir) {
    char pnorm[PATH_MAX], pcanon[PATH_MAX], alias[PATH_MAX];
    int i;
    lex_normalize(dir, pnorm, sizeof pnorm);
    canonical_of(dir, pcanon, sizeof pcanon);
    for (i = 0; data_alias(pnorm, i, alias, sizeof alias); i++)
        if (under(norm, alias) || under(canon, alias)) return 1;
    return under(norm, pnorm) || under(canon, pnorm) || under(norm, pcanon) || under(canon, pcanon);
}

static int contains_dir(const char *norm, const char *canon, const char *dir) {
    char pnorm[PATH_MAX], pcanon[PATH_MAX], alias[PATH_MAX];
    int i;
    lex_normalize(dir, pnorm, sizeof pnorm);
    canonical_of(dir, pcanon, sizeof pcanon);
    for (i = 0; data_alias(pnorm, i, alias, sizeof alias); i++)
        if (under(alias, norm) || under(alias, canon)) return 1;
    return under(pnorm, norm) || under(pcanon, canon) || under(pnorm, canon) || under(pcanon, norm);
}

int path_in_protected(const char *p) {
    char norm[PATH_MAX], canon[PATH_MAX];
    if (!p || !p[0]) return 0;
    if (has_dotdot(p)) return 1;
    lex_normalize(p, norm, sizeof norm);
    canonical_of(p, canon, sizeof canon);
    for (int i = 0; i < PATH_PROTECTED_DIRS; i++)
        if (in_dir(norm, canon, protected_dir(i))) return 1;
    return 0;
}

int path_read_allowed(const char *p, int unsafe_read, int (*others)(const char *, int)) {
    return !path_in_protected(p) && others && others(p, unsafe_read);
}

int path_contains_protected(const char *p) {
    char norm[PATH_MAX], canon[PATH_MAX];
    if (!p || !p[0]) return 0;
    if (has_dotdot(p)) return 1;
    lex_normalize(p, norm, sizeof norm);
    canonical_of(p, canon, sizeof canon);
    for (int i = 0; i < PATH_PROTECTED_DIRS; i++)
        if (contains_dir(norm, canon, protected_dir(i))) return 1;
    return 0;
}

int path_resolve_allowed(const char *p, int (*lexical_ok)(const char *)) {
    char resolved[PATH_MAX], tmp[PATH_MAX], joined[PATH_MAX];
    struct stat st;
    size_t len;
    if (!lexical_ok || !lexical_ok(p)) return 0;
    if (path_in_protected(p)) return 0; /* the trust store: no peer may touch it */
    if (realpath(p, resolved) != NULL) return lexical_ok(resolved);
    /* realpath failed: either something does not exist, or the final component is a dangling link. */
    if (lstat(p, &st) == 0 && S_ISLNK(st.st_mode)) return 0;
    len = strlen(p);
    if (len >= sizeof tmp) return 0;
    memcpy(tmp, p, len + 1);
    for (;;) {
        char *slash = strrchr(tmp, '/');
        if (!slash || slash == tmp) {
            /* Only the root is left: nothing below it exists, and the lexical rule already passed. */
            return 1;
        }
        *slash = '\0';
        if (realpath(tmp, resolved) != NULL) break;
    }
    /* resolved = the canonical deepest existing ancestor; p + strlen(tmp) = the missing rest ("/a/b"). */
    {
        int n;
        if (strcmp(resolved, "/") == 0) n = snprintf(joined, sizeof joined, "%s", p + strlen(tmp));
        else n = snprintf(joined, sizeof joined, "%s%s", resolved, p + strlen(tmp));
        if (n < 0 || (size_t)n >= sizeof joined) return 0; /* too long to judge: refuse */
    }
    return lexical_ok(joined);
}

int path_tree_op_refused(const char *p) { return path_in_protected(p) || path_contains_protected(p); }

/* The helper's own folder, and the one part of it library care may clear: the install staging area
 * (a package copied in from USB or a share, the queue's "queue-" copies), where a failed or cancelled
 * install can leave a large copy behind. Fixed, like PROTECTED_SMB. */
#define HELPER_DIR "/data/ps5upload"
#define HELPER_STAGE_DIR "/data/ps5upload/pkg_temp"

int path_care_ok(const char *p) {
    char norm[PATH_MAX], canon[PATH_MAX], stage[PATH_MAX], alias[PATH_MAX];
    int i;
    if (!p || p[0] != '/' || path_tree_op_refused(p)) return 0;
    lex_normalize(p, norm, sizeof norm);
    canonical_of(p, canon, sizeof canon);
    if (!in_dir(norm, canon, HELPER_DIR)) return 1;
    /* inside the helper's folder: only an entry BELOW the staging folder (not the folder itself),
     * by both forms of the path, so a link in it cannot lead elsewhere in the helper's folder */
    if (!in_dir(norm, norm, HELPER_STAGE_DIR) || !in_dir(canon, canon, HELPER_STAGE_DIR)) return 0;
    lex_normalize(HELPER_STAGE_DIR, stage, sizeof stage);
    if (!strcasecmp(norm, stage) || !strcasecmp(canon, stage)) return 0;
    for (i = 0; data_alias(stage, i, alias, sizeof alias); i++)
        if (!strcasecmp(norm, alias) || !strcasecmp(canon, alias)) return 0;
    return 1;
}

void path_protected_forms(char *lex, char *canon) {
    lex_normalize(g_protected, lex, PATH_MAX);
    canonical_of(g_protected, canon, PATH_MAX);
}

int path_under_forms(const char *p, const char *lex, const char *canon) {
    if (!p || !p[0]) return 0;
    return under(p, lex) || under(p, canon);
}

int path_protected_all_forms(char *forms) {
    int n = 0;
    for (int d = 0; d < PATH_PROTECTED_DIRS; d++) {
        char *lex = forms + (size_t)n * PATH_MAX;
        lex_normalize(protected_dir(d), lex, PATH_MAX);
        n++;
        canonical_of(protected_dir(d), forms + (size_t)n * PATH_MAX, PATH_MAX);
        n++;
        for (int i = 0; n < PATH_PROTECTED_FORMS && data_alias(lex, i, forms + (size_t)n * PATH_MAX, PATH_MAX); i++)
            n++;
    }
    return n;
}

int path_under_any_form(const char *p, const char *forms, int n) {
    if (!p || !p[0]) return 0;
    for (int i = 0; i < n; i++)
        if (under(p, forms + (size_t)i * PATH_MAX)) return 1;
    return 0;
}
