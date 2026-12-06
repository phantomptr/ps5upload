//! A PS4 package of a PS4 homebrew app folder, its param.sfo, and its check (see
//! `ps5upload_fpkg::ps4_app_pkg`).
//!
//!   ps4-app-pkg sfo --out <param.sfo> --content-id ID --title TEXT --version NN.NN
//!   ps4-app-pkg build --in <folder> --out <file.pkg> [--time UNIX-SECONDS]
//!   ps4-app-pkg check <file.pkg> [--content-id ID]
//!
//! `make -C apps/play ps4-pkg` runs `sfo` and `build` for PS5Upload Play's PS4 test build; `check`
//! prints the package's ids, param.sfo fields and files, and fails when they are not right.

use std::path::PathBuf;

use ps5upload_fpkg::ps4_app_pkg::{self, Ps4App, Ps4AppInfo};

const USAGE: &str = "usage: ps4-app-pkg sfo --out <param.sfo> --content-id ID --title TEXT --version NN.NN\n       \
     ps4-app-pkg build --in <folder> --out <file.pkg> [--time UNIX-SECONDS]\n       \
     ps4-app-pkg check <file.pkg> [--content-id ID]";

fn usage() -> ! {
    eprintln!("{USAGE}");
    std::process::exit(2);
}

fn print_info(info: &Ps4AppInfo) {
    println!("content id: {}", info.content_id);
    println!("title id:   {}", info.title_id);
    println!("title:      {}", info.title);
    println!("category:   {}", info.category);
    println!("app ver:    {}", info.app_ver);
    println!("version:    {}", info.version);
    println!("files:      {}", info.files.len());
    for (f, size) in &info.files {
        println!("  {f} ({size} bytes)");
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let command = args.next().unwrap_or_else(|| usage());
    let mut input: Option<PathBuf> = None;
    let mut output: Option<PathBuf> = None;
    let mut content_id: Option<String> = None;
    let mut title: Option<String> = None;
    let mut version: Option<String> = None;
    let mut time: Option<i64> = None;
    let mut positional: Option<PathBuf> = None;
    while let Some(a) = args.next() {
        let mut value = || args.next().unwrap_or_else(|| usage());
        match a.as_str() {
            "--in" => input = Some(value().into()),
            "--out" => output = Some(value().into()),
            "--content-id" => content_id = Some(value()),
            "--title" => title = Some(value()),
            "--version" => version = Some(value()),
            "--time" => time = Some(value().parse().unwrap_or_else(|_| usage())),
            s if !s.starts_with('-') && positional.is_none() => positional = Some(s.into()),
            _ => usage(),
        }
    }
    let result = match command.as_str() {
        "sfo" => {
            let (Some(out), Some(content_id), Some(title), Some(version)) =
                (output, content_id, title, version)
            else {
                usage()
            };
            let app = Ps4App {
                content_id: &content_id,
                title: &title,
                version: &version,
            };
            ps4_app_pkg::param_sfo(&app).and_then(|bytes| {
                std::fs::write(&out, bytes)?;
                println!("param.sfo:  {}", out.display());
                Ok(())
            })
        }
        "build" => {
            let (Some(input), Some(output), None) = (input, output, positional) else {
                usage()
            };
            ps4_app_pkg::build(&input, &output, time).map(|(written, info)| {
                print_info(&info);
                println!(
                    "package:    {} ({} bytes; {} files read back the same)",
                    output.display(),
                    written.size,
                    written.files.len()
                );
            })
        }
        "check" => {
            let Some(pkg) = positional else { usage() };
            ps4_app_pkg::check(&pkg, content_id.as_deref()).map(|info| {
                print_info(&info);
                println!("ok: {}", pkg.display());
            })
        }
        _ => usage(),
    };
    if let Err(e) = result {
        eprintln!("ps4-app-pkg: {e}");
        std::process::exit(1);
    }
}
