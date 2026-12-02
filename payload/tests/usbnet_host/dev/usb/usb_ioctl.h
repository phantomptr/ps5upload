/* Host stand-in for the console's <dev/usb/usb_ioctl.h>; see usb.h beside it. */
#ifndef USBN_TEST_USB_IOCTL_H
#define USBN_TEST_USB_IOCTL_H
#include "usb.h"

struct usb_ctl_request {
    void *ucr_data;
    uint16_t ucr_flags;
    uint16_t ucr_actlen;
    uint8_t ucr_addr;
    struct usb_device_request ucr_request;
};
#define SHORT_XFER_OK 0x0004
#define USB_DO_REQUEST 0xc0185501ul

/* The bulk transfer interface payload/usbnet/vendor.c drives, for
 * payload/tests/usbnet_vendor_selftest.c: the fields it reads and writes, with a fake behind
 * ioctl() there. Request numbers are the test's own. */
struct usb_fs_endpoint {
    void **ppBuffer;
    uint32_t *pLength;
    uint32_t nFrames, aFrames;
    uint8_t flags;
    uint16_t timeout, isoc_time_complete;
    int status;
};
struct usb_fs_init {
    struct usb_fs_endpoint *pEndpoints;
    uint8_t ep_index_max;
};
struct usb_fs_uninit {
    uint8_t dummy;
};
struct usb_fs_open {
    uint32_t max_bufsize, max_frames;
    uint16_t max_packet_length;
    uint8_t dev_index, ep_index, ep_no;
};
struct usb_fs_start {
    uint8_t ep_index;
};
struct usb_fs_complete {
    uint8_t ep_index;
};
struct usb_fs_close {
    uint8_t ep_index;
};
#define USB_FS_FLAG_SINGLE_SHORT_OK 0x01
#define USB_FS_FLAG_CLEAR_STALL 0x08
#define USB_FS_INIT 0x7501ul
#define USB_FS_UNINIT 0x7502ul
#define USB_FS_OPEN 0x7503ul
#define USB_FS_START 0x7504ul
#define USB_FS_COMPLETE 0x7505ul
#define USB_FS_CLOSE 0x7506ul

#endif
