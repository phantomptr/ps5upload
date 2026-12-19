/* The TorBox "Download to PS5" request for the console web UI (Minion): the arguments of the
 * console download job (JOB_OP_CONSOLE_DOWNLOAD, console_download.c), built from a TorBox direct
 * link, a folder on the PS5 and a file name. Pure: no I/O, no allocation, host-tested by
 * payload/tests/torbox_download_selftest.c.
 *
 * The checks follow the desktop engine's (engine/.../console_download.rs `check`): the link is
 * http or https with no fragment, no user name and no IPv6 literal; the folder is absolute and
 * free of "..", and the file name is one plain name. The download job checks the link again
 * (http_dl_parse_url); this check gives the browser a clear refusal before a job is started.
 *
 * The link itself never leaves the helper: the args carry it to the job, and the caller wipes
 * its buffers after the job starts (the args hold a short-lived signed URL). */
#ifndef PS5UPLOAD_TORBOX_DOWNLOAD_H
#define PS5UPLOAD_TORBOX_DOWNLOAD_H

#include <stddef.h>

/* Builds {"url":..,"path":..,"overwrite":..,"insecure":false,"connections":N,"dns_fallback":true}
 * into out. `dir` is the folder the file goes in (absolute), `name` the file's name (no slash).
 * Returns the length, or -1 when the link, the folder or the name is refused, or it does not fit
 * (out is then ""). */
int torbox_download_args(char *out, size_t cap, const char *url, const char *dir, const char *name,
                         int overwrite);

/* Whether a link is one the console download job accepts. */
int torbox_link_ok(const char *url);

#endif
