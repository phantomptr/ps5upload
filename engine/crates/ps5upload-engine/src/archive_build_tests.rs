//! Image and folder builds read straight from an archive (`archive_tree`): a small game in a
//! `.zip`, a `.7z` (solid and not), a `.rar` (solid, not, and a two-part set), each built and
//! read back from what was written; and the refusals (two games, a truncated archive, a game
//! image inside, a multi-part set's removal).

use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use uuid::Uuid;

use crate::fpkg_api::{exfat_build_handler, folder_build_handler, ExfatBuildReq, FolderBuildReq};
use crate::{AppState, JobState};

type Jobs = Arc<Mutex<std::collections::HashMap<Uuid, JobState>>>;

fn state() -> (AppState, Jobs) {
    let jobs: Jobs = Arc::default();
    let (events_tx, _rx) = tokio::sync::broadcast::channel(16);
    let state = AppState {
        jobs: jobs.clone(),
        default_ps5_addr: "127.0.0.1".to_string(),
        events_tx,
    };
    (state, jobs)
}

fn root(tag: &str) -> PathBuf {
    let r = crate::test_tmp::temp_path(format!("ps5u-archive-build-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&r);
    std::fs::create_dir_all(&r).unwrap();
    r
}

/// A small game: files of many sizes (some over the 64 KiB chunk, one over 1 MiB), in folders.
fn game() -> Vec<(String, Vec<u8>)> {
    let bytes = |seed: usize, n: usize| -> Vec<u8> {
        (0..n)
            .map(|i| (seed * 131 + i * 7 + i / 509) as u8)
            .collect()
    };
    vec![
        (
            "sce_sys/param.json".into(),
            br#"{"titleId":"PPSA01234"}"#.to_vec(),
        ),
        ("eboot.bin".into(), b"eboot".to_vec()),
        ("sce_sys/icon0.png".into(), bytes(1, 3000)),
        ("data/a.bin".into(), bytes(2, 200_000)),
        ("data/b/c.bin".into(), bytes(3, 70_000)),
        ("data/zz.bin".into(), bytes(4, 10)),
        ("Data2/big.bin".into(), bytes(5, 1_300_000)),
        ("data/b/aa.bin".into(), bytes(6, 65)),
    ]
}

/// The game under `prefix` (`""` or `dir/`), with one empty folder and some junk.
fn entries(prefix: &str) -> Vec<(String, Vec<u8>)> {
    let mut out: Vec<(String, Vec<u8>)> = game()
        .into_iter()
        .map(|(p, d)| (format!("{prefix}{p}"), d))
        .collect();
    out.push(("__MACOSX/._junk".into(), b"junk".to_vec()));
    out
}

fn write_zip(path: &Path, files: &[(String, Vec<u8>)], empty_dir: Option<&str>) {
    let mut zw = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
    let opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    for (p, d) in files {
        zw.start_file(p.as_str(), opts).unwrap();
        zw.write_all(d).unwrap();
    }
    if let Some(d) = empty_dir {
        zw.add_directory(d, opts).unwrap();
    }
    zw.finish().unwrap();
}

fn write_7z(path: &Path, files: &[(String, Vec<u8>)], solid: bool) {
    use sevenz_rust2::{ArchiveEntry, ArchiveWriter, SourceReader};
    let mut w = ArchiveWriter::create(path).unwrap();
    if solid {
        let entries: Vec<ArchiveEntry> = files
            .iter()
            .map(|(p, _)| ArchiveEntry::new_file(p))
            .collect();
        let readers: Vec<SourceReader<std::io::Cursor<Vec<u8>>>> = files
            .iter()
            .map(|(_, d)| SourceReader::new(std::io::Cursor::new(d.clone())))
            .collect();
        w.push_archive_entries(entries, readers).unwrap();
    } else {
        for (p, d) in files {
            w.push_archive_entry(ArchiveEntry::new_file(p), Some(d.as_slice()))
                .unwrap();
        }
    }
    w.finish().unwrap();
}

// ── a RAR5 stored writer (no `rar` tool in the toolchain; as ps5upload-ava1's tests do) ──────

fn vint(mut v: u64, out: &mut Vec<u8>) {
    loop {
        let b = (v & 0x7f) as u8;
        v >>= 7;
        if v == 0 {
            out.push(b);
            return;
        }
        out.push(b | 0x80);
    }
}

fn crc32(b: &[u8]) -> u32 {
    let mut c = flate2::Crc::new();
    c.update(b);
    c.sum()
}

fn block(body: &[u8]) -> Vec<u8> {
    let mut hdr = Vec::new();
    vint(body.len() as u64, &mut hdr);
    hdr.extend_from_slice(body);
    let mut out = crc32(&hdr).to_le_bytes().to_vec();
    out.extend_from_slice(&hdr);
    out
}

/// One file header and its data: `part` of `whole`, `flags` the split bits (0x08 continued
/// from the previous volume, 0x10 continued in the next), `solid` for all but the first.
fn rar_file(name: &str, part: &[u8], whole: &[u8], flags: u64, solid: bool) -> Vec<u8> {
    let mut h = Vec::new();
    vint(2, &mut h); // file header
    vint(2 | flags, &mut h); // data area follows
    vint(part.len() as u64, &mut h);
    vint(4, &mut h); // data CRC32 present
    vint(whole.len() as u64, &mut h);
    vint(0o644, &mut h);
    h.extend_from_slice(&crc32(whole).to_le_bytes());
    vint(if solid { 0x40 } else { 0 }, &mut h); // stored; solid bit
    vint(1, &mut h); // unix
    vint(name.len() as u64, &mut h);
    h.extend_from_slice(name.as_bytes());
    let mut out = block(&h);
    out.extend_from_slice(part);
    out
}

fn rar_main(solid: bool, volume: Option<u64>) -> Vec<u8> {
    let mut main = Vec::new();
    vint(1, &mut main);
    vint(0, &mut main);
    let mut flags = if solid { 4 } else { 0 };
    if let Some(n) = volume {
        flags |= 1;
        if n > 0 {
            flags |= 2;
        }
    }
    vint(flags, &mut main);
    if let Some(n) = volume.filter(|&n| n > 0) {
        vint(n, &mut main);
    }
    block(&main)
}

fn rar_end(more: bool) -> Vec<u8> {
    let mut e = Vec::new();
    vint(5, &mut e);
    vint(0, &mut e);
    vint(u64::from(more), &mut e);
    block(&e)
}

fn write_rar(path: &Path, files: &[(String, Vec<u8>)], solid: bool) {
    let mut out = b"Rar!\x1a\x07\x01\x00".to_vec();
    out.extend(rar_main(solid, None));
    for (i, (p, d)) in files.iter().enumerate() {
        out.extend(rar_file(p, d, d, 0, solid && i > 0));
    }
    out.extend(rar_end(false));
    std::fs::write(path, out).unwrap();
}

/// A two-part set `<stem>.part1.rar` + `<stem>.part2.rar`, the file at `split` cut across them.
fn write_rar_parts(dir: &Path, stem: &str, files: &[(String, Vec<u8>)], split: usize) -> PathBuf {
    let sig = b"Rar!\x1a\x07\x01\x00".to_vec();
    let (mut one, mut two) = (sig.clone(), sig);
    one.extend(rar_main(false, Some(0)));
    two.extend(rar_main(false, Some(1)));
    for (i, (p, d)) in files.iter().enumerate() {
        if i < split {
            one.extend(rar_file(p, d, d, 0, false));
        } else if i == split {
            let cut = d.len() / 2;
            one.extend(rar_file(p, &d[..cut], d, 0x10, false));
            two.extend(rar_file(p, &d[cut..], d, 0x08, false));
        } else {
            two.extend(rar_file(p, d, d, 0, false));
        }
    }
    one.extend(rar_end(true));
    two.extend(rar_end(false));
    let first = dir.join(format!("{stem}.part1.rar"));
    std::fs::write(&first, one).unwrap();
    std::fs::write(dir.join(format!("{stem}.part2.rar")), two).unwrap();
    first
}

fn rar_helper_here() -> bool {
    let here = ps5upload_core::rar_helper::helper_path().is_file();
    if !here {
        eprintln!(
            "skipped: the ps5upload-unrar helper is not built (cargo build -p ps5upload-unrar)"
        );
    }
    here
}

// ── running a build ─────────────────────────────────────────────────────────────────────────

/// The status and body of the request, and the job's end (`dest` or the error) when it started.
async fn run(
    image: bool,
    body: serde_json::Value,
) -> (StatusCode, String, Option<Result<String, String>>) {
    let (state, jobs) = state();
    let resp = if image {
        let req: ExfatBuildReq = serde_json::from_value(body).unwrap();
        exfat_build_handler(State(state), Json(req))
            .await
            .into_response()
    } else {
        let req: FolderBuildReq = serde_json::from_value(body).unwrap();
        folder_build_handler(State(state), Json(req))
            .await
            .into_response()
    };
    let status = resp.status();
    let text = axum::body::to_bytes(resp.into_body(), 1 << 20)
        .await
        .unwrap();
    let text = String::from_utf8_lossy(&text).into_owned();
    if status != StatusCode::ACCEPTED {
        return (status, text, None);
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(120);
    loop {
        let end = jobs.lock().unwrap().values().find_map(|j| match j {
            JobState::Done { dest, .. } => Some(Ok(dest.clone())),
            JobState::Failed { error, .. } => Some(Err(error.clone())),
            _ => None,
        });
        if let Some(end) = end {
            return (status, text, Some(end));
        }
        assert!(
            std::time::Instant::now() < deadline,
            "the build did not end"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// What was written holds the game exactly: every file's bytes and the empty folder.
fn read_back(out: &Path, empty_dir: bool) {
    let mut tree = ps5upload_fpkg::source::open(out).unwrap();
    let want: BTreeMap<String, Vec<u8>> = game().into_iter().collect();
    let got: Vec<String> = tree.files().iter().map(|f| f.path.clone()).collect();
    let mut got_sorted = got.clone();
    got_sorted.sort();
    // An image adds nothing for this game; the folder carries no marker once named.
    assert_eq!(
        got_sorted,
        want.keys().cloned().collect::<Vec<_>>(),
        "files of {}",
        out.display()
    );
    for (p, d) in &want {
        assert_eq!(&tree.read(p).unwrap(), d, "{p} in {}", out.display());
    }
    if empty_dir {
        assert!(
            tree.empty_dirs()
                .iter()
                .any(|d| d.trim_matches('/') == "data/empty"),
            "the empty folder in {}: {:?}",
            out.display(),
            tree.empty_dirs()
        );
    }
}

async fn build_both(archive: &Path, out: &Path, password: Option<&str>, empty_dir: bool) {
    let (status, body, end) = run(
        true,
        serde_json::json!({
            "source": archive.display().to_string(),
            "output_dir": out.display().to_string(),
            "full_verify": true,
            "archive_password": password,
        }),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::ACCEPTED,
        "{}: {body}",
        archive.display()
    );
    let image = PathBuf::from(
        end.unwrap()
            .unwrap_or_else(|e| panic!("{}: {e}", archive.display())),
    );
    assert_eq!(
        image.file_name().unwrap().to_string_lossy(),
        "Game.exfat",
        "named after the archive"
    );
    read_back(&image, empty_dir);
    let (status, body, end) = run(
        false,
        serde_json::json!({
            "source": archive.display().to_string(),
            "output_dir": out.display().to_string(),
            "archive_password": password,
        }),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::ACCEPTED,
        "{}: {body}",
        archive.display()
    );
    let folder = PathBuf::from(
        end.unwrap()
            .unwrap_or_else(|e| panic!("{}: {e}", archive.display())),
    );
    read_back(&folder, empty_dir);
    std::fs::remove_file(&image).unwrap();
    std::fs::remove_dir_all(&folder).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_zip_becomes_an_image_and_a_folder_with_nothing_unpacked() {
    let r = root("zip");
    let out = r.join("out");
    let archive = r.join("Game.zip");
    write_zip(
        &archive,
        &entries("PPSA01234-app/"),
        Some("PPSA01234-app/data/empty/"),
    );
    build_both(&archive, &out, None, true).await;
    // Nothing but the outputs was written: no unpack folder anywhere.
    let left: Vec<_> = std::fs::read_dir(&out)
        .unwrap()
        .flatten()
        .map(|e| e.file_name())
        .collect();
    assert!(left.is_empty(), "{left:?}");
    let _ = std::fs::remove_dir_all(&r);
}

/// Every file under `dir`, as paths relative to it.
fn files_under(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
            let p = e.path();
            if p.is_dir() {
                stack.push(p);
            } else {
                out.push(p.strip_prefix(dir).unwrap().to_path_buf());
            }
        }
    }
    out
}

/// Only the result lands in the output folder, and the work folder is left empty.
#[tokio::test(flavor = "multi_thread")]
async fn a_work_folder_builds_there_and_leaves_only_the_result_in_the_output() {
    let r = root("work-dir");
    let (out, work) = (r.join("out"), r.join("work"));
    let archive = r.join("Game.zip");
    write_zip(&archive, &entries("PPSA01234-app/"), None);
    for image in [true, false] {
        let (status, body, end) = run(
            image,
            serde_json::json!({
                "source": archive.display().to_string(),
                "output_dir": out.display().to_string(),
                "work_dir": work.display().to_string(),
                "full_verify": true,
            }),
        )
        .await;
        assert_eq!(status, StatusCode::ACCEPTED, "{body}");
        let built = PathBuf::from(end.unwrap().unwrap_or_else(|e| panic!("{e}")));
        assert_eq!(built.parent(), Some(out.as_path()), "{}", built.display());
        read_back(&built, false);
        assert_eq!(
            files_under(&work.join(crate::work_dir::SUBDIR)),
            Vec::<PathBuf>::new(),
            "the work folder keeps nothing"
        );
    }
    let left: Vec<String> = std::fs::read_dir(&out)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    let mut left = left;
    left.sort();
    assert_eq!(
        left,
        ["Game", "Game.exfat"],
        "only the results in the output"
    );
    let _ = std::fs::remove_dir_all(&r);
}

/// #1221: an image and a folder built with a language picked leave its files out (and their
/// read-back agrees); one built with none picked keeps every file, as before; an unknown code
/// is refused before a job.
#[tokio::test(flavor = "multi_thread")]
async fn a_picked_language_is_left_out_of_an_image_and_a_folder() {
    let r = root("languages");
    let out = r.join("out");
    let archive = r.join("Game.zip");
    let mut files = entries("PPSA01234-app/");
    files.push((
        "PPSA01234-app/Localization/fr-FR/text.bin".into(),
        vec![1; 5000],
    ));
    files.push((
        "PPSA01234-app/Localization/de-DE/text.bin".into(),
        vec![2; 4000],
    ));
    write_zip(&archive, &files, None);
    for (image, picked) in [(true, true), (false, true), (true, false), (false, false)] {
        let mut body = serde_json::json!({
            "source": archive.display().to_string(),
            "output_dir": out.display().to_string(),
            "full_verify": true,
        });
        if picked {
            body["leave_out_languages"] = serde_json::json!(["fr"]);
        }
        let (status, text, end) = run(image, body).await;
        assert_eq!(status, StatusCode::ACCEPTED, "{text}");
        let built = PathBuf::from(end.unwrap().unwrap_or_else(|e| panic!("{e}")));
        let tree = ps5upload_fpkg::source::open(&built).unwrap();
        let paths: Vec<&str> = tree.files().iter().map(|f| f.path.as_str()).collect();
        assert_eq!(
            paths.contains(&"Localization/fr-FR/text.bin"),
            !picked,
            "image {image}, picked {picked}: {paths:?}"
        );
        for kept in ["Localization/de-DE/text.bin", "data/a.bin", "eboot.bin"] {
            assert!(paths.contains(&kept), "{kept}: {paths:?}");
        }
        assert_eq!(paths.len(), game().len() + 2 - usize::from(picked));
        drop(tree);
        if image {
            std::fs::remove_file(&built).unwrap();
        } else {
            std::fs::remove_dir_all(&built).unwrap();
        }
    }
    for image in [true, false] {
        let (status, text, end) = run(
            image,
            serde_json::json!({
                "source": archive.display().to_string(),
                "output_dir": out.display().to_string(),
                "leave_out_languages": ["klingon"],
            }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{text}");
        assert!(text.contains("klingon"), "{text}");
        assert!(end.is_none());
    }
    let _ = std::fs::remove_dir_all(&r);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_7z_solid_or_not_becomes_an_image_and_a_folder() {
    for solid in [false, true] {
        let r = root(if solid { "7z-solid" } else { "7z" });
        let out = r.join("out");
        let archive = r.join("Game.7z");
        write_7z(&archive, &entries(""), solid);
        build_both(&archive, &out, None, false).await;
        let _ = std::fs::remove_dir_all(&r);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rar_solid_or_not_and_a_two_part_set_become_images() {
    if !rar_helper_here() {
        return;
    }
    for solid in [false, true] {
        let r = root(if solid { "rar-solid" } else { "rar" });
        let out = r.join("out");
        let archive = r.join("Game.rar");
        write_rar(&archive, &entries("PPSA01234/"), solid);
        build_both(&archive, &out, None, false).await;
        let _ = std::fs::remove_dir_all(&r);
    }
    // Two parts, the large file cut across them; named without `.part1`.
    let r = root("rar-parts");
    let out = r.join("out");
    let files = entries("");
    let split = files
        .iter()
        .position(|(p, _)| p == "Data2/big.bin")
        .unwrap();
    let first = write_rar_parts(&r, "Game", &files, split);
    build_both(&first, &out, None, false).await;
    // Its source is never moved to the Trash alone: the other part would stay.
    let (status, body, _) = run(
        true,
        serde_json::json!({
            "source": first.display().to_string(),
            "output_dir": out.display().to_string(),
            "delete_source": true,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(body.contains("multi-part"), "{body}");
    // A missing part is named.
    std::fs::remove_file(r.join("Game.part2.rar")).unwrap();
    let (status, body, end) = run(
        true,
        serde_json::json!({
            "source": first.display().to_string(),
            "output_dir": out.display().to_string(),
        }),
    )
    .await;
    let said = match end {
        Some(Err(e)) => e,
        _ => body.clone(),
    };
    assert!(
        status == StatusCode::BAD_REQUEST || matches!(status, StatusCode::ACCEPTED),
        "{body}"
    );
    // The set's first part alone can't tell a lost last part from the end; UnRAR says so.
    assert!(
        said.contains("rar_missing_volume") || said.contains("volume"),
        "{said}"
    );
    let _ = std::fs::remove_dir_all(&r);
}

#[tokio::test(flavor = "multi_thread")]
async fn archives_that_cannot_be_built_from_are_refused_before_a_job() {
    let r = root("refused");
    let out = r.join("out").display().to_string();
    let refused = |(status, body, end): (StatusCode, String, Option<Result<String, String>>),
                   want: &str| {
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert!(end.is_none());
        assert!(body.contains(want), "{want}: {body}");
    };
    // Two games in one archive.
    let two = r.join("Two.zip");
    let mut both = entries("A/");
    both.extend(game().into_iter().map(|(p, d)| (format!("B/{p}"), d)));
    write_zip(&two, &both, None);
    for image in [true, false] {
        refused(
            run(
                image,
                serde_json::json!({ "source": two.display().to_string(), "output_dir": out }),
            )
            .await,
            "more than one game",
        );
    }
    // A truncated archive (a download cut short), zip and 7z.
    let cut = r.join("Cut.zip");
    write_zip(&cut, &entries(""), None);
    let bytes = std::fs::read(&cut).unwrap();
    std::fs::write(&cut, &bytes[..bytes.len() * 2 / 3]).unwrap();
    let (status, body, _) = run(
        true,
        serde_json::json!({ "source": cut.display().to_string(), "output_dir": out }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let cut7 = r.join("Cut.7z");
    write_7z(&cut7, &entries(""), true);
    let bytes = std::fs::read(&cut7).unwrap();
    std::fs::write(&cut7, &bytes[..bytes.len() / 2]).unwrap();
    refused(
        run(
            true,
            serde_json::json!({ "source": cut7.display().to_string(), "output_dir": out }),
        )
        .await,
        "truncated",
    );
    // A game image inside: the app unpacks that archive first.
    let img = r.join("Img.zip");
    write_zip(&img, &[("x/Game.exfat".into(), vec![0; 4096])], None);
    refused(
        run(
            true,
            serde_json::json!({ "source": img.display().to_string(), "output_dir": out }),
        )
        .await,
        crate::archive_tree::NEEDS_UNPACK,
    );
    // An update to merge: unpacked first too.
    let one = r.join("One.zip");
    write_zip(&one, &entries(""), None);
    refused(
        run(
            true,
            serde_json::json!({
                "source": one.display().to_string(), "output_dir": out,
                "update": r.join("update.pkg").display().to_string(),
            }),
        )
        .await,
        crate::archive_tree::NEEDS_UNPACK,
    );
    let _ = std::fs::remove_dir_all(&r);
}

// ── unpacking with the archive's space given back (`archive_free`) ───────────────────────────

mod free {
    use super::*;
    use crate::archive_free::{free_check_handler, FreeCheckReq};
    use crate::fpkg_api::{
        fpkg_extract_cleanup_handler, fpkg_extract_handler, ExtractCleanupReq, ExtractReq,
    };

    async fn answer(resp: axum::response::Response) -> (StatusCode, serde_json::Value) {
        let status = resp.status();
        let text = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap();
        let body = serde_json::from_slice(&text).unwrap_or(serde_json::Value::Null);
        (status, body)
    }

    async fn check(archive: &Path, out: &Path) -> (StatusCode, serde_json::Value) {
        let req: FreeCheckReq = serde_json::from_value(serde_json::json!({
            "source": archive.display().to_string(),
            "output_dir": out.display().to_string(),
        }))
        .unwrap();
        answer(free_check_handler(Json(req)).await.into_response()).await
    }

    /// The request's answer, and the job's end when one started: the game's path, or the
    /// failure with its reason.
    async fn unpack(
        archive: &Path,
        out: &Path,
        free_archive: bool,
    ) -> (
        StatusCode,
        serde_json::Value,
        Option<Result<String, (String, Option<String>)>>,
    ) {
        unpack_with(archive, out, free_archive, None).await
    }

    /// [`unpack`] with a work folder.
    async fn unpack_with(
        archive: &Path,
        out: &Path,
        free_archive: bool,
        work: Option<&Path>,
    ) -> (
        StatusCode,
        serde_json::Value,
        Option<Result<String, (String, Option<String>)>>,
    ) {
        let (state, jobs) = state();
        let req: ExtractReq = serde_json::from_value(serde_json::json!({
            "source": archive.display().to_string(),
            "output_dir": out.display().to_string(),
            "work_dir": work.map(|w| w.display().to_string()),
            "free_archive": free_archive,
        }))
        .unwrap();
        let (status, body) = answer(
            fpkg_extract_handler(State(state), Json(req))
                .await
                .into_response(),
        )
        .await;
        if status != StatusCode::ACCEPTED {
            return (status, body, None);
        }
        let deadline = std::time::Instant::now() + Duration::from_secs(120);
        loop {
            let end = jobs.lock().unwrap().values().find_map(|j| match j {
                JobState::Done { dest, .. } => Some(Ok(dest.clone())),
                JobState::Failed {
                    error,
                    error_reason,
                    ..
                } => Some(Err((error.clone(), error_reason.clone()))),
                _ => None,
            });
            if let Some(end) = end {
                return (status, body, Some(end));
            }
            assert!(
                std::time::Instant::now() < deadline,
                "the unpack did not end"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    async fn cleanup(path: &Path, kept: bool) -> StatusCode {
        let req: ExtractCleanupReq = serde_json::from_value(serde_json::json!({
            "path": path.display().to_string(),
            "kept": kept,
        }))
        .unwrap();
        fpkg_extract_cleanup_handler(Json(req))
            .await
            .into_response()
            .status()
    }

    /// Names in `dir`, sorted.
    fn names(dir: &Path) -> Vec<String> {
        let mut out: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        out.sort();
        out
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_zip_is_unpacked_into_a_folder_that_stays_and_the_archive_is_gone() {
        let r = root("free-zip");
        let (out, dl) = (r.join("out"), r.join("dl"));
        std::fs::create_dir_all(&dl).unwrap();
        let archive = dl.join("Game.zip");
        write_zip(
            &archive,
            &entries("PPSA01234-app/"),
            Some("PPSA01234-app/data/empty/"),
        );
        let (status, body) = check(&archive, &out).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["mode"], "entries");
        assert_eq!(body["game"], "folder");
        assert_eq!(body["parts"], 1);
        assert!(archive.is_file(), "the check changes nothing");

        let (status, body, end) = unpack(&archive, &out, true).await;
        assert_eq!(status, StatusCode::ACCEPTED, "{body}");
        let game = PathBuf::from(end.unwrap().unwrap_or_else(|e| panic!("{e:?}")));
        let kept = out.join("Game.unpacked");
        assert_eq!(game, kept.join("PPSA01234-app"));
        read_back(&game, true);
        // The archive is gone, with nothing of this left beside it.
        assert_eq!(names(&dl), Vec::<String>::new());
        // The folder is no scratch folder: only asked for by name does it go.
        assert_eq!(cleanup(&game, false).await, StatusCode::BAD_REQUEST);
        crate::fpkg_api::sweep_output_leftovers(&out);
        assert!(game.is_dir());
        assert_eq!(cleanup(&game, true).await, StatusCode::OK);
        assert!(!kept.exists());
        // A second ask finds nothing of ours there.
        assert_eq!(cleanup(&game, true).await, StatusCode::BAD_REQUEST);
        let _ = std::fs::remove_dir_all(&r);
    }

    /// The unpack of an archive given up is the game's only copy: with a work folder set, it
    /// still goes to the output folder (where the check measured it and the user finds it),
    /// never into the work folder, whose sweep removes what no run came back for.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_freed_archive_unpacks_into_the_output_folder_even_with_a_work_folder() {
        let r = root("free-work");
        let (out, dl, work) = (r.join("out"), r.join("dl"), r.join("work"));
        std::fs::create_dir_all(&dl).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        let archive = dl.join("Game.zip");
        write_zip(&archive, &entries("PPSA01234-app/"), None);
        let (status, body, end) = unpack_with(&archive, &out, true, Some(&work)).await;
        assert_eq!(status, StatusCode::ACCEPTED, "{body}");
        let game = PathBuf::from(end.unwrap().unwrap_or_else(|e| panic!("{e:?}")));
        assert_eq!(game, out.join("Game.unpacked").join("PPSA01234-app"));
        read_back(&game, false);
        assert_eq!(names(&dl), Vec::<String>::new());
        assert!(
            !work.join("ps5upload-work").exists(),
            "nothing made in the work folder"
        );
        assert_eq!(cleanup(&game, true).await, StatusCode::OK);
        let _ = std::fs::remove_dir_all(&r);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_7z_and_a_game_image_in_a_zip_are_told_apart_by_the_check() {
        let r = root("free-7z");
        let out = r.join("out");
        let archive = r.join("Game.7z");
        write_7z(&archive, &entries(""), true);
        let (status, body) = check(&archive, &out).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["mode"], "end");
        let (status, body, end) = unpack(&archive, &out, true).await;
        assert_eq!(status, StatusCode::ACCEPTED, "{body}");
        let game = PathBuf::from(end.unwrap().unwrap_or_else(|e| panic!("{e:?}")));
        assert_eq!(game, out.join("Game.unpacked"));
        read_back(&game, false);
        assert!(!archive.exists());

        // Not solid, every file is a block of its own: freed block by block.
        let blocks = r.join("Blocks.7z");
        write_7z(&blocks, &entries(""), false);
        let (status, body) = check(&blocks, &out).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["mode"], "blocks");
        assert!(body["parts"].as_u64().unwrap() > 1, "{body}");
        let (status, body, end) = unpack(&blocks, &out, true).await;
        assert_eq!(status, StatusCode::ACCEPTED, "{body}");
        let game = PathBuf::from(end.unwrap().unwrap_or_else(|e| panic!("{e:?}")));
        assert_eq!(game, out.join("Blocks.unpacked"));
        read_back(&game, false);
        assert!(!blocks.exists());

        let img = r.join("Img.zip");
        write_zip(&img, &[("x/Game.exfat".into(), vec![7; 4096])], None);
        let (status, body) = check(&img, &out).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["game"], "image");
        let _ = std::fs::remove_dir_all(&r);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_archive_in_use_or_with_no_single_game_is_refused_and_left_whole() {
        let r = root("free-refuse");
        let out = r.join("out");
        let archive = r.join("Game.zip");
        write_zip(&archive, &entries(""), None);
        let bytes = std::fs::read(&archive).unwrap();

        // A build (or an upload) reading it: not now.
        let reading = crate::image_edit_in_place::Reading::take(&archive).unwrap();
        let (status, body, _) = unpack(&archive, &out, true).await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        drop(reading);
        // An unpack the usual way is refused while it is being freed, too.
        let claim = crate::image_edit_in_place::Claim::take(&archive).unwrap();
        let (status, body, _) = unpack(&archive, &out, false).await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        drop(claim);

        let two = r.join("Two.zip");
        let files: Vec<(String, Vec<u8>)> = ["a/", "b/"]
            .iter()
            .flat_map(|dir| {
                game()
                    .into_iter()
                    .map(move |(p, d)| (format!("{dir}{p}"), d))
            })
            .collect();
        write_zip(&two, &files, None);
        let (status, body, _) = unpack(&two, &out, true).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert!(
            body["error"]
                .as_str()
                .unwrap()
                .contains("more than one game"),
            "{body}"
        );
        let (status, _) = check(&two, &out).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        assert_eq!(std::fs::read(&archive).unwrap(), bytes);
        assert!(two.is_file());
        // Nothing was unpacked anywhere, and no claim file is left beside the archives.
        assert!(names(&out).is_empty(), "{:?}", names(&out));
        assert_eq!(names(&r), ["Game.zip", "Two.zip", "out"]);
        let _ = std::fs::remove_dir_all(&r);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_two_part_rar_loses_its_parts_and_gives_the_game() {
        if !rar_helper_here() {
            return;
        }
        let r = root("free-rar");
        let (out, dl) = (r.join("out"), r.join("dl"));
        std::fs::create_dir_all(&dl).unwrap();
        let files = entries("");
        let split = files
            .iter()
            .position(|(p, _)| p == "Data2/big.bin")
            .unwrap();
        let first = write_rar_parts(&dl, "Game", &files, split);
        let (status, body) = check(&first, &out).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["mode"], "parts");
        assert_eq!(body["parts"], 2);
        // Its second part alone is not where to start.
        let (status, _) = check(&dl.join("Game.part2.rar"), &out).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let (status, body, end) = unpack(&first, &out, true).await;
        assert_eq!(status, StatusCode::ACCEPTED, "{body}");
        let game = PathBuf::from(end.unwrap().unwrap_or_else(|e| panic!("{e:?}")));
        read_back(&game, false);
        assert_eq!(names(&dl), Vec::<String>::new());
        let _ = std::fs::remove_dir_all(&r);
    }
}

/// The fingerprint a build of `body` notes beside its result.
fn fingerprint_of(image: bool, body: &serde_json::Value) -> String {
    if image {
        crate::work_dir::fingerprint(
            &serde_json::from_value::<ExfatBuildReq>(body.clone()).unwrap(),
        )
    } else {
        crate::work_dir::fingerprint(
            &serde_json::from_value::<FolderBuildReq>(body.clone()).unwrap(),
        )
    }
}

/// Builds `body`, then puts the result back in the work folder with its note, as a move that
/// failed or was stopped leaves it. The result's path in the output folder, and in the work one.
async fn build_then_unmove(
    image: bool,
    body: &serde_json::Value,
    job: &Path,
) -> (PathBuf, PathBuf) {
    let (status, text, end) = run(image, body.clone()).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{text}");
    let built = PathBuf::from(end.unwrap().unwrap_or_else(|e| panic!("{e}")));
    let kept = job.join(built.file_name().unwrap());
    std::fs::rename(&built, &kept).unwrap();
    crate::work_dir::note_request(&kept, &fingerprint_of(image, body), None);
    (built, kept)
}

/// A stopped move is finished by the same request, Full verify or not and with "keep both" on;
/// a build with other settings, or one without a note, is removed and the build made anew.
#[tokio::test(flavor = "multi_thread")]
async fn the_same_request_again_finishes_a_stopped_move() {
    let r = root("work-dir-finish");
    let (out, work) = (r.join("out"), r.join("work"));
    let archive = r.join("Game.zip");
    write_zip(&archive, &entries("PPSA01234-app/"), None);
    let job = crate::work_dir::job_dir(&work, &out);
    let empty = |work: &Path| files_under(&work.join(crate::work_dir::SUBDIR));
    for image in [true, false] {
        let body = serde_json::json!({
            "source": archive.display().to_string(),
            "output_dir": out.display().to_string(),
            "work_dir": work.display().to_string(),
        });
        let (built, kept) = build_then_unmove(image, &body, &job).await;

        // Another request's build at this name, then one without a note: removed, and this
        // build made anew; nothing for the user to clear by hand.
        let note = job.join(format!(
            ".{}.ps5upload-request",
            kept.file_name().unwrap().to_string_lossy()
        ));
        crate::work_dir::note_request(&kept, "another request", None);
        for _ in ["other settings", "no note"] {
            let (status, text, end) = run(image, body.clone()).await;
            assert_eq!(status, StatusCode::ACCEPTED, "{text}");
            let made = PathBuf::from(end.unwrap().unwrap_or_else(|e| panic!("{e}")));
            assert_eq!(made, built);
            assert!(!kept.exists() && !note.exists());
            // As a build an earlier run left without a note.
            std::fs::rename(&built, &kept).unwrap();
        }
        assert!(kept.exists() && !built.exists());

        // The same request with Full verify on: only how hard it is checked differs.
        crate::work_dir::note_request(&kept, &fingerprint_of(image, &body), None);
        let mut verified = body.clone();
        verified["full_verify"] = serde_json::json!(true);
        let (status, text, end) = run(image, verified).await;
        assert_eq!(status, StatusCode::ACCEPTED, "{text}");
        let moved = PathBuf::from(end.unwrap().unwrap_or_else(|e| panic!("{e}")));
        assert_eq!(moved, built);
        read_back(&moved, false);
        assert!(!kept.exists());
        assert_eq!(
            empty(&work),
            Vec::<PathBuf>::new(),
            "its request note included"
        );
        remove(&moved);

        // "Keep both" would name this run's build around the kept one: the kept one is moved
        // to its own name instead of being built again.
        let (_, kept) = build_then_unmove(image, &body, &job).await;
        let mut both = body.clone();
        both["keep_both"] = serde_json::json!(true);
        let (status, text, end) = run(image, both).await;
        assert_eq!(status, StatusCode::ACCEPTED, "{text}");
        let moved = PathBuf::from(end.unwrap().unwrap_or_else(|e| panic!("{e}")));
        assert_eq!(moved, built, "moved to its own name, not a keep-both one");
        assert!(!kept.exists());
        assert_eq!(empty(&work), Vec::<PathBuf>::new());
        remove(&moved);
    }
    let _ = std::fs::remove_dir_all(&r);
}

/// A run that copies or unpacks its source first names it by `origin`: asked before that work
/// (`resume_only`), the build a stopped move left is moved; asked with nothing kept, nothing is
/// made. A build from another copy of the same origin is the same request too.
#[tokio::test(flavor = "multi_thread")]
async fn a_copied_source_finds_its_kept_build_by_origin() {
    let r = root("work-dir-origin");
    let (out, work) = (r.join("out"), r.join("work"));
    let origin = "remote://nas/games/Game.zip";
    let job = crate::work_dir::job_dir(&work, &out);
    for image in [true, false] {
        // Nothing kept: nothing made, not even the work folder.
        let ask = serde_json::json!({
            "source": origin,
            "output_dir": out.display().to_string(),
            "work_dir": work.display().to_string(),
            "resume_only": true,
        });
        let (status, text, _) = run(image, ask.clone()).await;
        assert_eq!(status, StatusCode::OK, "{text}");
        assert!(text.contains(r#""kept":false"#), "{text}");
        assert!(!work.exists(), "asking makes nothing");

        // This run's copy of the server archive, named as a run names it.
        let copy = r.join(format!("copy-{image}/.ps5upload-source/run1/Game.zip"));
        std::fs::create_dir_all(copy.parent().unwrap()).unwrap();
        write_zip(&copy, &entries("PPSA01234-app/"), None);
        let body = serde_json::json!({
            "source": copy.display().to_string(),
            "origin": origin,
            "output_dir": out.display().to_string(),
            "work_dir": work.display().to_string(),
        });
        let (built, kept) = build_then_unmove(image, &body, &job).await;

        // The next run asks with the server path before copying anything.
        let (status, text, end) = run(image, ask.clone()).await;
        assert_eq!(status, StatusCode::ACCEPTED, "{text}");
        let moved = PathBuf::from(end.unwrap().unwrap_or_else(|e| panic!("{e}")));
        assert_eq!(moved, built);
        read_back(&moved, false);
        assert!(!kept.exists());
        std::fs::rename(&moved, &kept).unwrap();
        crate::work_dir::note_request(&kept, &fingerprint_of(image, &body), None);

        // A build from another run's copy of it: moved, not built again.
        let copy2 = r.join(format!("copy-{image}/.ps5upload-source/run2/Game.zip"));
        std::fs::create_dir_all(copy2.parent().unwrap()).unwrap();
        std::fs::copy(&copy, &copy2).unwrap();
        let mut again = body.clone();
        again["source"] = serde_json::json!(copy2.display().to_string());
        let (status, text, end) = run(image, again).await;
        assert_eq!(status, StatusCode::ACCEPTED, "{text}");
        assert_eq!(PathBuf::from(end.unwrap().unwrap()), built);
        assert!(!kept.exists());
        assert_eq!(
            files_under(&work.join(crate::work_dir::SUBDIR)),
            Vec::<PathBuf>::new()
        );
        let _ = std::fs::remove_dir_all(&work);
    }
    let _ = std::fs::remove_dir_all(&r);
}

/// The output folder given as the work folder is no work folder: built there as without one.
/// A work folder inside the game folder being read is refused before anything is written.
#[tokio::test(flavor = "multi_thread")]
async fn the_output_folder_as_work_folder_and_one_inside_the_game() {
    let r = root("work-dir-where");
    let out = r.join("out");
    let archive = r.join("Game.zip");
    write_zip(&archive, &entries("PPSA01234-app/"), None);
    for image in [true, false] {
        let (status, text, end) = run(
            image,
            serde_json::json!({
                "source": archive.display().to_string(),
                "output_dir": out.display().to_string(),
                "work_dir": format!("{}/", out.display()),
            }),
        )
        .await;
        assert_eq!(status, StatusCode::ACCEPTED, "{text}");
        let built = PathBuf::from(end.unwrap().unwrap_or_else(|e| panic!("{e}")));
        assert_eq!(built.parent(), Some(out.as_path()));
        assert!(!out.join(crate::work_dir::SUBDIR).exists());
    }

    // An image of a game folder, with the work folder inside that game.
    let dir = r.join("PPSA01234-app");
    for (p, d) in game() {
        let path = dir.join(&p);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, d).unwrap();
    }
    let (status, text, _) = run(
        true,
        serde_json::json!({
            "source": dir.display().to_string(),
            "output_dir": r.join("out2").display().to_string(),
            "work_dir": dir.join("scratch").display().to_string(),
        }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{text}");
    assert!(text.contains("inside the game folder"), "{text}");
    assert!(!dir.join("scratch").exists());
    let _ = std::fs::remove_dir_all(&r);
}

fn remove(p: &Path) {
    if p.is_dir() {
        std::fs::remove_dir_all(p).unwrap();
    } else {
        std::fs::remove_file(p).unwrap();
    }
}

// ── a stored file read where it lies (archive_slices.rs) ──────

const SIG: &[u8] = b"Rar!\x1a\x07\x01\x00";

fn bytes(n: usize) -> Vec<u8> {
    (0..n).map(|i| (i * 7 + i / 251) as u8).collect()
}

/// `Set/game.pkg` stored over three volumes, a readme before it.
fn three_volumes(dir: &std::path::Path, pkg: &[u8]) -> std::path::PathBuf {
    let cuts = [&pkg[..1000], &pkg[1000..2500], &pkg[2500..]];
    for (i, part) in cuts.iter().enumerate() {
        let flags = [0x10, 0x18, 0x08][i];
        let mut v = [SIG.to_vec(), rar_main(false, Some(i as u64))].concat();
        if i == 0 {
            v.extend(rar_file("Set/readme.txt", b"hello", b"hello", 0, false));
        }
        v.extend(rar_file("Set/game.pkg", part, pkg, flags, false));
        v.extend(rar_end(i < 2));
        std::fs::write(dir.join(format!("Set.part0{}.rar", i + 1)), v).unwrap();
    }
    dir.join("Set.part01.rar")
}

#[test]
fn a_file_stored_over_rar_volumes_is_read_in_place() {
    let dir = root("slices1");
    let pkg = bytes(4321);
    let first = three_volumes(&dir, &pkg);
    let s = crate::archive_slices::find(&first, "Set/game.pkg").expect("it is stored");
    assert_eq!(s.size(), 4321);
    // Whole, inside one piece, and over both seams.
    for (a, b) in [
        (0usize, 4320usize),
        (5, 5),
        (990, 2600),
        (999, 1000),
        (2499, 4320),
    ] {
        assert_eq!(
            s.read_range(a as u64, b as u64).unwrap(),
            pkg[a..=b],
            "{a}..={b}"
        );
    }
    assert!(s.read_range(0, 4321).is_err());
    assert!(s.read_range(3, 2).is_err());
    assert!(crate::archive_slices::find(&first, "Set/other.pkg").is_none());
}

#[test]
fn a_rar_that_is_not_all_there_or_not_only_stored_is_left_to_the_unpacker() {
    let dir = root("slices2");
    let pkg = bytes(4321);
    let first = three_volumes(&dir, &pkg);
    let find = || crate::archive_slices::find(&first, "Set/game.pkg");
    let third = dir.join("Set.part03.rar");
    let whole = std::fs::read(&third).unwrap();
    // Cut short: the last piece would end outside its volume.
    std::fs::write(&third, &whole[..whole.len() - 400]).unwrap();
    assert!(find().is_none());
    // A header that was changed.
    let mut bent = whole.clone();
    let at = bent.windows(8).position(|w| w == b"game.pkg").unwrap();
    bent[at] = b'G';
    std::fs::write(&third, &bent).unwrap();
    assert!(find().is_none());
    std::fs::remove_file(&third).unwrap();
    assert!(find().is_none(), "a volume is missing");

    // Compressed (method 3), and encrypted (a record of type 1).
    let header = |crc: bool, packing: u64, extra: &[u8]| {
        let mut h = Vec::new();
        vint(2, &mut h);
        vint(if extra.is_empty() { 2 } else { 3 }, &mut h);
        if !extra.is_empty() {
            vint(extra.len() as u64, &mut h);
        }
        vint(pkg.len() as u64, &mut h);
        vint(if crc { 4 } else { 0 }, &mut h);
        vint(pkg.len() as u64, &mut h);
        vint(0, &mut h);
        if crc {
            h.extend_from_slice(&crc32(&pkg).to_le_bytes());
        }
        vint(packing, &mut h);
        vint(1, &mut h);
        vint(5, &mut h);
        h.extend_from_slice(b"a.pkg");
        h.extend_from_slice(extra);
        [
            SIG.to_vec(),
            rar_main(false, None),
            block(&h),
            pkg.clone(),
            rar_end(false),
        ]
        .concat()
    };
    let one = dir.join("one.rar");
    let found = |v: Vec<u8>| {
        std::fs::write(&one, v).unwrap();
        crate::archive_slices::find(&one, "a.pkg").is_some()
    };
    assert!(found(header(true, 0, &[])));
    assert!(!found(header(true, 3 << 7, &[])));
    assert!(!found(header(false, 0, &[])), "nothing to compare it with");
    assert!(!found(header(true, 0, &[2, 1, 0])));
}

#[test]
fn a_stored_zip_entry_is_read_in_place_and_a_packed_one_is_not() {
    use std::io::Write;
    let dir = root("slices3");
    let path = dir.join("a.zip");
    let pkg = bytes(70_000);
    let mut z = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
    let how = |m| zip::write::SimpleFileOptions::default().compression_method(m);
    z.start_file("in/stored.pkg", how(zip::CompressionMethod::Stored))
        .unwrap();
    z.write_all(&pkg).unwrap();
    z.start_file("in/packed.pkg", how(zip::CompressionMethod::Deflated))
        .unwrap();
    z.write_all(&pkg).unwrap();
    z.finish().unwrap();
    let s = crate::archive_slices::find(&path, "in/stored.pkg").unwrap();
    assert_eq!(s.size(), 70_000);
    assert_eq!(s.read_range(12_345, 67_890).unwrap(), pkg[12_345..=67_890]);
    assert!(crate::archive_slices::find(&path, "in/packed.pkg").is_none());
    assert!(crate::archive_slices::find(&path, "in/none.pkg").is_none());
    assert!(crate::archive_slices::find(&dir.join("gone.zip"), "x").is_none());
}

/// A package served from an archive is read a megabyte at a time: the volume stays open from one
/// read to the next, also over the seam between two volumes, backwards, and for readers at once.
#[test]
fn a_package_read_range_after_range_from_an_archive_keeps_its_volume_open() {
    let dir = root("slices4");
    let pkg = bytes(40_000);
    // Two volumes, cut at 25 000.
    for (i, part) in [&pkg[..25_000], &pkg[25_000..]].iter().enumerate() {
        let flags = [0x10, 0x08][i];
        let mut v = [SIG.to_vec(), rar_main(false, Some(i as u64))].concat();
        v.extend(rar_file("Set/game.pkg", part, &pkg, flags, false));
        v.extend(rar_end(i < 1));
        std::fs::write(dir.join(format!("Two.part{}.rar", i + 1)), v).unwrap();
    }
    let found = crate::archive_slices::find(&dir.join("Two.part1.rar"), "Set/game.pkg");
    let size = found.as_ref().unwrap().size();
    // As the PS5 is served: a session whose package lies in the archive.
    let mut session = crate::pkg_install::tests::dummy_session(Vec::new());
    let in_archive = crate::pkg_install::RemotePkg::InArchive(found.unwrap());
    session.remote = Some(std::sync::Arc::new(in_archive));
    session.total_size = size;
    let opens = || crate::archive_slices::OPENS.with(|n| n.get());
    let read = |open: &mut Option<(usize, std::fs::File)>, a: u64, b: u64| {
        crate::pkg_install::read_session_range(&session, a, b, open).unwrap()
    };
    let whole = |open: &mut Option<(usize, std::fs::File)>| {
        let mut got = Vec::new();
        for start in (0..size).step_by(1000) {
            got.extend(read(open, start, start + 999));
        }
        got
    };
    let before = opens();
    let mut open = None;
    assert_eq!(whole(&mut open), pkg);
    assert_eq!(opens() - before, 2, "each volume once for forty reads");
    // Back into the first volume, then a range over the seam.
    assert_eq!(read(&mut open, 10, 19), pkg[10..20]);
    assert_eq!(read(&mut open, 24_990, 25_009), pkg[24_990..25_010]);
    assert_eq!(opens() - before, 4);
    // Readers at once, each with its own: the same bytes, and no more opens than alone.
    std::thread::scope(|s| {
        for _ in 0..4 {
            s.spawn(|| {
                let before = opens();
                let mut open = None;
                assert_eq!(whole(&mut open), pkg);
                assert_eq!(opens() - before, 2);
            });
        }
    });
}
