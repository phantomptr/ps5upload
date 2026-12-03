/* See ftp_parse.h. */
#include "ftp_parse.h"

#include <stdio.h>
#include <string.h>

static int is_digit(int c) { return c >= '0' && c <= '9'; }
static int is_space(int c) { return c == ' ' || c == '\t'; }
static int lower(int c) { return c >= 'A' && c <= 'Z' ? c - 'A' + 'a' : c; }

static int eq_ci(const char *a, size_t an, const char *b) {
    size_t i;
    if (an != strlen(b)) return 0;
    for (i = 0; i < an; i++)
        if (lower((unsigned char)a[i]) != lower((unsigned char)b[i])) return 0;
    return 1;
}

static int starts_ci(const char *a, size_t an, const char *b) {
    size_t i, bn = strlen(b);
    if (an < bn) return 0;
    for (i = 0; i < bn; i++)
        if (lower((unsigned char)a[i]) != lower((unsigned char)b[i])) return 0;
    return 1;
}

int ftp_reply_line(const char *line, int *code, int *last) {
    if (!is_digit((unsigned char)line[0]) || !is_digit((unsigned char)line[1]) || !is_digit((unsigned char)line[2]))
        return 0;
    if (line[3] != ' ' && line[3] != '-' && line[3] != '\0') return 0;
    if (line[0] < '1' || line[0] > '6') return 0;
    *code = (line[0] - '0') * 100 + (line[1] - '0') * 10 + (line[2] - '0');
    *last = line[3] != '-';
    return 1;
}

/* A decimal number of at most `maxd` digits at s; its value (or -1) and where it ends. */
static long num_at(const char *s, const char **end, int maxd) {
    long v = 0;
    int d = 0;
    while (is_digit((unsigned char)*s)) {
        if (++d > maxd) return -1;
        v = v * 10 + (*s - '0');
        s++;
    }
    *end = s;
    return d ? v : -1;
}

int ftp_parse_pasv(const char *text, char *host, size_t cap, uint16_t *port) {
    const char *p = text;
    long v[6];
    int i;
    if (strlen(text) < 4) return -1;
    p = text + 4; /* past "227 " */
    for (; *p; p++) {
        const char *q = p, *e;
        if (!is_digit((unsigned char)*p)) continue;
        for (i = 0; i < 6; i++) {
            v[i] = num_at(q, &e, 3);
            if (v[i] < 0 || v[i] > 255) break;
            q = e;
            if (i < 5) {
                if (*q != ',') break;
                q++;
            }
        }
        if (i == 6) {
            int k = snprintf(host, cap, "%ld.%ld.%ld.%ld", v[0], v[1], v[2], v[3]);
            if (k < 0 || (size_t)k >= cap) return -1;
            *port = (uint16_t)(v[4] * 256 + v[5]);
            return *port ? 0 : -1;
        }
        /* skip this run of digits */
        while (is_digit((unsigned char)p[1])) p++;
    }
    return -1;
}

int ftp_parse_epsv(const char *text, uint16_t *port) {
    const char *p = strchr(text, '(');
    char d;
    long v;
    const char *e;
    if (!p) return -1;
    d = p[1];
    if (!d || d < 33 || d > 126 || is_digit((unsigned char)d)) return -1;
    if (p[2] != d || p[3] != d) return -1;
    v = num_at(p + 4, &e, 5);
    if (v <= 0 || v > 65535 || *e != d || e[1] != ')') return -1;
    *port = (uint16_t)v;
    return 0;
}

int ftp_parse_pwd(const char *text, char *out, size_t cap) {
    const char *p = strchr(text, '"');
    size_t o = 0;
    if (!p || !cap) return -1;
    p++;
    for (;;) {
        if (!*p) return -1;
        if (*p == '"') {
            if (p[1] != '"') break;
            p++;
        }
        if (o + 1 >= cap) return -1;
        out[o++] = *p++;
    }
    out[o] = '\0';
    return o ? 0 : -1;
}

unsigned ftp_feat_line(const char *line) {
    const char *p = line;
    size_t n;
    while (is_space((unsigned char)*p)) p++;
    n = strcspn(p, " \t\r\n");
    if (eq_ci(p, n, "MLST")) return FTP_FEAT_MLST;
    if (eq_ci(p, n, "UTF8")) return FTP_FEAT_UTF8;
    if (eq_ci(p, n, "EPSV")) return FTP_FEAT_EPSV;
    if (eq_ci(p, n, "SIZE")) return FTP_FEAT_SIZE;
    if (eq_ci(p, n, "MDTM")) return FTP_FEAT_MDTM;
    if (eq_ci(p, n, "REST")) {
        const char *q = p + n;
        while (is_space((unsigned char)*q)) q++;
        return starts_ci(q, strlen(q), "STREAM") ? FTP_FEAT_REST : 0;
    }
    return 0;
}

