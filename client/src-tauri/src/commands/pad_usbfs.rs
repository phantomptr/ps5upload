//! A USB controller's HID interface through the kernel's usbfs (opened by Android for the app,
//! pad_usb.rs). The calls and their numbers are the kernel's (include/uapi/linux/usbdevice_fs.h).

use std::ffi::c_void;
use std::io;
use std::os::fd::{AsRawFd, OwnedFd};
use std::time::Duration;

use crate::commands::pad_usb::Port;

#[repr(C)]
struct Bulk {
    ep: u32,
    len: u32,
    timeout_ms: u32,
    data: *mut c_void,
}

#[repr(C)]
struct Control {
    request_type: u8,
    request: u8,
    value: u16,
    index: u16,
    length: u16,
    timeout_ms: u32,
    data: *mut c_void,
}

#[repr(C)]
struct GetDriver {
    interface: u32,
    driver: [u8; 256],
}

#[repr(C)]
struct Ioctl {
    interface: i32,
    code: i32,
    data: *mut c_void,
}

#[repr(C)]
struct DisconnectClaim {
    interface: u32,
    flags: u32,
    driver: [u8; 256],
}

/// Any driver but this one may be detached.
const EXCEPT_DRIVER: u32 = 0x02;
/// The name usbfs has as a driver: the interface is an app's.
const USBFS: &[u8] = b"usbfs";

const NONE: u32 = 0;
const WRITE: u32 = 1;
const READ: u32 = 2;

/// `_IOC` for usbfs' own letter, 'U'.
const fn code(dir: u32, nr: u32, size: usize) -> u32 {
    (dir << 30) | ((size as u32) << 16) | ((b'U' as u32) << 8) | nr
}

const CONTROL: u32 = code(READ | WRITE, 0, size_of::<Control>());
const BULK: u32 = code(READ | WRITE, 2, size_of::<Bulk>());
const GETDRIVER: u32 = code(WRITE, 8, size_of::<GetDriver>());
const RELEASEINTERFACE: u32 = code(READ, 16, size_of::<u32>());
const IOCTL: u32 = code(READ | WRITE, 18, size_of::<Ioctl>());
const CLEAR_HALT: u32 = code(READ, 21, size_of::<u32>());
const CONNECT: u32 = code(NONE, 23, 0);
const DISCONNECT_CLAIM: u32 = code(READ, 27, size_of::<DisconnectClaim>());

/// How long a write may take: the pad takes a report every few milliseconds.
const WRITE_MS: u32 = 100;
const CONTROL_MS: u32 = 250;

/// One controller's HID interface. Closing the descriptor (on drop) also makes the kernel release
/// an interface still claimed, but leaves it with no driver.
pub struct UsbFs {
    fd: OwnedFd,
    interface: u32,
    ep_in: u8,
    /// 0: none, reports go out as SET_REPORT.
    ep_out: u8,
}

impl UsbFs {
    pub fn new(fd: OwnedFd, interface: u32, ep_in: u8, ep_out: u8) -> Self {
        UsbFs {
            fd,
            interface,
            ep_in,
            ep_out,
        }
    }

    /// `arg` is the structure `code` was made for, every pointer in it valid for the call.
    fn call<T>(&self, code: u32, arg: &mut T) -> io::Result<usize> {
        // SAFETY: `code` carries `T`'s size, and the kernel reads and writes no more than that.
        let r = unsafe { libc::ioctl(self.fd.as_raw_fd(), code as _, std::ptr::from_mut(arg)) };
        usize::try_from(r).map_err(|_| io::Error::last_os_error())
    }

    fn transfer(&self, ep: u8, data: *mut u8, len: usize, timeout_ms: u32) -> io::Result<usize> {
        // An interrupt endpoint goes through the same call (`do_proc_bulk` looks at its type).
        self.call(
            BULK,
            &mut Bulk {
                ep: u32::from(ep),
                len: len as u32,
                timeout_ms,
                data: data.cast(),
            },
        )
    }

    fn control(
        &self,
        request_type: u8,
        request: u8,
        value: u16,
        data: *mut u8,
        len: usize,
    ) -> io::Result<usize> {
        self.call(
            CONTROL,
            &mut Control {
                request_type,
                request,
                value,
                index: self.interface as u16,
                length: len as u16,
                timeout_ms: CONTROL_MS,
                data: data.cast(),
            },
        )
    }
}

