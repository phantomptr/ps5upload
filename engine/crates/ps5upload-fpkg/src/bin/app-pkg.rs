//! A PS5 package of a homebrew app folder, and its check (see `ps5upload_fpkg::app_pkg`).
//!
//!   app-pkg build --in <folder> --out <file.pkg> [--version X.Y.Z]
//!   app-pkg check <file.pkg> [--title-id ID] [--version X.Y.Z]
//!
//! `make -C apps/play pkg` runs `build` for PS5Upload Play; `check` prints the package's title id,
//! content id, version and files, and fails when they are not the ones asked for.

use std::path::PathBuf;

use ps5upload_fpkg::app_pkg::{self, AppInfo};

const USAGE: &str =
    "usage: app-pkg build --in <folder> --out <file.pkg> [--version X.Y.Z]\n       \
                     app-pkg check <file.pkg> [--title-id ID] [--version X.Y.Z]";

fn usage() -> ! {
    eprintln!("{USAGE}");
    std::process::exit(2);
}

fn print_info(info: &AppInfo) {
    println!("title id:   {}", info.title_id);
    println!("content id: {}", info.content_id);
    println!("version:    {}", info.content_version);
    println!("files:      {}", info.files.len());
    for f in &info.files {
        println!("  {f}");
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let command = args.next().unwrap_or_else(|| usage());
    let mut input: Option<PathBuf> = None;
    let mut output: Option<PathBuf> = None;
    let mut version: Option<String> = None;
    let mut title_id: Option<String> = None;
    let mut positional: Option<PathBuf> = None;
    while let Some(a) = args.next() {
        let mut value = || args.next().unwrap_or_else(|| usage());
        match a.as_str() {
            "--in" => input = Some(value().into()),
            "--out" => output = Some(value().into()),
            "--version" => version = Some(value()),
            "--title-id" => title_id = Some(value()),
            s if !s.starts_with('-') && positional.is_none() => positional = Some(s.into()),
            _ => usage(),
        }
    }
    let result = match command.as_str() {
        "build" => {
            let (Some(input), Some(output), None) = (input, output, positional) else {
                usage()
            };
            app_pkg::build(&input, &output, version.as_deref()).map(|(report, info)| {
                for w in &report.warnings {
                    eprintln!("warning: {w}");
                }
                print_info(&info);
                println!(
                    "package:    {} ({} bytes)",
                    report.path.display(),
                    report.size
                );
            })
        }
        "check" => {
            let Some(pkg) = positional else { usage() };
            app_pkg::check(&pkg, title_id.as_deref(), version.as_deref()).map(|info| {
                print_info(&info);
                println!("ok: {}", pkg.display());
            })
        }
        _ => usage(),
    };
    if let Err(e) = result {
        eprintln!("app-pkg: {e}");
        std::process::exit(1);
    }
}