static int64_t days_from_civil(int64_t y, unsigned m, unsigned d) {
    int64_t era;
    unsigned yoe, doy, doe;
    y -= m <= 2;
    era = (y >= 0 ? y : y - 399) / 400;
    yoe = (unsigned)(y - era * 400);
    doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
    doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    return era * 146097 + (int64_t)doe - 719468;
}

static int ndig(const char *s, size_t n, int *out) {
    size_t i;
    int v = 0;
    for (i = 0; i < n; i++) {
        if (!is_digit((unsigned char)s[i])) return -1;
        v = v * 10 + (s[i] - '0');
    }
    *out = v;
    return 0;
}

static int civil_ok(int y, int mo, int d, int h, int mi, int s) {
    static const int mdays[12] = {31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
    return y >= 1970 && y <= 9999 && mo >= 1 && mo <= 12 && d >= 1 && d <= mdays[mo - 1] && h >= 0 && h <= 23 &&
           mi >= 0 && mi <= 59 && s >= 0 && s <= 60;
}

int ftp_parse_time14(const char *s, size_t n, int64_t *out) {
    int y, mo, d, h, mi, sec;
    if (n < 14) return -1;
    if (ndig(s, 4, &y) || ndig(s + 4, 2, &mo) || ndig(s + 6, 2, &d) || ndig(s + 8, 2, &h) || ndig(s + 10, 2, &mi) ||
        ndig(s + 12, 2, &sec))
        return -1;
    if (n > 14 && s[14] != '.') return -1;
    if (!civil_ok(y, mo, d, h, mi, sec)) return -1;
    *out = days_from_civil(y, (unsigned)mo, (unsigned)d) * 86400 + h * 3600 + mi * 60 + sec;
    return 0;
}

/* ---- listings ---- */

typedef struct {
    const char *p;
    size_t n;
} tok_t;

/* The next whitespace-delimited token of [*at, end). 0 or -1 (none, or it runs to the end when
 * `need_after` asks for something after it). */
static int next_tok(const char **at, const char *end, tok_t *t, int need_after) {
    const char *p = *at, *q;
    while (p < end && is_space((unsigned char)*p)) p++;
    if (p >= end) return -1;
    q = p;
    while (q < end && !is_space((unsigned char)*q)) q++;
    if (need_after && q >= end) return -1;
    t->p = p;
    t->n = (size_t)(q - p);
    *at = q;
    return 0;
}

static int all_digits(const char *p, size_t n) {
    size_t i;
    if (!n) return 0;
    for (i = 0; i < n; i++)
        if (!is_digit((unsigned char)p[i])) return 0;
    return 1;
}

static int parse_u64(const char *p, size_t n, uint64_t *out) {
    uint64_t v = 0;
    size_t i;
    if (!n || n > 20) return -1;
    for (i = 0; i < n; i++) {
        unsigned d;
        if (!is_digit((unsigned char)p[i])) return -1;
        d = (unsigned)(p[i] - '0');
        if (v > (UINT64_MAX - d) / 10) return -1;
        v = v * 10 + d;
    }
    *out = v;
    return 0;
}

static int month_of(const char *p, size_t n) {
    static const char *m[12] = {"jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"};
    int i;
    if (n != 3) return 0;
    for (i = 0; i < 12; i++)
        if (eq_ci(p, 3, m[i])) return i + 1;
    return 0;
}

/* "Nov" "6" ("12:00" | "2024") read against now: a date without a year is in the last year. */
static int64_t ls_date(tok_t mon, tok_t day, tok_t ty, int64_t now) {
    int mo = month_of(mon.p, mon.n), d, y, h = 0, mi = 0;
    if (!mo || day.n > 2 || ndig(day.p, day.n, &d)) return 0;
    if (ty.n == 4 && all_digits(ty.p, 4)) {
        (void)ndig(ty.p, 4, &y);
    } else if (ty.n == 5 && ty.p[2] == ':' && !ndig(ty.p, 2, &h) && !ndig(ty.p + 3, 2, &mi)) {
        int64_t days = now / 86400;
        /* the year of `now` (civil from days, Howard Hinnant) */
        int64_t z = days + 719468, era = (z >= 0 ? z : z - 146096) / 146097;
        unsigned doe = (unsigned)(z - era * 146097), yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
        unsigned doy = doe - (365 * yoe + yoe / 4 - yoe / 100), mp = (5 * doy + 2) / 153;
        unsigned cm = mp + (mp < 10 ? 3 : -9);
        y = (int)(yoe + era * 400 + (cm <= 2));
        if (!civil_ok(y, mo, d, h, mi, 0)) return 0;
        if (days_from_civil(y, (unsigned)mo, (unsigned)d) * 86400 > now + 86400 * 2) y--; /* a date ahead: last year's */
    } else {
        return 0;
    }
    if (!civil_ok(y, mo, d, h, mi, 0)) return 0;
    return days_from_civil(y, (unsigned)mo, (unsigned)d) * 86400 + h * 3600 + mi * 60;
}

static int mlsd_line(const char *line, size_t len, ftp_entry_t *e) {
    const char *sp = memchr(line, ' ', len), *f, *end;
    int have_type = 0;
    if (!sp) return 0;
    e->name = sp + 1;
    e->name_len = len - (size_t)(sp + 1 - line);
    if (!e->name_len) return 0;
    for (f = line; f < sp; f = end + 1) {
        const char *eq;
        size_t kn, vn;
        end = memchr(f, ';', (size_t)(sp - f));
        if (!end) end = sp;
        eq = memchr(f, '=', (size_t)(end - f));
        if (eq) {
            kn = (size_t)(eq - f);
            vn = (size_t)(end - eq - 1);
            if (eq_ci(f, kn, "type")) {
                const char *v = eq + 1;
                have_type = 1;
                if (eq_ci(v, vn, "cdir") || eq_ci(v, vn, "pdir")) return 0;
                if (eq_ci(v, vn, "dir")) e->kind = FTP_E_DIR;
                else if (eq_ci(v, vn, "file")) e->kind = FTP_E_FILE;
                else if (starts_ci(v, vn, "os.unix=symlink") || starts_ci(v, vn, "os.unix=slink")) e->kind = FTP_E_LINK;
                else e->kind = FTP_E_FILE; /* an unknown type is listed as a file, as the app does */
            } else if (eq_ci(f, kn, "size")) {
                uint64_t v;
                if (parse_u64(eq + 1, vn, &v) == 0) e->size = v;
            } else if (eq_ci(f, kn, "modify")) {
                int64_t t;
                if (ftp_parse_time14(eq + 1, vn, &t) == 0 && t > 0) e->mtime = t;
            }
        }
        if (end >= sp) break;
    }
    if (!have_type) return 0;
    if (e->kind == FTP_E_DIR) e->size = 0;
    return 1;
}

/* A Windows (IIS) DIR line: date, time, an optional AM/PM, then <DIR> or the size (commas or dots
 * allowed), then the name, spaces and all. */
static int dos_line(const char *line, size_t len, ftp_entry_t *e) {
    const char *at = line, *end = line + len, *p;
    tok_t date, tm, t3;
    size_t i, parts = 0, plen = 0;
    char digits[32];
    size_t nd = 0;
    if (next_tok(&at, end, &date, 1) != 0) return 0;
    /* three runs of 1-4 digits split by - / . */
    for (i = 0; i <= date.n; i++) {
        if (i == date.n || date.p[i] == '-' || date.p[i] == '/' || date.p[i] == '.') {
            if (plen == 0 || plen > 4) return 0;
            parts++;
            plen = 0;
        } else if (is_digit((unsigned char)date.p[i])) {
            plen++;
        } else {
            return 0;
        }
    }
    if (parts != 3) return 0;
    if (next_tok(&at, end, &tm, 1) != 0) return 0;
    {
        size_t k = tm.n, c;
        while (k && ((tm.p[k - 1] >= 'a' && tm.p[k - 1] <= 'z') || (tm.p[k - 1] >= 'A' && tm.p[k - 1] <= 'Z'))) k--;
        p = memchr(tm.p, ':', k);
        if (!p) return 0;
        c = (size_t)(p - tm.p);
        if (!all_digits(tm.p, c) || !all_digits(p + 1, k - c - 1)) return 0;
    }
    if (next_tok(&at, end, &t3, 1) != 0) return 0;
    if (eq_ci(t3.p, t3.n, "AM") || eq_ci(t3.p, t3.n, "PM")) {
        if (next_tok(&at, end, &t3, 1) != 0) return 0;
    }
    while (at < end && is_space((unsigned char)*at)) at++;
    if (at >= end) return 0;
    e->name = at;
    e->name_len = (size_t)(end - at);
    if (eq_ci(t3.p, t3.n, "<DIR>")) {
        e->kind = FTP_E_DIR;
        e->size = 0;
        return 1;
    }
    for (i = 0; i < t3.n; i++) {
        if (t3.p[i] == ',' || t3.p[i] == '.') continue;
        if (!is_digit((unsigned char)t3.p[i]) || nd + 1 >= sizeof digits) return 0;
        digits[nd++] = t3.p[i];
    }
    if (!nd || parse_u64(digits, nd, &e->size) != 0) return 0;
    e->kind = FTP_E_FILE;
    return 1;
}

/* `ls -l`: mode, links, owner, [group], size, three parts of a date, then the name (any spaces). */
static int unix_line(const char *line, size_t len, int64_t now, ftp_entry_t *e) {
    const char *at = line, *end = line + len, *name;
    tok_t f[7], size, mon, day, ty;
    int i, kind;
    for (i = 0; i < 7; i++)
        if (next_tok(&at, end, &f[i], 1) != 0) {
            /* seven fields with a name with no space and no group: the 7th ends the line */
            if (i == 6 && next_tok(&at, end, &f[i], 0) == 0) break;
            return 0;
        }
    if (f[0].n < 10) return 0;
    kind = f[0].p[0] == 'd' ? FTP_E_DIR : f[0].p[0] == '-' ? FTP_E_FILE : f[0].p[0] == 'l' ? FTP_E_LINK : 0;
    if (!kind) return 0;
    if (all_digits(f[4].p, f[4].n) && f[6].p + f[6].n < end) {
        tok_t t;
        size = f[4];
        mon = f[5];
        day = f[6];
        if (next_tok(&at, end, &t, 1) != 0) return 0;
        ty = t;
        name = at;
    } else if (all_digits(f[3].p, f[3].n)) {
        /* no group column: the date ends a field sooner and the name follows it */
        size = f[3];
        mon = f[4];
        day = f[5];
        ty = f[6];
        name = f[6].p + f[6].n;
    } else {
        return 0;
    }
    while (name < end && is_space((unsigned char)*name)) name++;
    if (name >= end) return 0;
    e->name = name;
    e->name_len = (size_t)(end - name);
    if (kind == FTP_E_LINK) {
        /* "name -> target": the link's own name */
        size_t i2;
        for (i2 = 0; i2 + 4 <= e->name_len; i2++)
            if (memcmp(e->name + i2, " -> ", 4) == 0) {
                e->name_len = i2;
                break;
            }
    }
    while (e->name_len && is_space((unsigned char)e->name[e->name_len - 1])) e->name_len--;
    if (!e->name_len) return 0;
    e->kind = (ftp_ekind_t)kind;
    if (parse_u64(size.p, size.n, &e->size) != 0) e->size = 0;
    if (kind == FTP_E_DIR) e->size = 0;
    e->mtime = ls_date(mon, day, ty, now);
    return 1;
}

int ftp_list_line(const char *line, size_t len, int mlsd, int64_t now, ftp_entry_t *e) {
    int ok;
    memset(e, 0, sizeof *e);
    while (len && (line[len - 1] == '\r' || line[len - 1] == '\n')) len--;
    if (!len) return 0;
    if (mlsd) ok = mlsd_line(line, len, e);
    else ok = dos_line(line, len, e) || unix_line(line, len, now, e);
    if (!ok) {
        memset(e, 0, sizeof *e);
        return 0;
    }
    if ((e->name_len == 1 && e->name[0] == '.') || (e->name_len == 2 && e->name[0] == '.' && e->name[1] == '.')) {
        memset(e, 0, sizeof *e);
        return 0;
    }
    return 1;
}

int ftp_path_under(const char *home, const char *rel, char *out, size_t cap) {
    size_t hn = strlen(home);
    int k;
    while (hn && home[hn - 1] == '/') hn--;
    while (*rel == '/') rel++;
    if (!hn && !*rel) k = snprintf(out, cap, "/");
    else if (!*rel) k = snprintf(out, cap, "%.*s", (int)hn, home);
    else if (!hn) k = snprintf(out, cap, "/%s", rel);
    else k = snprintf(out, cap, "%.*s/%s", (int)hn, home, rel);
    if (k < 0 || (size_t)k >= cap) {
        if (cap) out[0] = '\0';
        return -1;
    }
    return 0;
}
