/* Display-only trial policy; native operations live in the private SDK adapter. */
#include "rp_banner_sdk_policy.h"
#include <string.h>

static const unsigned char original[RP_BANNER_SDK_BYTES]={
    0x55,0x48,0x89,0xe5,0x41,0x57,0x41,0x56,0x41,0x54,0x53,0x80,0x3d,0x9d,0xc0,0x48,
    0x00,0x00,0x48,0x89,0xfb,0x74,0x51,0xe8,0x34,0x8d,0x14,0x00,0x48,0x8b,0x4b,0x10,
    0x41,0x89,0xc6,0x48,0x8b,0x3d,0x4e,0x11,0x48,0x00,0xbe,0x11,0x00,0x00,0x00,0x48,
    0x8b,0x41,0x38,0x48,0x8b,0x08,0x4c,0x8b,0x78,0x18,0x4c,0x8b,0x63,0x18,0x48,0x8b,
    0x5b,0x20,0xe8,0xc9,0xb5,0x13,0x00,0x44,0x88,0x70,0x10,0x4c,0x89,0xff,0x4c,0x89,
    0xe6,0x48,0x89,0xda,0x49,0x8b,0x0f,0x48,0x89,0xc1,0xe8,0x29,0x86,0x14,0x00,0x5b,
    0x41,0x5c,0x41,0x5e,0x41,0x5f,0x5d,0xc3,0xbf,0x1f,0x0d,0x00,0x00,0xe8,0x8e,0x7c,
    0xf9,0xff,0xeb,0xa3,0x66,0x66,0x66,0x2e,0x0f,0x1f,0x84,0x00,0x00,0x00,0x00,0x00
};
static void expected_active(unsigned char *out) {
    memcpy(out,original,sizeof original);
    out[32]=0x45;out[33]=0x31;out[34]=0xf6;
}
static int bounded(const rp_banner_sdk_target *t) {
    return t->pid>1 && t->base>=0x10000 && t->base<0x800000000000ull &&
        t->mapped_size>=RP_BANNER_SDK_OFFSET+RP_BANNER_SDK_BYTES &&
        t->mapped_size<=0x10000000 && t->mapped_size<0x800000000000ull-t->base;
}
static int same(const rp_banner_sdk_target *a,const rp_banner_sdk_target *b) {
    return a->pid==b->pid && a->handle==b->handle && a->base==b->base && a->mapped_size==b->mapped_size;
}
int rp_banner_sdk_run(const rp_banner_sdk_ops *ops,int apply) {
    rp_banner_sdk_target first={0},again={0};
    unsigned char before[RP_BANNER_SDK_BYTES]={0},value[RP_BANNER_SDK_BYTES]={0};
    unsigned char active[RP_BANNER_SDK_BYTES];
    if (!ops || !ops->firmware || !ops->identify || !ops->read_callback ||
        (apply && !ops->write_false)) return RP_BANNER_TARGET;
    if (ops->firmware(ops->context)!=0x04030000u) return RP_BANNER_FIRMWARE;
    if (ops->identify(ops->context,&first) || !bounded(&first)) return RP_BANNER_TARGET;
    if (ops->read_callback(ops->context,&first,before)) return RP_BANNER_TRANSPORT;
    expected_active(active);
    int already=!memcmp(before,active,sizeof before);
    if (!already && memcmp(before,original,sizeof before)) return RP_BANNER_TARGET;
    if (ops->identify(ops->context,&again) || !bounded(&again) || !same(&first,&again))
        return RP_BANNER_CHANGED;
    if (ops->read_callback(ops->context,&again,value)) return RP_BANNER_TRANSPORT;
    if (memcmp(before,value,sizeof before)) return RP_BANNER_CHANGED;
    if (already) return RP_BANNER_ALREADY;
    if (!apply) return RP_BANNER_READY;
    /* Fresh identity and full original bytes immediately before the only write request. */
    if (ops->identify(ops->context,&again) || !bounded(&again) || !same(&first,&again) ||
        ops->read_callback(ops->context,&again,value) || memcmp(value,original,sizeof value))
        return RP_BANNER_CHANGED;
    if (ops->write_false(ops->context,&again)) return RP_BANNER_WRITE_UNCERTAIN;
    if (ops->identify(ops->context,&again) || !bounded(&again) || !same(&first,&again) ||
        ops->read_callback(ops->context,&again,value) || memcmp(value,active,sizeof value))
        return RP_BANNER_VERIFY_FAILED;
    return RP_BANNER_APPLIED;
}
