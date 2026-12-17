//! The conversion on a computer: the verified ffmpeg, as a child process. It reads the clip once
//! first (`-i` alone), for its length and whether its picture is HDR: an H.264 file takes the
//! normal range only, and HDR squeezed into it without tone mapping looks washed out.

use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde_json::json;

use super::{failure, Control, Failure};
use crate::ffmpeg_tool::{self, FfmpegCmd};

pub(super) fn status() -> serde_json::Value {
    let ff = ffmpeg_tool::status_json();
    let have = ff["installed"] == true;
    json!({ "available": have, "by": have.then_some("ffmpeg"), "ffmpeg": ff })
}

#[derive(Debug, Default, PartialEq)]
struct Clip {
    seconds: Option<f64>,
    hdr: bool,
    audio: bool,
    video: bool,
}

/// What `ffmpeg -i <clip>` says about it.
fn read_clip(text: &str) -> Clip {
    let mut c = Clip::default();
    for line in text.lines() {
        let l = line.trim();
        if let Some(d) = l.strip_prefix("Duration: ") {
            let d = d.split(',').next().unwrap_or("");
            let mut s = 0.0;
            let mut ok = true;
            for p in d.split(':') {
                match p.parse::<f64>() {
                    Ok(v) => s = s * 60.0 + v,
                    Err(_) => ok = false,
                }
            }
            c.seconds = (ok && s > 0.0).then_some(s);
        } else if l.starts_with("Stream #") && l.contains(" Video: ") {
            c.video = true;
            c.hdr |= l.contains("smpte2084") || l.contains("arib-std-b67");
        } else if l.starts_with("Stream #") && l.contains(" Audio: ") {
            c.audio = true;
        }
    }
    c
}

fn args(clip: &Clip) -> Vec<&'static str> {
    let mut a = vec!["-map", "0:v:0"];
    if clip.audio {
        a.extend(["-map", "0:a:0", "-c:a", "aac", "-b:a", "192k"]);
    }
    if clip.hdr {
        a.extend([
            "-vf",
            "zscale=t=linear:npl=203,format=gbrpf32le,tonemap=hable:desat=0,\
             zscale=p=bt709:t=bt709:m=bt709:r=tv,format=yuv420p",
        ]);
    }
    a.extend([
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "20",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "-f",
        "mp4",
    ]);
    a
}

fn command(ff: &FfmpegCmd) -> std::process::Command {
    let mut c = ff.command().into_std();
    c.args(["-hide_banner", "-nostdin", "-y"])
        .stdin(Stdio::null())
        .stderr(Stdio::piped());
    c
}

