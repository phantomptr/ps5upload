/* Startup-only FW 4.03 Remote Play connection-indicator prevention.
 * Opt-in through webui_settings_t; no live dismissal or automatic restoration.
 * An applied change remains until ShellUI/console restart, including after helper exit.
 */
#ifndef RP_BANNER_H
#define RP_BANNER_H

enum {
    RP_BANNER_READY = 0,
    RP_BANNER_APPLIED = 1,
    RP_BANNER_ALREADY = 2,
    RP_BANNER_TRANSPORT = -1,
    RP_BANNER_FIRMWARE = -2,
    RP_BANNER_TARGET = -3,
    RP_BANNER_CHANGED = -4,
    RP_BANNER_WRITE_UNCERTAIN = -5,
    RP_BANNER_VERIFY_FAILED = -6
};

/* One fixed operation, one attempt. SDK failures are not retried or rolled back.
 * Native calls have no verified timeout. No caller-provided process, address or bytes.
 */
int rp_banner_apply(void);
const char *rp_banner_result(int result);

#endif
