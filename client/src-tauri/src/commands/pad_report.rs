//! What the desktop app's own controller path sees, for a bug report (#1435, #1358): the Sony
//! controllers the HID library lists, by vendor and product id and by how each is connected,
//! whether a DualSense is there and may be opened, and whether the console's trigger effects,
//! haptics, rumble and light bar are reaching one (the stream's reader and its counts,
//! pad_dualsense.rs).
//!
//! It writes nothing to a controller. The look for a DualSense is the one every stream starts
//! with (`find_dualsense`), which on Linux opens the pad for a moment to see whether it may.
//!
//! Never a serial number or a device path: on Bluetooth both hold the pad's address.

// The HID side is desktop-only; on a phone only the command's answer remains.
#![cfg_attr(any(target_os = "android", target_os = "ios"), allow(dead_code))]

use serde::Serialize;

use crate::commands::pad_dualsense::{DualSenseInfo, PadStats};
use crate::commands::pad_touchpad::{DS4_ADAPTER_PID, DS4_PIDS, DUALSENSE_PIDS};
use crate::commands::pad_usb::PORTAL_PID;

/// The most entries listed (a controller is one or two; a hub of them is not a bug report).
const MOST_PADS: usize = 16;

/// One controller interface as the HID library lists it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ListedPad {
    /// Four hex digits, as on the controller's box ("054c").
    pub vendor_id: String,
    pub product_id: String,
    pub model: &'static str,
    /// "usb", "bluetooth", "i2c", "spi" or "unknown".
    pub bus: &'static str,
    /// The HID usage (1 and 5: a game pad); 0 where the system does not say.
    pub usage_page: u16,
    pub usage: u16,
    pub interface: i32,
}

/// The app's own view of the controllers, and what its readers do with the console's effects.
#[derive(Debug, Clone, Default, Serialize)]
pub struct PadReport {
    /// False: this build has no reader of its own (a phone).
    pub supported: bool,
    /// False: this computer gives the app no HID access at all.
    pub hid_access: bool,
    pub sony_pads: Vec<ListedPad>,
    /// Entries left out of `sony_pads`.
    pub more: usize,
    pub dualsense: DualSenseInfo,
    /// The stream's reader (touchpad, motion, and the writer of the effects) runs now.
    pub reader_running: bool,
    /// A DualSense the reader has open takes output reports now: trigger effects, rumble and
    /// the light bar reach it.
    pub output_ok: bool,
    /// The pad's audio device, which plays the haptics: "closed", "opening" or "playing".
    pub haptics_audio: &'static str,
    /// What was asked for and what was written, for the stream now playing or the last one.
    pub stats: PadStats,
}

/// A Sony controller's model by its product id.
pub fn model_of(product: u16) -> &'static str {
    match product {
        0x0df2 => "DualSense Edge",
        PORTAL_PID => "PlayStation Portal's controller",
        p if DUALSENSE_PIDS.contains(&p) => "DualSense",
        p if p == DS4_ADAPTER_PID => "DualShock 4 USB wireless adaptor",
        p if DS4_PIDS.contains(&p) => "DualShock 4",
        _ => "other",
    }
}

fn hex4(v: u16) -> String {
    format!("{v:04x}")
}

/// The first [`MOST_PADS`] of `all`, and how many more there were.
fn capped(mut all: Vec<ListedPad>) -> (Vec<ListedPad>, usize) {
    let more = all.len().saturating_sub(MOST_PADS);
    all.truncate(MOST_PADS);
    (all, more)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod desktop {
    use super::*;
    use crate::commands::pad_touchpad::{reader, SONY_VID};

    fn bus_name(b: hidapi::BusType) -> &'static str {
        match b {
            hidapi::BusType::Usb => "usb",
            hidapi::BusType::Bluetooth => "bluetooth",
            hidapi::BusType::I2c => "i2c",
            hidapi::BusType::Spi => "spi",
            hidapi::BusType::Unknown => "unknown",
        }
    }

    /// Sony's HID devices as listed; None without HID access. The ids, the bus and the usage
    /// only: a device's serial number and path are never read here.
    fn listed() -> Option<Vec<ListedPad>> {
        reader::host::with_api(|api| {
            let _ = api.reset_devices();
            let _ = api.add_devices(SONY_VID, 0);
            api.device_list()
                .map(|d| ListedPad {
                    vendor_id: hex4(d.vendor_id()),
                    product_id: hex4(d.product_id()),
                    model: model_of(d.product_id()),
                    bus: bus_name(d.bus_type()),
                    usage_page: d.usage_page(),
                    usage: d.usage(),
                    interface: d.interface_number(),
                })
                .collect()
        })
    }

    pub fn report() -> PadReport {
        let pads = listed();
        let found = crate::commands::pad_touchpad::find_dualsense();
        let (sony_pads, more) = capped(pads.clone().unwrap_or_default());
        PadReport {
            supported: true,
            hid_access: pads.is_some(),
            sony_pads,
            more,
            dualsense: DualSenseInfo {
                connected: found.connected,
                usb: found.usb,
                blocked: found.blocked,
                haptics: found.usb && crate::commands::pad_haptics::device_present(),
            },
            reader_running: reader::running(),
            output_ok: crate::commands::pad_dualsense::output_ok(),
            haptics_audio: crate::commands::pad_haptics::state_name(),
            stats: crate::commands::pad_dualsense::stats(),
        }
    }
}

