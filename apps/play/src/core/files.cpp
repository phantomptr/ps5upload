// PS5Upload Play - writing the app's small files (files.hpp).
// SPDX-License-Identifier: GPL-3.0-or-later
#include "files.hpp"

#include <atomic>
#include <cerrno>
#include <cstdio>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

namespace play::files
{
namespace
{
std::atomic<unsigned> serial{0};
}

bool write_atomic(const char *path, const void *data, std::size_t len, unsigned mode) noexcept
{
    char tmp[240];
    const int k = std::snprintf(tmp, sizeof tmp, "%s.%d.%u.new", path, static_cast<int>(getpid()), serial.fetch_add(1));
    if (k <= 0 || static_cast<std::size_t>(k) >= sizeof tmp)
        return false;
    // A new file of this call's own: something left under the name (a link, a file of another
    // user's) is removed, never written through.
    int fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, static_cast<mode_t>(mode));
    if (fd < 0 && errno == EEXIST)
    {
        unlink(tmp);
        fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, static_cast<mode_t>(mode));
    }
    if (fd < 0)
        return false;
    bool ok = true;
    const char *p = static_cast<const char *>(data);
    std::size_t done = 0;
    while (ok && done < len)
    {
        const long n = write(fd, p + done, len - done);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0)
            ok = false;
        else
            done += static_cast<std::size_t>(n);
    }
    fsync(fd);
    close(fd);
    if (ok && rename(tmp, path) == 0)
        return true;
    unlink(tmp);
    return false;
}

void set_mode(const char *path, unsigned mode) noexcept
{
    struct stat st;
    if (stat(path, &st) != 0 || !S_ISREG(st.st_mode))
        return;
    if ((st.st_mode & 07777) != static_cast<mode_t>(mode))
        chmod(path, static_cast<mode_t>(mode));
}
} // namespace play::files