impl Port for UsbFs {
    fn driver(&self) -> io::Result<Option<String>> {
        let mut d = GetDriver {
            interface: self.interface,
            driver: [0; 256],
        };
        match self.call(GETDRIVER, &mut d) {
            Ok(_) => {
                let end = d.driver.iter().position(|&b| b == 0).unwrap_or(256);
                Ok(Some(String::from_utf8_lossy(&d.driver[..end]).into_owned()))
            }
            Err(e) if e.raw_os_error() == Some(libc::ENODATA) => Ok(None),
            Err(e) => Err(e),
        }
    }

    fn take(&self) -> io::Result<()> {
        let mut c = DisconnectClaim {
            interface: self.interface,
            flags: EXCEPT_DRIVER,
            driver: [0; 256],
        };
        c.driver[..USBFS.len()].copy_from_slice(USBFS);
        self.call(DISCONNECT_CLAIM, &mut c).map(drop)
    }

    fn release(&self) -> io::Result<()> {
        let mut interface = self.interface;
        self.call(RELEASEINTERFACE, &mut interface).map(drop)
    }

    fn connect(&self) -> io::Result<bool> {
        let mut c = Ioctl {
            interface: self.interface as i32,
            code: CONNECT as i32,
            data: std::ptr::null_mut(),
        };
        // `device_attach`: 1 when a driver took it, 0 when none did.
        self.call(IOCTL, &mut c).map(|bound| bound > 0)
    }

    fn read(&self, buf: &mut [u8], wait: Duration) -> io::Result<usize> {
        let (data, len) = (buf.as_mut_ptr(), buf.len());
        match self.transfer(self.ep_in, data, len, wait.as_millis() as u32) {
            Err(e) if matches!(e.raw_os_error(), Some(libc::ETIMEDOUT | libc::EINTR)) => Ok(0),
            r => r,
        }
    }

    fn write(&self, report: &[u8]) -> io::Result<()> {
        // The kernel only reads it.
        let (data, len) = (report.as_ptr().cast_mut(), report.len());
        if self.ep_out != 0 {
            match self.transfer(self.ep_out, data, len, WRITE_MS) {
                Ok(_) => return Ok(()),
                Err(e) if e.raw_os_error() == Some(libc::ENODEV) => return Err(e),
                Err(_) => {}
            }
        }
        // SET_REPORT, an output report.
        let id = u16::from(report.first().copied().unwrap_or(0));
        self.control(0x21, 0x09, 0x0200 | id, data, len).map(drop)
    }

    fn feature(&self, buf: &mut [u8]) -> io::Result<usize> {
        let id = u16::from(buf[0]);
        self.control(0xa1, 0x01, 0x0300 | id, buf.as_mut_ptr(), buf.len())
    }

    fn clear_halt(&self) -> io::Result<()> {
        let mut ep = u32::from(self.ep_in);
        self.call(CLEAR_HALT, &mut ep).map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The kernel's numbers on 64-bit, where the structures with a pointer are largest.
    #[test]
    #[cfg(target_pointer_width = "64")]
    fn the_calls_have_the_kernels_numbers() {
        assert_eq!(CONTROL, 0xc018_5500);
        assert_eq!(BULK, 0xc018_5502);
        assert_eq!(GETDRIVER, 0x4104_5508);
        assert_eq!(RELEASEINTERFACE, 0x8004_5510);
        assert_eq!(IOCTL, 0xc010_5512);
        assert_eq!(CLEAR_HALT, 0x8004_5515);
        assert_eq!(CONNECT, 0x5517);
        assert_eq!(DISCONNECT_CLAIM, 0x8108_551b);
    }

    #[test]
    fn a_descriptor_that_is_no_usb_device_is_an_error_and_not_a_crash() {
        let null = std::fs::File::open("/dev/null").unwrap();
        let p = UsbFs::new(null.into(), 3, 0x84, 0x03);
        assert!(p.driver().is_err());
        assert!(p.take().is_err());
        assert!(p.read(&mut [0; 64], Duration::from_millis(1)).is_err());
        assert!(p.write(&[0x02; 48]).is_err());
        assert!(p.release().is_err());
        assert!(p.connect().is_err());
    }
}