/// The app's own view of the controllers, for a bug report. Desktop only; elsewhere
/// `supported` is false.
#[tauri::command]
pub async fn pad_controllers_report() -> PadReport {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        // The HID list and the sound devices are read off the main thread.
        tauri::async_runtime::spawn_blocking(desktop::report)
            .await
            .unwrap_or_default()
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        PadReport {
            haptics_audio: "closed",
            ..PadReport::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pad(product: u16) -> ListedPad {
        ListedPad {
            vendor_id: hex4(0x054c),
            product_id: hex4(product),
            model: model_of(product),
            bus: "bluetooth",
            usage_page: 1,
            usage: 5,
            interface: -1,
        }
    }

    #[test]
    fn a_controller_is_named_by_its_product_id() {
        assert_eq!(model_of(0x0ce6), "DualSense");
        assert_eq!(model_of(0x0df2), "DualSense Edge");
        assert_eq!(model_of(0x0e45), "PlayStation Portal's controller");
        assert_eq!(model_of(0x05c4), "DualShock 4");
        assert_eq!(model_of(0x09cc), "DualShock 4");
        assert_eq!(model_of(0x0ba0), "DualShock 4 USB wireless adaptor");
        assert_eq!(model_of(0x0268), "other");
    }

    #[test]
    fn ids_are_four_hex_digits() {
        assert_eq!(hex4(0x054c), "054c");
        assert_eq!(hex4(0x0ce6), "0ce6");
        assert_eq!(hex4(0xffff), "ffff");
    }

    #[test]
    fn the_list_is_capped_and_says_how_many_it_left_out() {
        let (few, more) = capped(vec![pad(0x0ce6); 3]);
        assert_eq!((few.len(), more), (3, 0));
        let (many, more) = capped(vec![pad(0x0ce6); MOST_PADS + 5]);
        assert_eq!((many.len(), more), (MOST_PADS, 5));
    }

    /// A Bluetooth pad's serial number is its address, and so is part of its path on Windows:
    /// the report has no field for either, whatever a later change adds to the struct.
    #[test]
    fn a_listed_controller_has_no_serial_number_or_path_in_it() {
        let v = serde_json::to_value(pad(0x0ce6)).unwrap();
        let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "bus",
                "interface",
                "model",
                "product_id",
                "usage",
                "usage_page",
                "vendor_id"
            ]
        );
        let whole = serde_json::to_value(PadReport {
            sony_pads: vec![pad(0x0ce6)],
            ..PadReport::default()
        })
        .unwrap();
        let text = whole.to_string();
        for word in ["serial", "path", "address", "mac"] {
            assert!(!text.contains(word), "{word} in {text}");
        }
    }

    #[test]
    fn a_phone_or_a_computer_with_no_controller_still_answers_every_field() {
        let v = serde_json::to_value(PadReport::default()).unwrap();
        for k in [
            "supported",
            "hid_access",
            "sony_pads",
            "more",
            "dualsense",
            "reader_running",
            "output_ok",
            "haptics_audio",
            "stats",
        ] {
            assert!(v.get(k).is_some(), "{k}");
        }
        assert_eq!(v["stats"]["triggers_written"], 0);
        assert_eq!(v["dualsense"]["connected"], false);
    }

    /// On the computer itself: `cargo test pad_report -- --ignored --nocapture` prints what a bug
    /// report would say about its controllers.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    #[test]
    #[ignore = "reads the machine's real controllers"]
    fn says_what_this_computer_sees() {
        let r = desktop::report();
        println!("{}", serde_json::to_string_pretty(&r).unwrap_or_default());
        assert!(r.supported);
        assert!(r.sony_pads.len() <= MOST_PADS);
    }
}
