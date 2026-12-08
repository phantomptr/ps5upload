/* The "still running" port (#903): see life_port.h. */
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#include "life_port.h"

/* How long a start-up keeps trying to take the port from a helper that is still exiting. Its exit
 * is bounded by its watchdog (8 s, 60 s while a Sony call runs). */
#define LIFE_PORT_TRY_MS 90000
#define LIFE_PORT_STEP_MS 500

static int life_port_bind(void) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    (void)fcntl(fd, F_SETFD, FD_CLOEXEC);
    int one = 1;
    /* Never SO_REUSEPORT: two helpers must not hold it at once, that is the point. */
    (void)setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    struct sockaddr_in a;
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_port = htons(LIFE_PORT);
    a.sin_addr.s_addr = htonl(INADDR_ANY);
    if (bind(fd, (struct sockaddr *)&a, sizeof a) != 0 || listen(fd, 16) != 0) {
        int e = errno;
        close(fd);
        errno = e;
        return -1;
    }
    return fd;
}

static void *life_port_main(void *arg) {
    (void)arg;
    int fd = -1;
    for (int waited = 0; waited <= LIFE_PORT_TRY_MS; waited += LIFE_PORT_STEP_MS) {
        fd = life_port_bind();
        if (fd >= 0) break;
        usleep(LIFE_PORT_STEP_MS * 1000);
    }
    if (fd < 0) {
        fprintf(stderr, "life port: could not take :%d (%s); the app waits a fixed time instead\n",
                LIFE_PORT, strerror(errno));
        return NULL;
    }
    fprintf(stderr, "life port: :%d open until this helper is gone\n", LIFE_PORT);
    /* Accept and drop at once, so a full queue never looks like a closed port. The fd is never
     * closed here: the process's end closes it. */
    for (;;) {
        int c = accept(fd, NULL, NULL);
        if (c >= 0) {
            close(c);
        } else if (errno != EINTR && errno != ECONNABORTED) {
            usleep(100 * 1000);
        }
    }
    return NULL;
}

void life_port_start(void) {
    pthread_t t;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    if (pthread_create(&t, &attr, life_port_main, NULL) != 0)
        fprintf(stderr, "life port: no thread; the app waits a fixed time instead\n");
    pthread_attr_destroy(&attr);
}
