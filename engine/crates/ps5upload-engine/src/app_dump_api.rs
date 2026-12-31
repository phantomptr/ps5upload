//! Dump an installed game to a drive, inside ps5upload (8.10).
//!
//! `POST /api/ps5/dump {addr, title_id, dest, decrypt?, fself?, dlc?, op_id}`: the helper copies
//! the title's mounted files (`/mnt/sandbox/pfsmnt/<ID>-app0`, its sce_sys extras and DLC) to
//! `<dest>/<ID>-app`, decrypting its executables when asked (the payload's port of
//! ps5-app-dumper; see payload/src/app_dump.c). The files only exist while the game runs, so a
//! title that is not mounted is started first and given a moment to settle. Progress and cancel
//! go through `op-status` / `op-cancel` with `op_id`, like an archive extract. 200 with the
//! result; 409 cancelled; 502 with the helper's cause (`dump_exists`, `dump_no_space`,
//! `dump_not_running`, …). A dump that was cut off or stopped goes on where it was when the same
//! request comes again; the helper decides what of it is whole and whether it is the same dump
//! (payload/include/app_dump.h, "Going on").
//!
//! With `to_computer` (a folder on the computer the engine runs on, #1263), nothing as big as
//! the game is written on the console: the helper makes a light dump in a staging folder on
//! /data (only what is made there: the package's sce_sys entries, appmeta, trophy files and the
//! decrypted executables), the engine downloads the mounted game (and each DLC) to the
//! computer, lays the light dump over it, and removes the staging folder. The result is the
//! same folder a dump on a drive makes (payload/tests/app_dump_selftest.c checks the overlay).
//! PS5 titles only (`dump_lite_ps5_only`). Progress and Stop go through the same op id.
//!
//! What runs, and how it ended, is also in `GET /api/ps5/dumps` (app_dump_runs).

use std::time::{Duration, Instant};

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;

use crate::{helper_stop, json_err, missing_console_addr, required_console_addr};

/// How long a started game gets to mount its files, and to settle once they are there (the
/// original dumper waits 30 s; reading while the game is still loading competes with it).
const MOUNT_WAIT: Duration = Duration::from_secs(120);
const RELAUNCH_AFTER: Duration = Duration::from_secs(45);
const SETTLE: Duration = Duration::from_secs(15);
/// A large game copies for a long time; the job is followed, not timed out.
const DUMP_DEADLINE: Duration = Duration::from_secs(12 * 60 * 60);

#[derive(Deserialize)]
pub struct DumpReq {
    #[serde(alias = "console", alias = "host")]
    addr: Option<String>,
    pub(crate) title_id: String,
    pub(crate) dest: String,
    /// The game's name, for the pages that show this dump (app_dump_runs).
    #[serde(default)]
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) decrypt: bool,
    #[serde(default)]
    pub(crate) fself: bool,
    #[serde(default = "yes")]
    pub(crate) dlc: bool,
    #[serde(default)]
    pub(crate) op_id: u64,
    /// #1263: a folder on this computer instead of `dest` on the console.
    #[serde(default)]
    pub(crate) to_computer: Option<String>,
}

fn yes() -> bool {
    true
}

/// A title id as the console names folders: four letters, five digits.
fn valid_title_id(id: &str) -> bool {
    id.len() == 9
        && id.is_ascii()
        && id[..4].bytes().all(|b| b.is_ascii_uppercase())
        && id[4..].bytes().all(|b| b.is_ascii_digit())
}

/// Whether this firmware has a supported decryption path. Up to 13.60 the helper uses its CPU
/// self-pager. On 14.xx the first attempts with that method crashed consoles; the helper now
/// carries a GPU companion for these exact versions. A 14.xx helper is asked only when its status
/// advertises that companion, so an older helper never gets a request that would make it try the
/// CPU path. Unknown and newer firmware stay plain copies.
fn may_decrypt_on(firmware: Option<ps5upload_fpkg::package_limit::Firmware>) -> bool {
    use ps5upload_fpkg::package_limit::Firmware;
    firmware.is_some_and(|f| {
        f < Firmware::new(14, 0)
            || [
                Firmware::new(14, 0),
                Firmware::new(14, 10),
                Firmware::new(14, 20),
                Firmware::new(14, 22),
                Firmware::new(14, 23),
                Firmware::new(14, 40),
            ]
            .contains(&f)
    })
}

/// Whether the running helper advertises its 14.xx GPU companion. Helpers before this capability
/// do not send it and must stay on plain dumps: their 14.xx decrypt path is the CPU one that
/// crashed consoles.
fn status_flag(value: Option<&serde_json::Value>) -> bool {
    value.is_some_and(|v| {
        v.as_bool()
            .unwrap_or_else(|| v.as_u64().is_some_and(|n| n > 0))
    })
}

fn helper_has_gpu_decrypt(addr: &str) -> bool {
    let m = ps5upload_core::mgmt::m::NODE_STATUS;
    let wait = Some(ps5upload_ava1::mgmt::STATUS_TIMEOUT);
    ps5upload_core::mgmt::call_with(addr, m, m.label, b"", wait)
        .ok()
        .and_then(|body| serde_json::from_slice::<serde_json::Value>(&body).ok())
        .map(|status| status_flag(status.get("caps").and_then(|c| c.get("gpu_decrypt"))))
        .unwrap_or(false)
}

fn may_decrypt_with_capability(
    firmware: Option<ps5upload_fpkg::package_limit::Firmware>,
    gpu_decrypt: bool,
) -> bool {
    let Some(firmware) = firmware else {
        return false;
    };
    firmware < ps5upload_fpkg::package_limit::Firmware::new(14, 0)
        || (may_decrypt_on(Some(firmware)) && gpu_decrypt)
}

/// The computer-direct path fetches the mounted title after the helper answers. The 14.xx GPU
/// companion must close the title before it can copy the code out, so that path stays a plain
/// copy there; writing the dump on the console (USB, extended storage or /data) uses the GPU
/// companion normally.
fn may_decrypt_to_computer(firmware: Option<ps5upload_fpkg::package_limit::Firmware>) -> bool {
    firmware.is_some_and(|f| f < ps5upload_fpkg::package_limit::Firmware::new(14, 0))
}

/// `want`, or `false` when the console's firmware rules decrypting out.
fn decrypt_allowed(addr: &str, want: bool) -> bool {
    if !want {
        return false;
    }
    let firmware = crate::game_doctor::console_firmware(addr);
    let wants_gpu = firmware.is_some_and(|f| {
        f >= ps5upload_fpkg::package_limit::Firmware::new(14, 0) && may_decrypt_on(Some(f))
    });
    let gpu_cap = wants_gpu && helper_has_gpu_decrypt(addr);
    let may = may_decrypt_with_capability(firmware, gpu_cap);
    if wants_gpu && !gpu_cap {
        crate::log_warn!(
            "app_dump: {addr}: helper has no 14.xx GPU decryption capability; keeping a plain dump"
        );
    }
    if !may {
        crate::log_warn!(
            "app_dump: {addr}: not decrypting on firmware {}: the dump is a plain copy",
            firmware.map_or_else(|| "unknown".to_string(), |f| f.to_string())
        );
    }
    may
}

