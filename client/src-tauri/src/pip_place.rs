//! The picture-in-picture window's size and place (desktop only).
//!
//! Keep the picture's shape: when a resize ends (nothing changed for a moment), the window's
//! content is snapped to the stream's shape (width / height, 16:9 unless the page says
//! otherwise), so the picture fills it with no black bars. The side the user dragged most is
//! kept and the other follows; the result stays within the monitor's work area and above the
//! window's minimum size. Neither the system nor Tauri offers a fixed aspect ratio for a window,
//! hence the snap. Play's switch beside Keep on top turns it off (prefs.pipKeepShape).
//!
//! Remembered place: where the window was last left, kept per display layout (the set of
//! connected monitors) in `~/.ps5upload/pip-window-state.json`, in window_state.rs's units. A
//! new window opens there; one that would touch no monitor now (one unplugged) opens at the
//! default instead.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, Window, WindowEvent};

use crate::window_state::{self, Monitor, Placement, Saved};

const FILE_NAME: &str = "pip-window-state.json";
/// Quiet time after the last move or resize before the window is snapped and saved.
const SETTLE: Duration = Duration::from_millis(400);
/// Display layouts remembered (the most recently used kept).
const MAX_LAYOUTS: usize = 8;
/// The window's minimum content size (pip_window.rs builds it with this).
pub const MIN_SIZE: (f64, f64) = (240.0, 135.0);
const DEFAULT_SHAPE: f64 = 16.0 / 9.0;

// ── Pure parts ──────────────────────────────────────────────────────────────

/// A usable shape (width / height), or 16:9.
pub fn shape_or_default(shape: f64) -> f64 {
    if shape.is_finite() && (0.25..=4.0).contains(&shape) {
        shape
    } else {
        DEFAULT_SHAPE
    }
}

/// The content size that gives `shape`, or None when `current` already has it (within a pixel).
/// `previous` is the size before this resize: the side that changed most (relative) is kept and
/// the other follows; with no previous size, or nothing changed, the width is kept. `max` is the
/// room on the monitor, `min` the window's minimum.
pub fn snap(
    current: (f64, f64),
    previous: Option<(f64, f64)>,
    shape: f64,
    min: (f64, f64),
    max: Option<(f64, f64)>,
) -> Option<(f64, f64)> {
    let shape = shape_or_default(shape);
    let (w, h) = current;
    if !(w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0) {
        return None;
    }
    let keep_width = match previous {
        Some((pw, ph)) if pw > 0.0 && ph > 0.0 => (w - pw).abs() / pw >= (h - ph).abs() / ph,
        _ => true,
    };
    let (mut tw, mut th) = if keep_width {
        (w, w / shape)
    } else {
        (h * shape, h)
    };
    if let Some((mw, mh)) = max.filter(|(mw, mh)| *mw > 0.0 && *mh > 0.0) {
        if tw > mw {
            tw = mw;
            th = tw / shape;
        }
        if th > mh {
            th = mh;
            tw = th * shape;
        }
    }
    if tw < min.0 {
        tw = min.0;
        th = tw / shape;
    }
    if th < min.1 {
        th = min.1;
        tw = th * shape;
    }
    let (tw, th) = (tw.round(), th.round());
    ((tw - w).abs() > 1.0 || (th - h).abs() > 1.0).then_some((tw, th))
}

/// One connected monitor as the system reports it (whole monitor, not the work area).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Screen {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
}

/// A name for a set of monitors, the same whatever order the system lists them in.
pub fn layout_key(screens: &[Screen]) -> String {
    let mut parts: Vec<String> = screens
        .iter()
        .map(|s| {
            format!(
                "{},{},{}x{}@{}",
                s.x,
                s.y,
                s.width,
                s.height,
                (s.scale * 100.0).round() as i64
            )
        })
        .collect();
    parts.sort();
    parts.join(";")
}

