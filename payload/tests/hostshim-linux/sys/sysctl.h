/* sysctl for the self-tests that only have to compile it: Linux has none. It always fails, so what
 * asks it (a running game) finds nothing. The PS5 and macOS have their own. */
#ifndef PS5UPLOAD_HOSTSHIM_LINUX_SYSCTL_H
#define PS5UPLOAD_HOSTSHIM_LINUX_SYSCTL_H

#include <errno.h>
#include <stddef.h>

#define CTL_KERN 1
#define KERN_PROC 14

struct kinfo_proc {
    char bytes[1088];
};

static inline int sysctl(const int *name, unsigned int namelen, void *oldp, size_t *oldlenp, const void *newp,
                         size_t newlen) {
    (void)name, (void)namelen, (void)oldp, (void)oldlenp, (void)newp, (void)newlen;
    errno = ENOSYS;
    return -1;
}

#endif
