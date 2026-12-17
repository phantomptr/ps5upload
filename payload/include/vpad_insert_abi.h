/* SPDX-License-Identifier: GPL-3.0-only
 * FW 4.03: libScePad RX +0x9c01 loads 0x8010482c; +0x9c06/+0x9c0a
 * store handle at request +0 and state pointer at +8. See payload/FW403.md#play-room-input.
 */
#ifndef PS5_VPAD_INSERT_ABI_H
#define PS5_VPAD_INSERT_ABI_H

#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define VPAD_INSERT_IOCTL_403 0x8010482CUL
#define VPAD_INSERT_IOCTL_MODERN 0x8018482CUL

typedef struct {
    uint32_t handle;
    uint32_t reserved;
    uint64_t state;
} vpad_insert_403_t;

typedef struct {
    uint32_t handle;
    uint32_t reserved;
    uint64_t state;
    uint8_t zero;
    uint8_t padding[7];
} vpad_insert_modern_t;

_Static_assert(sizeof(vpad_insert_403_t) == 16, "FW 4.03 insert ABI");
_Static_assert(sizeof(vpad_insert_modern_t) == 24, "modern insert ABI");
_Static_assert(offsetof(vpad_insert_403_t, state) == 8, "FW 4.03 state pointer");
_Static_assert(offsetof(vpad_insert_modern_t, state) == 8, "modern state pointer");

/* Scope the exception to the firmware whose library was actually inspected.
 * Do not infer compatibility for every older firmware or retry arbitrary ioctls.
 */
static inline unsigned long vpad_insert_ioctl_for_firmware(const char *firmware) {
    return firmware && strcmp(firmware, "4.03") == 0
        ? VPAD_INSERT_IOCTL_403 : VPAD_INSERT_IOCTL_MODERN;
}

/* 4.xx and 5.xx: whether the console wants the 16-byte request is only known for 4.03. 5.10 refuses
 * the 24-byte one with EIO (#1177), the same way 4.03 does, but nobody has read its library. There
 * the 24-byte request goes first and the 16-byte one only after a refusal (vpad.c). */
static inline int vpad_insert_try_both(const char *firmware) {
    return firmware && (firmware[0] == '4' || firmware[0] == '5') && firmware[1] == '.' &&
           strcmp(firmware, "4.03") != 0;
}

#endif