pub(super) fn convert(src: &Path, part: &Path, ctl: &Control) -> Result<(), Failure> {
    let ff = ffmpeg_tool::find().ok_or_else(|| failure("unavailable", "no ffmpeg"))?;
    // Exits 1 (no output named) after printing what the file holds.
    let probe = command(&ff)
        .arg("-i")
        .arg(src)
        .stdout(Stdio::null())
        .output()
        .map_err(|e| failure("convert", format!("ffmpeg did not start: {e}")))?;
    let clip = read_clip(&String::from_utf8_lossy(&probe.stderr));
    if !clip.video {
        return Err(failure("unreadable", "no picture in the clip"));
    }
    let mut child = command(&ff)
        .args([
            "-loglevel",
            "error",
            "-progress",
            "pipe:1",
            "-nostats",
            "-i",
        ])
        .arg(src)
        .args(args(&clip))
        .arg(part)
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|e| failure("convert", format!("ffmpeg did not start: {e}")))?;
    let errors = child.stderr.take().map(|mut e| {
        std::thread::spawn(move || {
            let mut s = Vec::new();
            let _ = e.by_ref().take(16 * 1024).read_to_end(&mut s);
            // Read on, or a chatty failure would block on a full pipe.
            let _ = std::io::copy(&mut e, &mut std::io::sink());
            String::from_utf8_lossy(&s).into_owned()
        })
    });
    let total = clip.seconds;
    let out = child.stdout.take();
    let ended = std::thread::scope(|s| {
        s.spawn(move || {
            for line in out.into_iter().flat_map(|o| BufReader::new(o).lines()) {
                let Ok(line) = line else { break };
                if let (Some(us), Some(t)) = (line.strip_prefix("out_time_us="), total) {
                    if let Ok(us) = us.trim().parse::<f64>() {
                        ctl.progress(us / 1e6, t);
                    }
                }
            }
        });
        loop {
            match child.try_wait() {
                Ok(Some(st)) => return Ok(st),
                Ok(None) if ctl.stopped() => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(failure("stopped", ""));
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(100)),
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(failure("convert", e.to_string()));
                }
            }
        }
    });
    let text = errors.and_then(|t| t.join().ok()).unwrap_or_default();
    if ended?.success() {
        return Ok(());
    }
    let code = if text.contains("No space left") {
        "disk"
    } else {
        "convert"
    };
    Err(failure(code, text.trim().to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_clip_is_read_from_what_ffmpeg_prints() {
        let sdr = "Input #0, matroska,webm, from 'a.webm':\n  Duration: 00:01:05.50, start: 0.000000, bitrate: 9 kb/s\n  \
                   Stream #0:0: Video: vp9 (Profile 0), yuv420p(tv, bt709), 1920x1080, 60 fps\n  \
                   Stream #0:1: Audio: opus, 48000 Hz, stereo, fltp\nAt least one output file must be specified\n";
        assert_eq!(
            read_clip(sdr),
            Clip {
                seconds: Some(65.5),
                hdr: false,
                audio: true,
                video: true
            }
        );
        let hdr = "  Duration: N/A, start: 0\n  Stream #0:0(eng): Video: vp9 (Profile 2), yuv420p10le(tv, bt2020nc/bt2020/smpte2084), 3840x2160\n";
        let c = read_clip(hdr);
        assert_eq!(
            c,
            Clip {
                seconds: None,
                hdr: true,
                audio: false,
                video: true
            }
        );
        assert!(args(&c).iter().any(|a| a.contains("tonemap")));
        assert!(!args(&c).contains(&"aac"));
        assert_eq!(read_clip("a.webm: Invalid data found"), Clip::default());
    }

    /// With a real ffmpeg (`PS5UPLOAD_FFMPEG`, or Go live's): a made-up clip, SDR and HDR, comes
    /// out as H.264 + AAC of the same length. Skipped without one.
    #[test]
    fn a_real_clip_becomes_an_mp4() {
        let Some(ff) = ffmpeg_tool::find() else {
            eprintln!("skipped: no ffmpeg here");
            return;
        };
        let d = std::env::temp_dir().join(format!("ps5u-mp4-real-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        // The build's VP9 encoder is 8-bit only: the HDR clip is 10-bit H.265 (the container is
        // read by its content, and the conversion does not care which codec it decodes).
        for (name, coder) in [
            ("sdr", "-c:v libvpx-vp9 -b:v 300k -pix_fmt yuv420p -f webm"),
            (
                "hdr",
                "-vf setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv \
                 -c:v libx265 -preset ultrafast -pix_fmt yuv420p10le -f matroska",
            ),
        ] {
            let clip = d.join(format!("{name}.webm"));
            let made = command(&ff)
                .args(["-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=2"])
                .args(["-f", "lavfi", "-i", "sine=d=2:r=48000"])
                .args(["-c:a", "libopus"])
                .args(coder.split_whitespace())
                .arg(&clip)
                .output()
                .unwrap();
            assert!(
                made.status.success(),
                "{}",
                String::from_utf8_lossy(&made.stderr)
            );
            let before = command(&ff).arg("-i").arg(&clip).output().unwrap();
            let before = read_clip(&String::from_utf8_lossy(&before.stderr));
            assert_eq!(before.hdr, name == "hdr");
            let ctl = Control::default();
            let out = super::super::convert(&clip, true, &ctl, convert).unwrap();
            assert!(!clip.exists());
            assert!(
                ctl.percent().is_some_and(|p| p > 90.0),
                "{:?}",
                ctl.percent()
            );
            let p = command(&ff).arg("-i").arg(&out).output().unwrap();
            let text = String::from_utf8_lossy(&p.stderr).into_owned();
            let c = read_clip(&text);
            assert!(c.seconds.is_some_and(|s| (1.9..2.2).contains(&s)), "{text}");
            assert!(
                text.contains("h264") && text.contains("yuv420p") && text.contains("aac"),
                "{text}"
            );
            assert!(!c.hdr, "{text}");
        }
        std::fs::remove_dir_all(&d).unwrap();
    }
}
