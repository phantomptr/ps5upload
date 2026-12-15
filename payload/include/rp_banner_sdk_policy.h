/* Private fixed-banner policy seam. No remote API or caller-selected address/payload. */
#ifndef RP_BANNER_SDK_POLICY_H
#define RP_BANNER_SDK_POLICY_H
#include <stdint.h>
#include "rp_banner.h"

#define RP_BANNER_SDK_OFFSET 0x68530u
#define RP_BANNER_SDK_BYTES 128u
typedef struct {
    int32_t pid;
    uint32_t handle;
    uint64_t base, mapped_size;
} rp_banner_sdk_target;
typedef struct {
    void *context;
    uint32_t (*firmware)(void *);
    int (*identify)(void *,rp_banner_sdk_target *);
    int (*read_callback)(void *,const rp_banner_sdk_target *,unsigned char[RP_BANNER_SDK_BYTES]);
    /* This operation is restricted by its adapter to the fixed three-byte banner change. */
    int (*write_false)(void *,const rp_banner_sdk_target *);
} rp_banner_sdk_ops;
int rp_banner_sdk_run(const rp_banner_sdk_ops *ops,int apply);
#endif
