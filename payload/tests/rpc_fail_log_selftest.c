/* Host self-test for which failed requests are logged (include/rpc_fail_log.h). */
#include "rpc_fail_log.h"

static int failures;
#define CHECK(c)                                                         \
    do {                                                                 \
        if (!(c)) {                                                      \
            fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #c); \
            failures++;                                                  \
        }                                                                \
    } while (0)

int main(void) {
    static rpc_fail_log_t l = RPC_FAIL_LOG_INIT;
    char longer[300];
    unsigned n = 9;
    /* a file that isn't there: never, and it doesn't touch the count of another failure */
    CHECK(!rpc_fail_wants_line(&l, 12, 5, "fs_read_stat_failed", 100, &n) && n == 0);
    CHECK(!rpc_fail_wants_line(&l, 12, 5, "fs_stat_errno_2", 100, &n));
    CHECK(!rpc_fail_wants_line(&l, 12, 5, "fs_list_dir_open_errno_20", 100, &n));
    CHECK(!rpc_fail_not_there("fs_stat_errno_28") && !rpc_fail_not_there("fs_stat_errno_13") && !rpc_fail_not_there("2"));
    /* the first is printed, its repeats are counted */
    CHECK(rpc_fail_wants_line(&l, 12, 5, "fs_read_open_failed", 100, &n) && n == 0);
    CHECK(!rpc_fail_wants_line(&l, 12, 5, "fs_read_open_failed", 101, &n));
    CHECK(!rpc_fail_wants_line(&l, 12, 5, "fs_read_stat_failed", 101, &n));
    CHECK(!rpc_fail_wants_line(&l, 12, 5, "fs_read_open_failed", 159, &n));
    CHECK(rpc_fail_wants_line(&l, 12, 5, "fs_read_open_failed", 160, &n) && n == 2);
    /* another method, status or cause is another failure: at once, with what was left out */
    CHECK(!rpc_fail_wants_line(&l, 12, 5, "fs_read_open_failed", 161, &n));
    CHECK(rpc_fail_wants_line(&l, 13, 5, "fs_read_open_failed", 161, &n) && n == 1);
    CHECK(rpc_fail_wants_line(&l, 13, 6, "fs_read_open_failed", 161, &n) && n == 0);
    CHECK(rpc_fail_wants_line(&l, 13, 6, "x", 161, &n) && n == 0);
    /* no cause, a long one, and a clock that went back */
    CHECK(rpc_fail_wants_line(&l, 13, 6, NULL, 161, &n));
    memset(longer, 'a', sizeof longer);
    longer[sizeof longer - 1] = 0;
    CHECK(rpc_fail_wants_line(&l, 13, 6, longer, 162, &n));
    CHECK(!rpc_fail_wants_line(&l, 13, 6, longer, 163, &n));
    CHECK(rpc_fail_wants_line(&l, 13, 6, longer, 5, &n) && n == 1);
    if (failures) return 1;
    puts("rpc fail log selftest ok");
    return 0;
}