/// Says in the result that decrypting was asked for and left out here, as the helper says it.
fn note_decrypt_left_out(
    done: &mut ps5upload_core::fs_ops::AppDumpResult,
    wanted: bool,
    allowed: bool,
) {
    if wanted && !allowed && done.decrypt_skipped.is_empty() {
        done.decrypt_skipped = "dump_decrypt_unsupported_fw".into();
    }
}

fn mount_path(title_id: &str) -> String {
    format!("/mnt/sandbox/pfsmnt/{title_id}-app0")
}

/// Why copying a running game to the computer failed, from what the console says about the game's
/// folder right after: `Ok(true)` it is still there. A console that switched off and is on again
/// answers that the file is missing, which says nothing to a person (#1380). `away`: the console
/// was gone for a while during this dump. The game may be open again by the time of the look, so
/// what the console was missing says nothing then either.
fn why_it_ended(e: anyhow::Error, away: bool, mounted: anyhow::Result<bool>) -> anyhow::Error {
    use ps5upload_ava1::download::{connection_lost, failed_here, source_gone};
    if failed_here(&e) {
        return e;
    }
    match mounted {
        Ok(true) if away && connection_lost(&e) => e.context("console_gone"),
        Ok(true) if away && (source_gone(&e) || e.is::<Listing>()) => e.context("job_lost"),
        Ok(true) => e,
        // The helper answers, and the game's files are not there any more.
        Ok(false) => e.context("job_lost"),
        Err(m)
            if m.downcast_ref::<ps5upload_core::mgmt::MgmtError>()
                .is_some() =>
        {
            e.context("job_lost")
        }
        Err(_) => e.context("console_gone"),
    }
}

/// Listing this folder of the console's failed.
#[derive(Debug)]
struct Listing(String);

impl std::fmt::Display for Listing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "dump_io_failed: listing {}", self.0)
    }
}

/// When the console was started (its clock, Unix seconds); `None` when it does not say.
fn boot_time(addr: &str) -> Option<u64> {
    let p = ps5upload_core::hw::hw_power(addr).ok()?;
    (p.boot_time_sec > 0).then_some(p.boot_time_sec)
}

/// Whether the console was started again between two [`boot_time`]s. The time moves a little when the
/// console sets its clock; a start takes longer than that.
fn started_again(before: Option<u64>, now: Option<u64>) -> bool {
    matches!((before, now), (Some(b), Some(n)) if n > b.saturating_add(20))
}

/// Start the game if its files are not mounted, and wait until they are.
fn ensure_running(addr: &str, title_id: &str) -> anyhow::Result<()> {
    let mount = mount_path(title_id);
    let mounted = || ps5upload_core::fs_ops::fs_stat(addr, &mount).is_ok_and(|s| s.kind == "dir");
    if mounted() {
        return Ok(());
    }
    crate::log_info!("app_dump: {title_id} not running; starting it");
    // A launch reports failure now and then and the game starts anyway (and the reverse): the
    // mount is what counts, and one more try is made if it does not come.
    let _ = ps5upload_core::fs_ops::app_launch(addr, title_id);
    let t0 = Instant::now();
    let mut relaunched = false;
    while t0.elapsed() < MOUNT_WAIT {
        std::thread::sleep(Duration::from_secs(2));
        if mounted() {
            std::thread::sleep(SETTLE);
            return Ok(());
        }
        if !relaunched && t0.elapsed() > RELAUNCH_AFTER {
            relaunched = true;
            let _ = ps5upload_core::fs_ops::app_launch(addr, title_id);
        }
    }
    anyhow::bail!("dump_not_running: the game did not start, so its files could not be read")
}

pub async fn dump(Json(mut req): Json<DumpReq>) -> Response {
    let Some(addr) = required_console_addr(req.addr.take()) else {
        return missing_console_addr();
    };
    // Counted busy from here: a stop or removal of the helper running now refuses this.
    let Some(busy) = helper_stop::try_enter(&addr) else {
        return helper_stop::stopping_refusal();
    };
    if !valid_title_id(&req.title_id) {
        return json_err(StatusCode::BAD_REQUEST, "dump_bad_title_id").into_response();
    }
    if let Some(local) = req.to_computer.clone().filter(|l| !l.trim().is_empty()) {
        return to_computer::dump(addr, busy, req, local).await;
    }
    if !req.dest.starts_with('/') || req.dest.contains("..") {
        return json_err(StatusCode::BAD_REQUEST, "dump_bad_dest").into_response();
    }
    crate::folder_sizes::changed(&addr, &[&req.dest]);
    let kept = crate::app_dump_runs::begin(&addr, &req);
    let mut x = ps5upload_core::fs_ops::AppDumpRequest {
        title_id: req.title_id.clone(),
        dest: req.dest,
        decrypt: req.decrypt,
        fself: req.fself && req.decrypt,
        dlc: req.dlc,
        lite: false,
    };
    let op_id = req.op_id;
    let started = Instant::now();
    crate::log_info!(
        "app_dump: addr={addr} title={} dest={} decrypt={} fself={} dlc={} op_id={op_id}",
        x.title_id,
        x.dest,
        x.decrypt,
        x.fself,
        x.dlc
    );
    let title = x.title_id.clone();
    match tokio::task::spawn_blocking(move || {
        // Marks the console busy for the job: a helper stop is refused meanwhile.
        let _busy = busy;
        let wanted = x.decrypt;
        x.decrypt = decrypt_allowed(&addr, wanted);
        x.fself &= x.decrypt;
        // Kept in here: nobody may be waiting for the answer any more (#1456).
        if let Err(e) = ensure_running(&addr, &x.title_id) {
            return kept.end(Err(e));
        }
        // It was mounted a moment ago: a refusal now means the game closed (some apps exit
        // on their own) rather than that it never started.
        let outcome = ps5upload_core::fs_ops::app_dump(&addr, &x, op_id, DUMP_DEADLINE)
            .map_err(|e| {
                if format!("{e:#}").contains("dump_not_running") {
                    anyhow::anyhow!(
                        "dump_game_closed: the game closed before its files were copied"
                    )
                } else {
                    e
                }
            })
            .map(|mut done| {
                note_decrypt_left_out(&mut done, wanted, x.decrypt);
                done
            });
        kept.end(outcome)
    })
    .await
    .map_err(anyhow::Error::from)
    .and_then(|r| r)
    {
        Ok(done) => {
            crate::log_info!(
                "app_dump ok: {title} -> {} ({} files, {} bytes, {} decrypted, {} failed) in {} s",
                done.path,
                done.files,
                done.bytes,
                done.decrypted,
                done.decrypt_failed,
                started.elapsed().as_secs()
            );
            let mut v = serde_json::to_value(&done).unwrap_or_default();
            if let Some(o) = v.as_object_mut() {
                o.insert("ok".into(), true.into());
            }
            Json(v).into_response()
        }
        Err(e) if e.to_string() == "cancelled" => {
            json_err(StatusCode::CONFLICT, "cancelled").into_response()
        }
        Err(e) => {
            crate::log_warn!("app_dump failed: {title}: {e:#}");
            json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response()
        }
    }
}

mod to_computer {
    //! The dump to a folder on the computer (#1263): see the module notes.

    use std::cell::Cell;
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::{Duration, Instant};

