/* Host stand-in for the console's <dev/usb/usb.h>, for payload/tests/usbnet_regs_selftest.c and
 * usbnet_vendor_selftest.c: the type the adapter daemon's register code
 * (payload/usbnet/vendor_regs.c) builds a control request from. Laid out as on the console;
 * nothing here reaches a real USB device. */
#ifndef USBN_TEST_USB_H
#define USBN_TEST_USB_H
#include <stdint.h>

struct usb_device_request {
    uint8_t bmRequestType, bRequest;
    uint8_t wValue[2], wIndex[2], wLength[2];
} __attribute__((packed));

#endif
