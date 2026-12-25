/* When a file last changed here, for "is this an old leftover?". A copied or uploaded file keeps the
 * date of the file it was made from (st_mtime), often years back; st_ctime is when this drive last had
 * it written, renamed or dated. The later of the two: a package staged a minute ago is a minute old. */
#ifndef LAST_CHANGE_H
#define LAST_CHANGE_H

#include <sys/stat.h>
#include <time.h>

static inline time_t last_change(const struct stat *st) {
    return st->st_mtime > st->st_ctime ? st->st_mtime : st->st_ctime;
}

#endif