    use axum::http::StatusCode;
    use axum::response::{IntoResponse, Response};
    use axum::Json;
    use ps5upload_core::download::DownloadKind;

    use super::{ensure_running, mount_path, DumpReq, DUMP_DEADLINE};
    use crate::json_err;

    /// Where the light dump is made on the console. Removed before and after every dump.
    pub(super) const STAGE: &str = "/data/ps5upload/dump-stage";

    /// The lock of `addr`'s [`STAGE`]: a second dump (another device, a retry) deleted the folder
    /// under the one still copying it.
    fn stage_lock(addr: &str) -> Arc<Mutex<()>> {
        static M: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
        M.get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(crate::install::console_id(addr))
            .or_default()
            .clone()
    }

    /// The helper's own op id for the light dump: the client's id is the engine's operation.
    fn helper_op(op_id: u64) -> u64 {
        op_id ^ (1 << 53)
    }

    /// The working folder on the computer, beside the dump, removed at the end.
    pub(super) fn work_dir(local: &Path, title_id: &str) -> PathBuf {
        local.join(format!(".{title_id}-app.ps5upload-dump"))
    }

    pub(super) async fn dump(
        addr: String,
        busy: crate::helper_stop::BusyGuard,
        req: DumpReq,
        local: String,
    ) -> Response {
        if req.title_id.starts_with("CUSA") {
            return json_err(StatusCode::BAD_REQUEST, "dump_lite_ps5_only").into_response();
        }
        let local = PathBuf::from(local.trim());
        if !local.is_absolute() {
            return json_err(StatusCode::BAD_REQUEST, "dump_bad_dest").into_response();
        }
        let title = req.title_id.clone();
        let op_id = req.op_id;
        crate::log_info!(
            "app_dump to the computer: addr={addr} title={title} folder={} decrypt={} fself={} dlc={} op_id={op_id}",
            local.display(),
            req.decrypt,
            req.fself && req.decrypt,
            req.dlc
        );
        let started = Instant::now();
        let kept = crate::app_dump_runs::begin(&addr, &req);
        let r = tokio::task::spawn_blocking(move || {
            let _busy = busy;
            // One at a time per console: they share the stage folder there, which each removes.
            let stage = stage_lock(&addr);
            let _stage = match stage.try_lock() {
                Ok(g) => g,
                Err(std::sync::TryLockError::Poisoned(e)) => e.into_inner(),
                Err(std::sync::TryLockError::WouldBlock) => {
                    return kept.end(Err(anyhow::anyhow!("dump_busy")))
                }
            };
            kept.end(run(&addr, &req, &local))
        })
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r);
        match r {
            Ok(done) => {
                crate::log_info!(
                    "app_dump to the computer ok: {title} -> {} ({} files, {} bytes, {} decrypted, {} failed) in {} s",
                    done.path,
                    done.files,
                    done.bytes,
                    done.decrypted,
                    done.decrypt_failed,
                    started.elapsed().as_secs()
                );
                let mut v = serde_json::to_value(&done).unwrap_or_default();
                if let Some(o) = v.as_object_mut() {
                    o.insert("ok".into(), true.into());
                }
                Json(v).into_response()
            }
            Err(e) if e.to_string() == "cancelled" => {
                json_err(StatusCode::CONFLICT, "cancelled").into_response()
            }
            Err(e) => {
                crate::log_warn!("app_dump to the computer failed: {title}: {e:#}");
                json_err(StatusCode::BAD_GATEWAY, format!("{e:#}")).into_response()
            }
        }
    }

    pub(super) fn run(
        addr: &str,
        req: &DumpReq,
        local: &Path,
    ) -> anyhow::Result<ps5upload_core::fs_ops::AppDumpResult> {
        let id = &req.title_id;
        let out = local.join(format!("{id}-app"));
        if std::fs::symlink_metadata(&out).is_ok() {
            anyhow::bail!("dump_exists: {} is already there", out.display());
        }
        std::fs::create_dir_all(local)
            .map_err(|e| anyhow::anyhow!("dump_io_failed: {}: {e}", local.display()))?;
        let op = ps5upload_ava1::copy::register_engine_op(
            req.op_id,
            "app_dump",
            &mount_path(id),
            &out.to_string_lossy(),
        )?;
        let work = work_dir(local, id);
        // Until this try has looked at what an earlier one left, that is not its to delete: a game
        // that does not start would throw away hours of copying.
        let opened = Cell::new(false);
        let dropped = Arc::new(AtomicBool::new(false));
        let outcome = (|| {
            ensure_running(addr, id)?;
            let boot = super::boot_time(addr);
            if op.cancelled() {
                anyhow::bail!("cancelled");
            }
            // A staging folder left by an earlier dump would make the helper answer dump_exists.
            let _ = ps5upload_core::fs_ops::fs_delete(addr, STAGE);
            let lite = light_dump(addr, req, &op)?;
            let total = lite.source_bytes + lite.bytes;
            // What an earlier try of this dump left, when the console went away in the middle.
            let what = Going::what(id, &lite);
            opened.set(true);
            let mut going = Going::open(&work, &what);
            if !going.still_the_same(&work.join("m"), &mut |p| source_of(addr, p)) {
                crate::log_info!(
                    "app_dump: {id} changed since the dump was cut off: from the start"
                );
                remove_tree(&work);
                going = Going::open(&work, &what);
            }
            let going = std::cell::RefCell::new(going);
            remove_tree(&work.join("s"));
            check_room(local, total.saturating_sub(on_disk(&work.join("m"))))?;
            sweep_left(local, &work);
            let mut got = 0u64;
            // What is made on the console first: it says which files of the mounted game are not on
            // this console (`staged`). Then the mounted game without them, and the first over it.
            let mut fetch = |src: &str, staged: &str| -> anyhow::Result<()> {
                let (made, mounted) = (work.join("s"), work.join("m"));
                copy_around(
                    &format!("{STAGE}/{staged}"),
                    &made,
                    &[],
                    &mut |_| Ok(Vec::new()),
                    &mut |s, into, kind| {
                        download(addr, s, into, kind, false, &op, &dropped, &mut got, total)
                    },
                )?;
                let missing = missing_files(&made.join(staged))?;
                copy_around(
                    src,
                    &mounted,
                    &missing,
                    &mut |dir| {
                        list_folder(addr, dir).inspect_err(|e| {
                            // Not a refusal: the console did not answer.
                            if !e.is::<ps5upload_core::mgmt::MgmtError>() {
                                dropped.store(true, Ordering::Relaxed);
                            }
                        })
                    },
                    &mut |s, into, kind| {
                        let landed = into.join(s.rsplit('/').next().unwrap_or(s));
                        if going.borrow().has(s) && landed.exists() {
                            got += count_tree_or_file(&landed);
                            op.progress(got, total);
                            return Ok(());
                        }
                        download(addr, s, into, kind, true, &op, &dropped, &mut got, total)?;
                        going.borrow_mut().done(s);
                        Ok(())
                    },
                )
            };
            // The game's folder goes with the game, its DLC's as well: asked for either.
            let why = |e: anyhow::Error| {
                if op.cancelled() {
                    return e;
                }
                let now = ps5upload_core::fs_ops::fs_stat(addr, &mount_path(id));
                let away = dropped.load(Ordering::Relaxed)
                    || now.is_ok() && super::started_again(boot, super::boot_time(addr));
                super::why_it_ended(e, away, now.map(|s| s.kind == "dir"))
            };
            fetch(&mount_path(id), &format!("{id}-app")).map_err(why)?;
            let game = work.join("m").join(format!("{id}-app0"));
            let mut dlc = Vec::new();
            for name in &lite.dlc {
                if std::fs::symlink_metadata(local.join(name)).is_ok() {
                    crate::log_info!(
                        "app_dump: {name} is already in {}; that DLC is not dumped again",
                        local.display()
                    );
                    continue;
                }
                fetch(&format!("/mnt/sandbox/pfsmnt/{name}"), name).map_err(why)?;
                dlc.push(name.clone());
            }
            // Only now, with everything here: until then a try that goes on compares what arrived
            // with the console's own files.
            overlay(&work.join("s").join(format!("{id}-app")), &game)?;
            for name in &dlc {
                overlay(&work.join("s").join(name), &work.join("m").join(name))?;
            }
            // In place: the game, then its DLC beside it.
            std::fs::rename(&game, &out)
                .map_err(|e| anyhow::anyhow!("dump_io_failed: {}: {e}", out.display()))?;
            // A DLC that cannot be moved beside the game stays where it was downloaded (the work
            // folder is then kept), never deleted while the result lists it.
            for name in &dlc {
                std::fs::rename(work.join("m").join(name), local.join(name)).map_err(|e| {
                    anyhow::anyhow!(
                        "dump_io_failed: {}: {e} ({KEPT_IN} {})",
                        local.join(name).display(),
                        work.join("m").display()
                    )
                })?;
            }
            let (files, bytes) = count_tree(&out);
            let done = ps5upload_core::fs_ops::AppDumpResult {
                path: out.to_string_lossy().into_owned(),
                files,
                bytes,
                decrypted: lite.decrypted,
                decrypt_failed: lite.decrypt_failed,
                decrypt_skipped: lite.decrypt_skipped.clone(),
                dlc,
                fw: lite.fw.clone(),
                source_bytes: 0,
                missing: lite.missing,
                missing_bytes: lite.missing_bytes,
            };
            write_info(&out, id, &done);
            Ok(done)
        })();
        // Off, away or restarted: the same dump into the same folder goes on from here. So it does
        // after a try that ended before it got to what is there.
        let went =
            matches!(&outcome, Err(e) if !op.cancelled() && (!opened.get() || console_went(e)));
        let outcome = if went && on_disk(&work.join("m")) > 0 {
            outcome.map_err(|e| e.context(format!("dump_kept[{}]", work.display())))
        } else {
            if !matches!(&outcome, Err(e) if e.to_string().contains(KEPT_IN)) {
                remove_tree(&work);
            }
            outcome
        };
        let _ = ps5upload_core::fs_ops::fs_delete(addr, STAGE);
        outcome
    }

    /// The light dump on the console, stopped with the engine's operation.
    fn light_dump(
        addr: &str,
        req: &DumpReq,
        op: &ps5upload_ava1::copy::EngineOp,
    ) -> anyhow::Result<ps5upload_core::fs_ops::AppDumpResult> {
        let firmware = crate::game_doctor::console_firmware(addr);
        let decrypt =
            super::decrypt_allowed(addr, req.decrypt) && super::may_decrypt_to_computer(firmware);
        if req.decrypt
            && !decrypt
            && firmware.is_some_and(|f| f >= ps5upload_fpkg::package_limit::Firmware::new(14, 0))
        {
            crate::log_warn!("app_dump: {addr}: computer-direct dumps stay plain on 14.xx because the GPU companion closes the game");
        }
        let x = ps5upload_core::fs_ops::AppDumpRequest {
            title_id: req.title_id.clone(),
            dest: STAGE.into(),
            decrypt,
            fself: req.fself && decrypt,
            dlc: req.dlc,
            lite: true,
        };
        let helper = helper_op(req.op_id);
        let stop = Arc::new(AtomicBool::new(false));
        let watcher = {
            let (flag, stop, addr) = (op.cancel_flag(), stop.clone(), addr.to_string());
            std::thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    if flag.load(Ordering::Relaxed) {
                        let _ = ps5upload_core::fs_ops::fs_op_cancel(&addr, helper);
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(300));
                }
            })
        };
        let r = ps5upload_core::fs_ops::app_dump(addr, &x, helper, DUMP_DEADLINE);
        stop.store(true, Ordering::Relaxed);
        let _ = watcher.join();
        let mut r = r.map_err(|e| {
            if format!("{e:#}").contains("dump_not_running") {
                anyhow::anyhow!("dump_game_closed: the game closed before its files were copied")
            } else {
                e
            }
        })?;
        super::note_decrypt_left_out(&mut r, req.decrypt, decrypt);
        if r.source_bytes == 0 {
            // A helper from before the light dump copied the whole game into the staging folder.
            anyhow::bail!(
                "dump_helper_too_old: the PS5's helper is older than this app; send the helper again"
            );
        }
        Ok(r)
    }

    /// The files the helper left out of a dump, as it names them beside what it made (relative to
    /// the mounted folder). Empty when there are none, or the helper is older than the list.
    pub(super) fn missing_files(made: &Path) -> anyhow::Result<Vec<String>> {
        let list = made.join("dump-missing.txt");
        match std::fs::read(&list) {
            Ok(b) => Ok(String::from_utf8_lossy(&b)
                .lines()
                .filter(|l| !l.is_empty())
                .map(str::to_owned)
                .collect()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(e) => Err(anyhow::anyhow!("dump_io_failed: {}: {e}", list.display())),
        }
    }

    /// The entries of a folder: each one's name, and whether it is a folder.
    type Entries = Vec<(String, bool)>;

    /// A folder of the console's.
    fn list_folder(addr: &str, dir: &str) -> anyhow::Result<Entries> {
        let all = crate::disk_usage::list_all(|offset| {
            let l = ps5upload_core::fs_ops::list_dir(
                addr,
                dir,
                ps5upload_core::fs_ops::ListDirOptions { offset, limit: 256 },
            )?;
            Ok((l.entries, l.truncated))
        })
        .map_err(|e| e.context(super::Listing(dir.to_string())))?;
        Ok(all
            .into_iter()
            .filter(|e| e.kind == "dir" || e.kind == "file")
            .map(|e| (e.name, e.kind == "dir"))
            .collect())
    }

    /// The folder `src` copied to `into/<its name>` without the files `missing` names (relative to
    /// `src`): reading one fails, and that ended a dump of 541 GB at 85 % (#1338). A folder with
    /// none of them is copied whole; one that holds some is copied entry by entry.
    pub(super) fn copy_around(
        src: &str,
        into: &Path,
        missing: &[String],
        list: &mut dyn FnMut(&str) -> anyhow::Result<Entries>,
        get: &mut dyn FnMut(&str, &Path, DownloadKind) -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        let made = |dir: &Path| {
            std::fs::create_dir_all(dir)
                .map_err(|e| anyhow::anyhow!("dump_io_failed: {}: {e}", dir.display()))
        };
        made(into)?;
        if missing.is_empty() {
            return get(src, into, DownloadKind::Folder);
        }
        let here = into.join(src.rsplit('/').next().unwrap_or(src));
        made(&here)?;
        for (name, folder) in list(src)? {
            let from = format!("{src}/{name}");
            if folder {
                let inside: Vec<String> = missing
                    .iter()
                    .filter_map(|m| m.strip_prefix(&name)?.strip_prefix('/'))
                    .map(str::to_owned)
                    .collect();
                copy_around(&from, &here, &inside, list, get)?;
            } else if !missing.contains(&name) {
                get(&from, &here, DownloadKind::File)?;
            }
        }
        Ok(())
    }

    /// One folder or file from the console into `into` (as `into/<its name>`), counting toward
    /// `total`.
    #[allow(clippy::too_many_arguments)]
    fn download(
        addr: &str,
        src: &str,
        into: &Path,
        kind: DownloadKind,
        unsafe_read: bool,
        op: &ps5upload_ava1::copy::EngineOp,
        dropped: &Arc<AtomicBool>,
        got: &mut u64,
        total: u64,
    ) -> anyhow::Result<()> {
        let live = Arc::new(ps5upload_core::transfer::LiveNotes::default());
        let counters = ps5upload_ava1::download::Counters {
            dropped: dropped.clone(),
            live: Some(live.clone()),
            ..Default::default()
        };
        let bytes = counters.bytes.clone();
        let base = *got;
        let stop = AtomicBool::new(false);
        std::thread::scope(|s| {
            let told = s.spawn(|| {
                while !stop.load(Ordering::Relaxed) {
                    op.progress(base + bytes.load(Ordering::Relaxed), total);
                    op.saving(live.saving_now());
                    std::thread::park_timeout(Duration::from_millis(500));
                }
            });
            // The mounted game is what takes hours: kept when the console goes away.
            let get = if unsafe_read {
                ps5upload_ava1::download::to_local_kept
            } else {
                ps5upload_ava1::download::to_local
            };
            let r = get(
                addr,
                src,
                kind,
                into,
                unsafe_read,
                *uuid::Uuid::new_v4().as_bytes(),
                &counters,
                Some(op.cancel_flag()),
            );
            stop.store(true, Ordering::Relaxed);
            op.reading_ended();
            // At once, not at its next look: thousands of small files come one by one here.
            told.thread().unpark();
            let _ = told.join();
            op.saving(None);
            match r {
                Ok(n) => {
                    *got = base + n;
                    op.progress(*got, total);
                    op.reading_ended();
                    Ok(())
                }
                Err(_) if op.cancelled() => Err(anyhow::anyhow!("cancelled")),
                Err(e) => Err(e.context(format!("dump_io_failed: copying {src}"))),
            }
        })
    }

    /// Refused before anything is copied when the computer's drive has no room.
    fn check_room(local: &Path, need: u64) -> anyhow::Result<()> {
        // The same margin the helper keeps.
        const MARGIN: u64 = 64 * 1024 * 1024;
        if let Some(free) = ps5upload_fpkg::build::free_bytes(local) {
            if free < need + MARGIN {
                anyhow::bail!(
                    "dump_no_space: the game needs {} MiB, {} has {} MiB free",
                    (need + MARGIN) >> 20,
                    local.display(),
                    free >> 20
                );
            }
        }
        Ok(())
    }

    /// Every file under `src` moved over the same place under `dst` (replacing it): the light
    /// dump laid over the game. Both in the working folder (one drive), so these are renames.
    pub(super) fn overlay(src: &Path, dst: &Path) -> anyhow::Result<()> {
        let Ok(rd) = std::fs::read_dir(src) else {
            return Ok(()); // nothing made on the console for this one
        };
        std::fs::create_dir_all(dst)
            .map_err(|e| anyhow::anyhow!("dump_io_failed: {}: {e}", dst.display()))?;
        for e in rd.flatten() {
            let (from, to) = (e.path(), dst.join(e.file_name()));
            let ft = e
                .file_type()
                .map_err(|e| anyhow::anyhow!("dump_io_failed: {}: {e}", from.display()))?;
            if ft.is_dir() {
                if std::fs::symlink_metadata(&to).is_ok_and(|m| !m.is_dir()) {
                    let _ = std::fs::remove_file(&to);
                }
                overlay(&from, &to)?;
            } else {
                if std::fs::symlink_metadata(&to).is_ok_and(|m| m.is_dir()) {
                    let _ = std::fs::remove_dir_all(&to);
                }
                std::fs::rename(&from, &to)
                    .map_err(|e| anyhow::anyhow!("dump_io_failed: {}: {e}", to.display()))?;
            }
        }
        Ok(())
    }

    /// Files and bytes under `dir`.
    pub(super) fn count_tree(dir: &Path) -> (u64, u64) {
        let mut n = (0, 0);
        if let Ok(rd) = std::fs::read_dir(dir) {
            for e in rd.flatten() {
                match e.file_type() {
                    Ok(t) if t.is_dir() => {
                        let (f, b) = count_tree(&e.path());
                        n = (n.0 + f, n.1 + b);
                    }
                    Ok(t) if t.is_file() => {
                        n.0 += 1;
                        n.1 += e.metadata().map(|m| m.len()).unwrap_or(0);
                    }
                    _ => {}
                }
            }
        }
        n
    }

    /// The dump's dump-info.json, as a dump on a drive has it (the light dump's own one counted
    /// only what was made on the console).
    pub(super) fn write_info(
        out: &Path,
        title_id: &str,
        r: &ps5upload_core::fs_ops::AppDumpResult,
    ) {
        let finished = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let mut v = serde_json::to_value(r).unwrap_or_default();
        if let Some(o) = v.as_object_mut() {
            o.insert("title_id".into(), title_id.into());
            o.insert("finished".into(), finished.into());
        }
        let mut body = serde_json::to_vec(&v).unwrap_or_default();
        body.push(b'\n');
        if let Err(e) = std::fs::write(out.join("dump-info.json"), body) {
            crate::log_warn!(
                "app_dump: could not write dump-info.json in {}: {e}",
                out.display()
            );
        }
    }

    /// How long what a cut-off dump left waits for the next try, as for any download.
    const LEFT_FOR: Duration = Duration::from_secs(7 * 24 * 3600);
    const GOING: &str = "going-on.json";

    /// The outcome of [`super::why_it_ended`]: the console went away, nothing is wrong here.
    pub(super) fn console_went(e: &anyhow::Error) -> bool {
        e.chain()
            .any(|c| matches!(c.to_string().as_str(), "job_lost" | "console_gone"))
    }

    /// What of a dump has arrived whole, kept in its working folder.
    #[derive(Debug, Default, serde::Serialize, serde::Deserialize)]
    pub(super) struct Going {
        /// The game as it was then: another version's files are not mixed with these.
        what: String,
        done: Vec<String>,
        #[serde(skip)]
        file: PathBuf,
    }

    impl Going {
        fn what(id: &str, lite: &ps5upload_core::fs_ops::AppDumpResult) -> String {
            format!(
                "{id} {} {} {}",
                lite.source_bytes, lite.missing, lite.missing_bytes
            )
        }

        /// The working folder of a dump of `what`: the one an earlier try left, else a new one.
        pub(super) fn open(work: &Path, what: &str) -> Self {
            let file = work.join(GOING);
            let kept = std::fs::read(&file)
                .ok()
                .and_then(|b| serde_json::from_slice::<Going>(&b).ok())
                .filter(|g| g.what == what);
            if kept.is_none() {
                remove_tree(work);
            }
            let mut g = kept.unwrap_or_default();
            g.what = what.to_string();
            g.file = file;
            let _ = std::fs::create_dir_all(work);
            g.write();
            g
        }

        /// Whether everything that arrived is still what the console has, by each file's size and
        /// date: a game built anew under the same version, with files of the same sizes, would be
        /// mixed with the old one. What can't be looked at counts as changed. `landed` is the folder
        /// the console's sources were copied into, `source` lists one of them.
        pub(super) fn still_the_same(&self, landed: &Path, source: &mut SourceOf) -> bool {
            self.done.iter().all(|src| {
                let Some((_, name)) = src.split_once("/mnt/sandbox/pfsmnt/") else {
                    return false;
                };
                same_as_source(src, &landed.join(name), source)
            })
        }

        pub(super) fn has(&self, src: &str) -> bool {
            self.done.iter().any(|d| d == src)
        }

        pub(super) fn done(&mut self, src: &str) {
            self.done.push(src.to_string());
            self.write();
        }

        /// Not written down: the next try gets those files again, nothing worse.
        fn write(&self) {
            let part = self.file.with_extension("tmp");
            let ok = serde_json::to_vec(self)
                .map_err(std::io::Error::other)
                .and_then(|b| std::fs::write(&part, b))
                .and_then(|()| std::fs::rename(&part, &self.file));
            if let Err(e) = ok {
                crate::log_warn!("app_dump: could not write {}: {e}", self.file.display());
            }
        }
    }

    /// One of the console's files or folders, as a listing shows it.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub(super) enum Source {
        /// Its size, and its date in Unix seconds.
        File(u64, i64),
        /// The names in it.
        Folder(Vec<String>),
    }
    type SourceOf<'a> = dyn FnMut(&str) -> anyhow::Result<Source> + 'a;

    fn source_of(addr: &str, path: &str) -> anyhow::Result<Source> {
        let s = ps5upload_core::fs_ops::fs_stat(addr, path)?;
        if s.kind != "dir" {
            return Ok(Source::File(s.size, s.mtime as i64));
        }
        Ok(Source::Folder(
            list_folder(addr, path)?.into_iter().map(|e| e.0).collect(),
        ))
    }

    fn same_as_source(src: &str, here: &Path, source: &mut SourceOf) -> bool {
        let Ok(m) = std::fs::metadata(here) else {
            return false;
        };
        match source(src) {
            Ok(Source::File(size, date)) => {
                let mine = m
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map_or(-1, |d| d.as_secs() as i64);
                // A FAT drive keeps even seconds only.
                m.is_file() && m.len() == size && (mine - date).abs() <= 2
            }
            Ok(Source::Folder(names)) => {
                let count = std::fs::read_dir(here).map_or(0, |d| d.count());
                m.is_dir()
                    && count == names.len()
                    && names
                        .iter()
                        .all(|n| same_as_source(&format!("{src}/{n}"), &here.join(n), source))
            }
            Err(_) => false,
        }
    }

    /// The bytes `p` holds, a folder or a file.
    fn count_tree_or_file(p: &Path) -> u64 {
        match std::fs::metadata(p) {
            Ok(m) if m.is_file() => m.len(),
            _ => count_tree(p).1,
        }
    }

    /// The room the files under `p` take on the drive. A file that is still arriving has its whole
    /// length at once, and on most drives only the part that arrived takes room.
    pub(super) fn on_disk(p: &Path) -> u64 {
        let Ok(rd) = std::fs::read_dir(p) else {
            return 0;
        };
        rd.flatten()
            .filter_map(|e| Some((e.path(), e.metadata().ok()?)))
            .map(|(p, m)| {
                if m.is_dir() {
                    return on_disk(&p);
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    m.blocks() * 512
                }
                #[cfg(not(unix))]
                m.len()
            })
            .sum()
    }

    /// Deletes the working folders in `local` that dumps left there and nobody came back for.
    pub(super) fn sweep_left(local: &Path, mine: &Path) {
        for e in std::fs::read_dir(local).into_iter().flatten().flatten() {
            let (p, name) = (e.path(), e.file_name());
            let name = name.to_string_lossy();
            let ours = name.starts_with('.') && name.ends_with("-app.ps5upload-dump");
            let old = std::fs::metadata(p.join(GOING))
                .and_then(|m| m.modified())
                .is_ok_and(|t| t.elapsed().is_ok_and(|age| age > LEFT_FOR));
            if ours && old && p != mine {
                crate::log_info!("app_dump: nobody came back for {}: deleted", p.display());
                remove_tree(&p);
            }
        }
    }

    /// Says in an error that what was downloaded is kept (and where), so the work folder stays.
    const KEPT_IN: &str = "the downloaded copy is kept in";

    fn remove_tree(p: &Path) {
        if std::fs::symlink_metadata(p).is_ok() {
            let _ = std::fs::remove_dir_all(p);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// #1263: the light dump goes over the game (replacing what both have), folders are merged,
    /// and the result is counted and described as a dump on a drive.
    #[test]
    fn the_light_dump_is_laid_over_the_game() {
        let d = std::env::temp_dir().join(format!("p5u-dump-overlay-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let (game, light) = (d.join("game"), d.join("light"));
        for (p, b) in [
            ("eboot.bin", "ENCRYPTED"),
            ("sce_sys/param.json", "GAME"),
            ("data/big.dat", "0123456789"),
            ("sce_module/libc.prx", "ENC"),
        ] {
            let f = game.join(p);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, b).unwrap();
        }
        for (p, b) in [
            ("eboot.bin", "ELF-decrypted"),
            ("sce_sys/icon0.png", "APPMETA"),
            ("sce_sys/trophy2/trophy00.ucp", "TROPHY"),
            ("decrypted/eboot.bin", "ELF"),
        ] {
            let f = light.join(p);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, b).unwrap();
        }
        to_computer::overlay(&light, &game).unwrap();
        let read = |p: &str| std::fs::read_to_string(game.join(p)).unwrap();
        assert_eq!(read("eboot.bin"), "ELF-decrypted");
        assert_eq!(read("sce_sys/param.json"), "GAME");
        assert_eq!(read("sce_sys/icon0.png"), "APPMETA");
        assert_eq!(read("sce_sys/trophy2/trophy00.ucp"), "TROPHY");
        assert_eq!(read("data/big.dat"), "0123456789");
        assert_eq!(read("sce_module/libc.prx"), "ENC");
        assert_eq!(read("decrypted/eboot.bin"), "ELF");
        // Nothing made on the console (a DLC with no package entries): nothing to do.
        to_computer::overlay(&d.join("missing"), &game).unwrap();

        let r = ps5upload_core::fs_ops::AppDumpResult {
            path: game.to_string_lossy().into_owned(),
            files: 7,
            bytes: 9,
            decrypted: 1,
            ..Default::default()
        };
        to_computer::write_info(&game, "PPSA01234", &r);
        let info: serde_json::Value =
            serde_json::from_slice(&std::fs::read(game.join("dump-info.json")).unwrap()).unwrap();
        assert_eq!(info["title_id"], "PPSA01234");
        assert_eq!(info["decrypted"], 1);
        assert!(info["finished"].as_u64().unwrap() > 0);
        assert!(info.get("source_bytes").is_none());
        let (files, _) = to_computer::count_tree(&game);
        assert_eq!(files, 8);
        assert_eq!(
            to_computer::work_dir(&d, "PPSA01234"),
            d.join(".PPSA01234-app.ps5upload-dump")
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    /// #1338: a file whose data is not on the console is never asked for; folders without one are
    /// still copied whole.
    #[test]
    fn a_dump_copies_around_files_that_are_not_on_the_console() {
        let d = std::env::temp_dir().join(format!("p5u-dump-around-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let made = d.join("s/PPSA01234-app");
        std::fs::create_dir_all(&made).unwrap();
        assert!(to_computer::missing_files(&made).unwrap().is_empty());
        std::fs::write(
            made.join("dump-missing.txt"),
            "pack/core_bvh8/core_bvh8.rpf\npack/x.rpf\n",
        )
        .unwrap();
        let missing = to_computer::missing_files(&made).unwrap();
        let run = |missing: &[String]| {
            let mut got = Vec::new();
            to_computer::copy_around(
                "/m/G-app0",
                &d.join("m"),
                missing,
                &mut |dir| {
                    let l: &[(&str, bool)] = match dir {
                        "/m/G-app0" => &[("eboot.bin", false), ("pack", true), ("packs", true)],
                        "/m/G-app0/pack" => &[
                            ("core_bvh4", true),
                            ("core_bvh8", true),
                            ("x.rpf", false),
                            ("y.rpf", false),
                        ],
                        "/m/G-app0/pack/core_bvh8" => &[("core_bvh8.rpf", false)],
                        other => panic!("{other} is not to be listed"),
                    };
                    Ok(l.iter().map(|(n, f)| (n.to_string(), *f)).collect())
                },
                &mut |src, into, kind| {
                    let into = into
                        .strip_prefix(&d)
                        .unwrap()
                        .to_string_lossy()
                        .replace('\\', "/");
                    got.push(format!(
                        "{src} {into} {}",
                        kind == ps5upload_core::download::DownloadKind::Folder
                    ));
                    Ok(())
                },
            )
            .unwrap();
            got
        };
        assert_eq!(
            run(&missing),
            [
                "/m/G-app0/eboot.bin m/G-app0 false",
                "/m/G-app0/pack/core_bvh4 m/G-app0/pack true",
                "/m/G-app0/pack/y.rpf m/G-app0/pack false",
                "/m/G-app0/packs m/G-app0 true",
            ]
        );
        assert!(d.join("m/G-app0/pack/core_bvh8").is_dir());
        assert_eq!(run(&[]), ["/m/G-app0 m true"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn decrypting_uses_exact_14xx_gpu_versions_and_unknown_ones_stay_plain() {
        use ps5upload_fpkg::package_limit::Firmware;
        for (major, minor, may) in [
            (5, 10, true),
            (13, 60, true),
            (14, 0, true),
            (14, 10, true),
            (14, 20, true),
            (14, 22, true),
            (14, 23, true),
            (14, 40, true),
            (14, 1, false),
            (14, 42, false),
            (14, 50, false),
            (15, 0, false),
        ] {
            assert_eq!(
                may_decrypt_on(Some(Firmware::new(major, minor))),
                may,
                "{major}.{minor}"
            );
        }
        assert!(!may_decrypt_on(None));
        let fw = |major, minor| Some(Firmware::new(major, minor));
        assert!(may_decrypt_with_capability(fw(13, 60), false));
        assert!(may_decrypt_with_capability(fw(14, 0), true));
        assert!(may_decrypt_with_capability(fw(14, 40), true));
        assert!(!may_decrypt_with_capability(fw(14, 0), false));
        assert!(!may_decrypt_with_capability(fw(14, 42), true));
        assert!(!may_decrypt_with_capability(None, true));
        assert!(may_decrypt_to_computer(fw(13, 60)));
        assert!(!may_decrypt_to_computer(fw(14, 0)));
        assert!(status_flag(Some(&serde_json::json!(1))));
        assert!(status_flag(Some(&serde_json::json!(true))));
        assert!(!status_flag(Some(&serde_json::json!(0))));
        assert!(!status_flag(Some(&serde_json::json!("yes"))));
        assert!(!status_flag(None));

        let result = |skipped: &str| ps5upload_core::fs_ops::AppDumpResult {
            decrypt_skipped: skipped.into(),
            ..Default::default()
        };
        for (skipped, wanted, allowed, says) in [
            ("", true, false, "dump_decrypt_unsupported_fw"),
            ("", true, true, ""),
            ("", false, false, ""),
            ("said by the helper", true, false, "said by the helper"),
        ] {
            let mut done = result(skipped);
            note_decrypt_left_out(&mut done, wanted, allowed);
            assert_eq!(done.decrypt_skipped, says);
        }
    }

    /// A dump that was cut off goes on: what arrived whole is not fetched again, another version of
    /// the game starts anew, and what nobody came back for goes after a week.
    #[test]
    fn a_dump_goes_on_with_what_arrived() {
        use to_computer::{console_went, on_disk, sweep_left, work_dir, Going};
        let d = std::env::temp_dir().join(format!("p5u-dump-going-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let work = work_dir(&d, "PPSA01234");
        let mut g = Going::open(&work, "PPSA01234 100 0 0");
        assert!(!g.has("/m/data"));
        std::fs::create_dir_all(work.join("m")).unwrap();
        std::fs::write(work.join("m/big"), vec![1u8; 20_000]).unwrap();
        g.done("/m/data");
        assert!(on_disk(&work.join("m")) >= 20_000);

        let g = Going::open(&work, "PPSA01234 100 0 0");
        assert!(g.has("/m/data") && !g.has("/m/other"));
        assert!(work.join("m/big").exists());
        // Another dump there leaves a fresh one alone.
        sweep_left(&d, &work_dir(&d, "PPSA09999"));
        assert!(work.exists());

        let g = Going::open(&work, "PPSA01234 101 0 0");
        assert!(!g.has("/m/data") && !work.join("m/big").exists());

        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(8 * 24 * 3600);
        std::fs::File::options()
            .write(true)
            .open(work.join("going-on.json"))
            .unwrap()
            .set_modified(old)
            .unwrap();
        sweep_left(&d, &work);
        assert!(work.exists(), "the one in use stays");
        sweep_left(&d, &work_dir(&d, "PPSA09999"));
        assert!(!work.exists());

        let e = || anyhow::anyhow!("dump_io_failed: x");
        assert!(console_went(&e().context("console_gone").context("more")));
        assert!(!console_went(&e()));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// A game built anew under the same version, its files as large as before: not one old file may
    /// stay (found by Emutron).
    #[test]
    fn a_dump_does_not_go_on_with_another_build_of_the_game() {
        use to_computer::{work_dir, Going, Source};
        let d = std::env::temp_dir().join(format!("p5u-dump-same-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let work = work_dir(&d, "PPSA01234");
        let mut g = Going::open(&work, "x");
        let root = "/mnt/sandbox/pfsmnt/PPSA01234-app0";
        let m = work.join("m");
        let data = m.join("PPSA01234-app0/data");
        std::fs::create_dir_all(data.join("sub")).unwrap();
        let put = |p: &std::path::Path, bytes: &[u8], date: u64| {
            std::fs::write(p, bytes).unwrap();
            let t = std::time::UNIX_EPOCH + std::time::Duration::from_secs(date);
            let f = std::fs::File::options().write(true).open(p).unwrap();
            f.set_modified(t).unwrap();
        };
        put(&data.join("a.bin"), b"1234", 1_700_000_000);
        put(&data.join("sub/b.bin"), b"56", 1_700_000_100);
        put(&m.join("PPSA01234-app0/eboot.bin"), b"e", 1_700_000_200);
        g.done(&format!("{root}/data"));
        g.done(&format!("{root}/eboot.bin"));
        let console = |b_date: i64, extra: bool| {
            move |p: &str| {
                Ok(match p.strip_prefix(root).unwrap() {
                    "/data" => {
                        let mut names = vec!["a.bin".to_string(), "sub".to_string()];
                        names.extend(extra.then(|| "new.bin".to_string()));
                        Source::Folder(names)
                    }
                    "/data/sub" => Source::Folder(vec!["b.bin".into()]),
                    "/data/a.bin" => Source::File(4, 1_700_000_000),
                    "/data/sub/b.bin" => Source::File(2, b_date),
                    "/eboot.bin" => Source::File(1, 1_700_000_201),
                    other => anyhow::bail!("{other}: No such file"),
                })
            }
        };
        assert!(g.still_the_same(&m, &mut console(1_700_000_100, false)));
        assert!(
            !g.still_the_same(&m, &mut console(1_700_009_999, false)),
            "date"
        );
        assert!(
            !g.still_the_same(&m, &mut console(1_700_000_100, true)),
            "a file more"
        );
        assert!(
            !g.still_the_same(&m, &mut |_| anyhow::bail!("no answer")),
            "not looked at is not the same"
        );
        assert!(Going::open(&work, "new").still_the_same(&m, &mut |_| unreachable!()));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// #1380: the PS5 switched off in the middle and was on again, or still off.
    #[test]
    fn a_console_that_went_off_is_named_not_its_missing_file() {
        let failed = || anyhow::anyhow!("dump_io_failed: copying /x: No such file or directory");
        let refused = ps5upload_core::mgmt::MgmtError {
            label: "FS_STAT".into(),
            status: 1,
            cause: "not_found".into(),
        };
        let says = |m: anyhow::Result<bool>| format!("{:#}", why_it_ended(failed(), false, m));
        assert!(says(Ok(true)).starts_with("dump_io_failed"));
        assert!(says(Ok(false)).starts_with("job_lost: dump_io_failed"));
        assert!(says(Err(refused.into())).starts_with("job_lost: "));
        assert!(says(Err(anyhow::anyhow!("timed out"))).starts_with("console_gone: "));
    }

    /// The PS5 was off and on again, and the game is open again by the time of the look: what had
    /// arrived is kept whatever the look says. Not after a failure of this computer's own.
    #[test]
    fn a_console_that_was_away_is_named_though_the_game_is_open_again() {
        use ps5upload_ava1::upload::UploadFailure;
        let failed = |reason: &str, detail: &str| {
            anyhow::Error::from(UploadFailure {
                reason: reason.into(),
                detail: detail.into(),
            })
            .context("dump_io_failed: copying /x")
        };
        let gone = || {
            failed(
                "ava1_not_allowed",
                "console refused the transfer (1): /x: No such file or directory",
            )
        };
        let full = || failed("ava1_local_io", "No space left on device (os error 28)");
        let unplugged = || failed("ava1_local_io", "No such file or directory (os error 2)");
        let stalled = || {
            failed(
                "ava1_no_progress",
                "no durable progress for 600s; giving up",
            )
        };
        let listing = || anyhow::anyhow!("not_found").context(Listing("/x".into()));
        let ends = |e, away| why_it_ended(e, away, Ok(true));
        for (e, word) in [
            (gone(), "job_lost: "),
            (listing(), "job_lost: "),
            (stalled(), "console_gone: "),
        ] {
            let e = ends(e, true);
            assert!(to_computer::console_went(&e), "{e:#}");
            assert!(format!("{e:#}").starts_with(word), "{e:#}");
        }
        for e in [
            ends(gone(), false),
            ends(listing(), false),
            ends(full(), true),
            ends(unplugged(), true),
            ends(failed("ava1_refused_5", "/x: Input/output error"), true),
            // The game was closed as well: a full drive is still a full drive.
            why_it_ended(full(), true, Ok(false)),
        ] {
            assert!(!to_computer::console_went(&e), "{e:#}");
        }
        assert_eq!(
            format!("{:#}", listing()),
            "dump_io_failed: listing /x: not_found"
        );

        assert!(started_again(Some(1_000), Some(1_100)));
        assert!(!started_again(Some(1_000), Some(1_003)), "a set clock");
        assert!(!started_again(None, Some(1_100)));
        assert!(!started_again(Some(1_000), None));
    }

    /// A try that ends before it got to what an earlier one left (the game did not start, the helper
    /// refused) leaves that for the next.
    #[test]
    fn a_try_that_fails_early_does_not_delete_what_an_earlier_one_left() {
        use ps5upload_core::mgmt::{self, m};
        struct Refuses;
        impl mgmt::MgmtTransport for Refuses {
            fn call(
                &self,
                _: &str,
                method: mgmt::Method,
                label: &str,
                _: &[u8],
                _: Duration,
            ) -> anyhow::Result<Option<Vec<u8>>> {
                if method.id == m::FS_STAT.id {
                    let dir = r#"{"kind":"dir","size":0,"mtime":0,"mode":0,"dev":0}"#;
                    return Ok(Some(dir.into()));
                }
                Err(mgmt::MgmtError {
                    label: label.into(),
                    status: 1,
                    cause: "no".into(),
                }
                .into())
            }
        }
        let _scoped = mgmt::scoped_transport(std::sync::Arc::new(Refuses));
        let d = std::env::temp_dir().join(format!("p5u-dump-early-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        let work = to_computer::work_dir(&d, "PPSA01234");
        let mut g = to_computer::Going::open(&work, "x");
        std::fs::create_dir_all(work.join("m")).unwrap();
        std::fs::write(work.join("m/big"), vec![1u8; 20_000]).unwrap();
        g.done("/m/big");
        let req: DumpReq = serde_json::from_value(serde_json::json!({
            "title_id": "PPSA01234", "dest": "", "op_id": 991_001,
        }))
        .unwrap();
        let e = to_computer::run("127.0.0.1:1", &req, &d).unwrap_err();
        assert!(format!("{e:#}").starts_with("dump_kept["), "{e:#}");
        assert!(work.join("m/big").exists());
        assert!(to_computer::Going::open(&work, "x").has("/m/big"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn title_ids() {
        assert!(valid_title_id("PPSA01234"));
        assert!(valid_title_id("CUSA00900"));
        assert!(!valid_title_id("PPSA0123"));
        assert!(!valid_title_id("ppsa01234"));
        assert!(!valid_title_id("PPSA0123/"));
        assert_eq!(
            mount_path("PPSA01234"),
            "/mnt/sandbox/pfsmnt/PPSA01234-app0"
        );
    }
}
