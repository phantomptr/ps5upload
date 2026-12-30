#include "log_rotate.h"

#include <stdio.h>
#include <sys/stat.h>

int inst_log_rotate(const char *path, long long max) {
    char old[256];
    struct stat st;
    int n;
    if (!path || stat(path, &st) != 0 || (long long)st.st_size <= max) return 0;
    n = snprintf(old, sizeof old, "%s.old", path);
    if (n <= 0 || (size_t)n >= sizeof old) return -1;
    return rename(path, old) == 0 ? 1 : -1;
}

int inst_not_object_say(unsigned nth) {
    if (nth == 0 || nth > INST_NOT_OBJECT_LINES) return 0;
    return nth == INST_NOT_OBJECT_LINES ? 2 : 1;
}