/// Where a saved window reopens: on the monitors it still touches (pulled fully onto one and
/// shrunk to fit, as the main window), or None for the default place when it touches none.
pub fn restore_place(
    saved: &Saved,
    monitors: &[Monitor],
    primary: Option<usize>,
) -> Option<Placement> {
    if !window_state::usable(saved) || !touches_any(saved, monitors) {
        return None;
    }
    window_state::place(saved, monitors, primary, MIN_SIZE)
}

/// Whether any part of the saved window is on one of the monitors.
pub fn touches_any(saved: &Saved, monitors: &[Monitor]) -> bool {
    monitors
        .iter()
        .filter(|m| m.width > 0.0 && m.height > 0.0 && m.scale > 0.0 && m.scale.is_finite())
        .any(|m| {
            let (w, h) = window_state::outer_size(saved.width, saved.height, m.scale);
            window_state::overlap(saved.x, w, m.x, m.width) > 0.0
                && window_state::overlap(saved.y, h, m.y, m.height) > 0.0
        })
}

/// The saved file: one place per display layout, the most recent first.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct File {
    #[serde(default)]
    pub layouts: Vec<Entry>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    pub layout: String,
    #[serde(flatten)]
    pub place: Saved,
}

impl File {
    /// The file's contents; anything unreadable is an empty file, unusable entries are dropped.
    pub fn parse(bytes: &[u8]) -> File {
        let mut f: File = serde_json::from_slice(bytes).unwrap_or_default();
        f.layouts.retain(|e| window_state::usable(&e.place));
        f
    }

    pub fn get(&self, layout: &str) -> Option<Saved> {
        self.layouts
            .iter()
            .find(|e| e.layout == layout)
            .map(|e| e.place)
    }

    /// The place for a layout, first in the list; the oldest layouts beyond MAX_LAYOUTS go.
    pub fn put(&mut self, layout: &str, place: Saved) {
        self.layouts.retain(|e| e.layout != layout);
        self.layouts.insert(
            0,
            Entry {
                layout: layout.to_string(),
                place,
            },
        );
        self.layouts.truncate(MAX_LAYOUTS);
    }
}

// ── The app side ────────────────────────────────────────────────────────────

static PATH: OnceLock<Option<PathBuf>> = OnceLock::new();
/// Keep the picture's shape (the page sends its saved choice).
static KEEP_SHAPE: AtomicBool = AtomicBool::new(true);
/// The stream's shape, f64 bits.
static SHAPE: AtomicU64 = AtomicU64::new(0);
/// Bumped on every move / resize; a settle runs only when none came after it.
static CHANGES: AtomicU64 = AtomicU64::new(0);
/// The window's last place, read at each move / resize (it may be gone when the settle runs).
static LATEST: Mutex<Option<Saved>> = Mutex::new(None);
/// The content size after the last settle (which side the next resize dragged).
static SETTLED: Mutex<Option<(f64, f64)>> = Mutex::new(None);
/// The last place written, so an unchanged one is not written again.
static WRITTEN: Mutex<Option<(String, Saved)>> = Mutex::new(None);

fn shape() -> f64 {
    shape_or_default(f64::from_bits(SHAPE.load(Ordering::SeqCst)))
}

fn path<R: Runtime>(app: &AppHandle<R>) -> Option<&'static PathBuf> {
    PATH.get_or_init(|| {
        app.path()
            .home_dir()
            .ok()
            .map(|home| ps5upload_core::state_dir::in_home(&home).join(FILE_NAME))
    })
    .as_ref()
}

fn read_file<R: Runtime>(app: &AppHandle<R>) -> File {
    path(app)
        .and_then(|p| std::fs::read(p).ok())
        .map(|b| File::parse(&b))
        .unwrap_or_default()
}

/// The connected monitors: their layout name, work areas and the primary one.
fn monitors<R: Runtime>(app: &AppHandle<R>) -> Option<(String, Vec<Monitor>, Option<usize>)> {
    let list = app.available_monitors().ok()?;
    if list.is_empty() {
        return None;
    }
    let screens: Vec<Screen> = list
        .iter()
        .map(|m| Screen {
            x: m.position().x,
            y: m.position().y,
            width: m.size().width,
            height: m.size().height,
            scale: m.scale_factor(),
        })
        .collect();
    let primary = app.primary_monitor().ok().flatten();
    let (work, primary_index) = window_state::monitors_of(&list, primary.as_ref());
    Some((layout_key(&screens), work, primary_index))
}

