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

#endif
