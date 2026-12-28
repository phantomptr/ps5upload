/* GPU-assisted decryption for app dumps on firmware 14.xx (see gpudec.h).
 *
 * The companion ELF is carried by the helper and started through the console's ELF loader on
 * loopback port 9021. It needs the running title's mounted files, then asks for the title to be
 * closed before copying the loaded pages through the GPU. Only the console build has a backend;
 * the host build reports it as unavailable. */
#ifndef PS5UPLOAD_APP_DUMP_GPU_H
#define PS5UPLOAD_APP_DUMP_GPU_H

#include <stddef.h>

#include "app_dump.h"
#include "gpudec.h"

extern unsigned char gpudec_elf[];
extern unsigned int gpudec_elf_len;

/* 1 on a firmware this helper's GPU companion supports. */
int gpudec_available(void);

/* 1 when the previous GPU run did not end cleanly on this boot; it must not be tried again until
 * the PS5 restarts. */
int gpudec_used(void);

/* Decrypt the running title's executables into `dump` (and, for a PS4 update, `patch_dump`) after
 * they were copied. `app_dir` and `patch_dir` are basenames below /mnt/sandbox/pfsmnt. Both dump
 * paths may be the same folder (merged PS4 dump).
 *
 * Returns 0 when the companion finished, -1 with `err`, or -2 when the dump was cancelled while
 * the companion ran. `res` receives counts either way. */
int gpudec_run(const app_dump_hooks_t *h, const char *app_dir, const char *dump,
               const char *patch_dir, const char *patch_dump, int fself,
               gpudec_result_t *res, char *err, size_t err_size);

#ifndef __PROSPERO__
/* The self-test's companion; without one (NULL) the host build has none. */
extern int (*gpudec_host_run)(const app_dump_hooks_t *h, const char *app_dir, const char *dump,
                              const char *patch_dir, gpudec_result_t *res);
#endif

#endif /* PS5UPLOAD_APP_DUMP_GPU_H */
