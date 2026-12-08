#ifndef PS5UPLOAD_LIFE_PORT_H
#define PS5UPLOAD_LIFE_PORT_H

/* The "still running" port (#903). Open from start-up until the process is gone: nothing closes
 * it, the kernel does when the process ends. The app waits for it to close before it sends a new
 * helper, because the helper's own port (9120) closes when its stop begins, seconds before the
 * process is really gone. */
#define LIFE_PORT 9121

/* Binds and serves the port on a thread of its own. A predecessor still holding it (a helper that
 * is still exiting) is waited for in the background; nothing else waits on this. */
void life_port_start(void);

#endif
