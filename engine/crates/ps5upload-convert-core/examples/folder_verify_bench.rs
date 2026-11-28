//! Times a folder build's write and full read-back (the Workshop's "Full verification") of a
//! game at `source` (a folder, image or package), then removes the folder it wrote.
//!
//! cargo run --release -p ps5upload-convert-core --example folder_verify_bench -- <source> <out dir>

use ps5upload_convert_core::folder_build;
use ps5upload_fpkg::sample::VerifyMode;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

fn main() {
    let mut args = std::env::args().skip(1);
    let (Some(source), Some(out)) = (args.next(), args.next()) else {
        eprintln!("usage: folder_verify_bench <source> <out dir>");
        std::process::exit(2);
    };
    let source = std::path::PathBuf::from(source);
    let target = std::path::Path::new(&out).join("folder-verify-bench");
    let open = || {
        ps5upload_fpkg::module_case::open(&source)
            .map(|(tree, _, _)| tree)
            .map_err(|e| e.to_string())
    };
    let mut tree = open().expect("open");
    let cancel = AtomicBool::new(false);
    // (stage, when it started, when it last reported, its bytes)
    let mut stages: Vec<(String, Instant, Instant, u64)> = Vec::new();
    let built = folder_build::build(
        &mut *tree,
        &open,
        &target,
        VerifyMode::Full,
        &cancel,
        &mut |id, done, total| {
            let now = Instant::now();
            if stages.last().is_none_or(|s| s.0 != id) {
                stages.push((id.to_string(), now, now, total));
            }
            let last = stages.last_mut().expect("just pushed");
            assert!(done <= total, "{id}: {done} of {total}");
            last.2 = now;
        },
    );
    let _ = std::fs::remove_dir_all(&target);
    let built = built.expect("build");
    for (id, from, to, total) in &stages {
        let secs = to.duration_since(*from).as_secs_f64();
        println!(
            "{id:<6} {:.2} GiB in {secs:.2} s = {:.0} MiB/s",
            *total as f64 / (1u64 << 30) as f64,
            *total as f64 / (1u64 << 20) as f64 / secs.max(1e-9),
        );
    }
    println!("{}", built.detail);
}
