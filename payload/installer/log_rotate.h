#ifndef PS5UPLOAD_INSTALLER_LOG_ROTATE_H
#define PS5UPLOAD_INSTALLER_LOG_ROTATE_H

/* The daemon's log (installer.log) is appended to for as long as the console's storage lives. At
 * the daemon's start one that has grown past INST_LOG_MAX is moved to "<name>.old": one older
 * generation beside it, the one before that replaced. As the share daemon keeps smbd.log, and with
 * the same size.
 *
 * The move is a rename between two names in one folder (the second is made from the first), so no
 * other drive can be involved: a rename across drives takes this console down (cross_device.h,
 * whose table lists this one). */

#define INST_LOG_PATH "/data/ps5upload/installer.log"
#define INST_LOG_MAX (256 * 1024)

/* 1: `path` was larger than `max` bytes and is now "<path>.old". 0: not that large, or not there.
 * -1: it could not be moved (it stays, and goes on being appended to), or its name is too long. */
int inst_log_rotate(const char *path, long long max);

/* The refused lines that are no JSON object: how many of them the log is told about in one run of
 * the daemon. The port answers the whole network and has no key, so a line for each, without an
 * end, would let anyone on that network grow the log. What to write for the `nth` of a run
 * (1-based): 1 = the line; 2 = the line, and that later ones are not logged; 0 = nothing. */
#define INST_NOT_OBJECT_LINES 32u
int inst_not_object_say(unsigned nth);

#endif