/// Where a new picture-in-picture window opens, if one was left on these monitors.
pub fn saved_place<R: Runtime>(app: &AppHandle<R>) -> Option<Placement> {
    let (layout, work, primary) = monitors(app)?;
    let saved = read_file(app).get(&layout)?;
    restore_place(&saved, &work, primary)
}

/// Puts a just-built (hidden) window at its saved place and shows it.
pub fn show_at<R: Runtime>(win: &tauri::WebviewWindow<R>, p: &Placement) {
    window_state::apply(win, p);
    if let Ok(mut s) = SETTLED.lock() {
        *s = Some((p.width, p.height));
    }
    let _ = win.show();
    let _ = win.set_focus();
}

/// A new window: nothing known about its last resize yet.
pub fn opened() {
    if let Ok(mut s) = SETTLED.lock() {
        *s = None;
    }
}

/// Keep the shape on or off, and the stream's shape; an open window is snapped now.
pub fn set_shape<R: Runtime>(app: &AppHandle<R>, keep: bool, shape: f64) {
    KEEP_SHAPE.store(keep, Ordering::SeqCst);
    SHAPE.store(shape_or_default(shape).to_bits(), Ordering::SeqCst);
    if !keep {
        return;
    }
    for (label, w) in app.webview_windows() {
        if crate::pip_window::is_pip(&label) {
            snap_window(&w);
        }
    }
}

/// From the app's window events: a picture-in-picture window moved or resized.
pub fn on_window_event<R: Runtime>(window: &Window<R>, event: &WindowEvent) {
    if !crate::pip_window::is_pip(window.label())
        || !matches!(
            event,
            WindowEvent::Moved(_)
                | WindowEvent::Resized(_)
                | WindowEvent::ScaleFactorChanged { .. }
        )
    {
        return;
    }
    if !normal(window) {
        return;
    }
    let Some(now) = window_state::normal_geometry(window) else {
        return;
    };
    if let Ok(mut l) = LATEST.lock() {
        *l = Some(now);
    }
    let change = CHANGES.fetch_add(1, Ordering::SeqCst) + 1;
    let app = window.app_handle().clone();
    let label = window.label().to_string();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SETTLE).await;
        if CHANGES.load(Ordering::SeqCst) != change {
            return;
        }
        crate::crash_hook::optional("settling the picture-in-picture window", || {
            settle(&app, &label)
        });
    });
}

/// Not minimized, maximized or full screen.
fn normal<R: Runtime>(window: &Window<R>) -> bool {
    !window.is_minimized().unwrap_or(true)
        && !window.is_maximized().unwrap_or(true)
        && !window.is_fullscreen().unwrap_or(true)
}

/// A resize or move ended: snap to the picture's shape, then save the place.
fn settle<R: Runtime>(app: &AppHandle<R>, label: &str) {
    if KEEP_SHAPE.load(Ordering::SeqCst) {
        if let Some(w) = app.get_webview_window(label) {
            if snap_window(&w) {
                // The resize this makes settles (and is saved) in its turn.
                return;
            }
        }
    }
    save(app);
}

/// Snaps a window to the picture's shape; true when its size was changed.
fn snap_window<R: Runtime>(w: &tauri::WebviewWindow<R>) -> bool {
    if w.is_minimized().unwrap_or(true)
        || w.is_maximized().unwrap_or(true)
        || w.is_fullscreen().unwrap_or(true)
    {
        return false;
    }
    let (Ok(scale), Ok(size)) = (w.scale_factor(), w.inner_size()) else {
        return false;
    };
    let size = size.to_logical::<f64>(scale);
    let current = (size.width, size.height);
    let max = w.current_monitor().ok().flatten().map(|m| {
        let area = m.work_area();
        let s = m.scale_factor();
        (
            area.size.width as f64 / s,
            (area.size.height as f64 / s - window_state::FRAME_HEIGHT).max(1.0),
        )
    });
    let previous = SETTLED.lock().ok().and_then(|s| *s);
    let mut target = snap(current, previous, shape(), MIN_SIZE, max);
    // Asked for this size last time and the window did not take it (a system limit): leave it,
    // rather than asking again after every settle.
    if target.is_some() && target == previous {
        target = None;
    }
    if let Ok(mut s) = SETTLED.lock() {
        *s = Some(target.unwrap_or(current));
    }
    match target {
        Some((tw, th)) => w.set_size(tauri::LogicalSize::new(tw, th)).is_ok(),
        None => false,
    }
}

/// Writes the window's last place for the current display layout.
fn save<R: Runtime>(app: &AppHandle<R>) {
    let Some(place) = LATEST.lock().ok().and_then(|l| *l) else {
        return;
    };
    let Some((layout, _, _)) = monitors(app) else {
        return;
    };
    let entry = (layout, place);
    if WRITTEN
        .lock()
        .ok()
        .is_some_and(|w| w.as_ref() == Some(&entry))
    {
        return;
    }
    let Some(path) = path(app) else {
        return;
    };
    let mut file = read_file(app);
    file.put(&entry.0, place);
    match window_state::write_json(path, &file) {
        Ok(()) => {
            if let Ok(mut w) = WRITTEN.lock() {
                *w = Some(entry);
            }
        }
        Err(e) => eprintln!("[tauri] saving the picture-in-picture window's place failed: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const R169: f64 = 16.0 / 9.0;

    #[test]
    fn a_wide_window_gets_its_height_from_the_width() {
        assert_eq!(
            snap((960.0, 400.0), None, R169, MIN_SIZE, None),
            Some((960.0, 540.0))
        );
    }

    #[test]
    fn the_side_dragged_most_is_kept() {
        // Dragged the bottom edge down: the width follows.
        assert_eq!(
            snap((480.0, 400.0), Some((480.0, 270.0)), R169, MIN_SIZE, None),
            Some((711.0, 400.0))
        );
        // Dragged the right edge: the height follows.
        assert_eq!(
            snap((800.0, 270.0), Some((480.0, 270.0)), R169, MIN_SIZE, None),
            Some((800.0, 450.0))
        );
    }

    #[test]
    fn a_window_already_in_shape_is_left_alone() {
        assert_eq!(snap((1280.0, 720.0), None, R169, MIN_SIZE, None), None);
        // Rounding: within a pixel.
        assert_eq!(snap((641.0, 360.0), None, R169, MIN_SIZE, None), None);
    }

    #[test]
    fn the_snap_stays_on_the_monitor() {
        // Width kept would make it taller than the screen: the height is the limit.
        let t = snap(
            (1900.0, 900.0),
            None,
            R169,
            MIN_SIZE,
            Some((1920.0, 1000.0)),
        )
        .unwrap();
        assert_eq!(t, (1778.0, 1000.0));
    }

    #[test]
    fn the_snap_never_goes_below_the_minimum() {
        assert_eq!(
            snap((200.0, 300.0), None, R169, MIN_SIZE, None),
            Some((240.0, 135.0))
        );
    }

    #[test]
    fn other_shapes_follow_the_stream() {
        // A 4:3 picture.
        assert_eq!(
            snap((800.0, 450.0), None, 4.0 / 3.0, MIN_SIZE, None),
            Some((800.0, 600.0))
        );
        // Nonsense shapes are 16:9.
        for bad in [0.0, -1.0, f64::NAN, f64::INFINITY, 100.0] {
            assert_eq!(shape_or_default(bad), R169);
            assert_eq!(
                snap((960.0, 400.0), None, bad, MIN_SIZE, None),
                Some((960.0, 540.0))
            );
        }
    }

    #[test]
    fn unreadable_sizes_are_not_snapped() {
        assert_eq!(snap((0.0, 0.0), None, R169, MIN_SIZE, None), None);
        assert_eq!(snap((f64::NAN, 300.0), None, R169, MIN_SIZE, None), None);
    }

    fn mon(x: f64, y: f64, w: f64, h: f64) -> Monitor {
        Monitor {
            x,
            y,
            width: w,
            height: h,
            scale: 1.0,
        }
    }

    fn saved(x: f64, y: f64, w: f64, h: f64) -> Saved {
        Saved {
            x,
            y,
            width: w,
            height: h,
            maximized: false,
        }
    }

    #[test]
    fn a_window_on_screen_reopens_where_it_was() {
        let monitors = [mon(0.0, 0.0, 1920.0, 1040.0)];
        let p = restore_place(&saved(1200.0, 600.0, 640.0, 360.0), &monitors, Some(0)).unwrap();
        assert_eq!((p.x, p.y, p.width, p.height), (1200.0, 600.0, 640.0, 360.0));
    }

    #[test]
    fn a_window_on_an_unplugged_monitor_opens_at_the_default() {
        // It was on a second monitor to the right, which is gone.
        let monitors = [mon(0.0, 0.0, 1920.0, 1040.0)];
        let s = saved(2400.0, 100.0, 640.0, 360.0);
        assert!(!touches_any(&s, &monitors));
        assert_eq!(restore_place(&s, &monitors, Some(0)), None);
        // And above / left of everything.
        assert_eq!(
            restore_place(&saved(-900.0, -900.0, 640.0, 360.0), &monitors, Some(0)),
            None
        );
        assert_eq!(
            restore_place(&saved(10.0, 10.0, 640.0, 360.0), &[], None),
            None
        );
    }

    #[test]
    fn a_window_partly_off_screen_is_pulled_on() {
        let monitors = [mon(0.0, 0.0, 1920.0, 1040.0)];
        let s = saved(1700.0, 900.0, 640.0, 360.0);
        assert!(touches_any(&s, &monitors));
        let p = restore_place(&s, &monitors, Some(0)).unwrap();
        assert!(p.x + p.width <= 1920.0 + 8.0);
        assert!(p.y + p.height + window_state::FRAME_HEIGHT <= 1040.0 + 8.0);
        assert_eq!((p.width, p.height), (640.0, 360.0));
    }

    #[test]
    fn layouts_are_named_whatever_the_order() {
        let a = Screen {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            scale: 1.0,
        };
        let b = Screen {
            x: 1920,
            y: 0,
            width: 3840,
            height: 2160,
            scale: 1.5,
        };
        assert_eq!(layout_key(&[a, b]), layout_key(&[b, a]));
        assert_ne!(layout_key(&[a, b]), layout_key(&[a]));
        assert_eq!(layout_key(&[a]), "0,0,1920x1080@100");
    }

    #[test]
    fn the_file_keeps_one_place_per_layout_most_recent_first() {
        let mut f = File::default();
        f.put("one", saved(1.0, 1.0, 480.0, 270.0));
        f.put("two", saved(2.0, 2.0, 640.0, 360.0));
        f.put("one", saved(3.0, 3.0, 800.0, 450.0));
        assert_eq!(f.layouts.len(), 2);
        assert_eq!(f.layouts[0].layout, "one");
        assert_eq!(f.get("one"), Some(saved(3.0, 3.0, 800.0, 450.0)));
        for i in 0..20 {
            f.put(&format!("l{i}"), saved(0.0, 0.0, 480.0, 270.0));
        }
        assert_eq!(f.layouts.len(), MAX_LAYOUTS);
        assert_eq!(f.get("one"), None);
    }

    #[test]
    fn the_file_reads_back_and_ignores_rubbish() {
        let mut f = File::default();
        f.put("a", saved(-1200.0, 30.0, 640.0, 360.0));
        assert_eq!(File::parse(&serde_json::to_vec(&f).unwrap()), f);
        assert_eq!(File::parse(b"not json"), File::default());
        assert_eq!(File::parse(b""), File::default());
        let bad = br#"{"layouts":[{"layout":"a","x":1,"y":2,"width":0,"height":5},{"layout":"b","x":1,"y":2,"width":640,"height":360}]}"#;
        let f = File::parse(bad);
        assert_eq!(f.layouts.len(), 1);
        assert_eq!(f.layouts[0].layout, "b");
    }
}
