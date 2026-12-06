# PS4 spike: PS5Upload Play as a PS4 package (not for release)

Question: can PS5Upload Play be built as a PS4 app (fPKG) and run, first on a PS5 through
backward compatibility, later on a PS4? This page is the spike's record (branch `spike-play-ps4`, merged into `ps4-full` with WebRTC,
room voice and the PS5 check on 2026-12-06).

## How to build

```
make -C apps/play app                      # the PS5 build: makes build/assets (font, art, translations)
make -C apps/play ps4-spike OO_PS4_TOOLCHAIN=/path/to/OpenOrbis/PS4Toolchain PS4_OUT=/scratch/ps4
make -C apps/play ps4-pkg OO_PS4_TOOLCHAIN=... PS4_OUT=/scratch/ps4   # only the package, from play.elf
make -C apps/play unit                     # host tests; build/host-tests/test_ps4 checks the PS4 picture conversion and the controller mapping
```

**Never install or launch this package on the owner's PS5s.** Launching any PS4 fake package
there (FW 13.60, kstuff-ng 1.02) powers the console off (below). Check it without a console
(`ps4-app-pkg check`), and run it only on a real PS4.

`make unit` builds `test_ps4` twice: for the host (the scalar picture rows) and as
`test_ps4_btver2` with `-march=btver2` (the SSE4.1 rows; on an Apple Silicon Mac it is an x86_64
binary run under Rosetta; other non-x86 hosts skip it).

- Toolchain: the OpenOrbis PS4 Toolchain release v0.5.4, `toolchain-llvm-18.tar.gz`, from the
  project's GitHub releases. Its published sha256 is
  `3c7cd5bb593ca74fa1c13fd59f3938dc0fc07985167f7275063019e63abe4526`, and the download matched it.
- Stage `compile` runs in the play build image (clang-18, lld-18). Target
  `x86_64-pc-freebsd12-elf -march=btver2` (Jaguar has AVX and F16C, no AVX2 or FMA), with
  OpenOrbis's musl headers, libc++ and the libkernel/libSce* import stubs, and its `link.x`.
- Stage `pkg` (`make ps4-pkg`, `tools/ps4-spike.sh pkg`) runs on the host, no container (macOS,
  or x86_64 Linux; needs cargo):
  1. The toolchain's `create-fself` (`bin/macos/create-fself-macos`, x86_64, Rosetta on Apple
     Silicon; `bin/linux/create-fself` on Linux) turns `play.elf` into the fake-signed
     `eboot.bin` (paid 0x3800000000000011). It is still needed: it converts the ELF into the
     PS4's own executable form (its dynamic tables), which our `fself.rs` does not do (that
     wraps executables already in that form, for PS5 games). It is run on the relative path
     `play.elf`, because it writes the input path into its output.
  2. The folder `$PS4_OUT/pkg`: `eboot.bin`, `sce_sys/icon0.png` (the PS5 app's), the samples'
     `sce_sys/about/right.sprx` and `sce_module/` (libc.prx, libSceFios2.prx), as every
     OpenOrbis sample has, and `assets/`.
  3. `sce_sys/param.sfo` by our code: `cargo run -p ps5upload-fpkg --bin ps4-app-pkg -- sfo`
     (`ps4_app_pkg::param_sfo`): APP_TYPE 1, APP_VER/VERSION `00.01`, ATTRIBUTE 0, CATEGORY `gd`,
     CONTENT_ID, DOWNLOAD_DATA_SIZE 0, SYSTEM_VER 0, TITLE, TITLE_ID. Byte for byte what
     `PkgTool.Core sfo_new` + `sfo_setentry` wrote for the spike (a test checks it).
  4. The package by our writer: `ps4-app-pkg build` (`ps4_app_pkg::build`, which uses
     `ps4_pkg_write`, the writer Convert uses for PS4 games). It refuses an `eboot.bin` that is not
     a PS4 SELF, writes `<content id>.pkg.partial`, reads it back with our PS4 reader and compares
     every file's SHA-256, then renames it and checks content id, title id and CATEGORY.
     `ps4-app-pkg check <pkg> --content-id ...` repeats the check and lists the files.
- No nptitle.dat, npbind.dat or trophies: the app uses no PSN services. The writer makes the
  licence (license.dat/info), keystone and PlayGo files itself, as `pkg_build` does.
- Output: `$PS4_OUT/UP9000-FAKE99262_00-PS5UPLOADPLAYPS4.pkg` (about 35.5 MB with the menu music
  and the WebRTC library). Title id `FAKE99262`, name "PS5Upload Play PS4", APP_VER/VERSION
  `00.01`, category `gd`. (Earlier spike packages were `IV0000-...`, "PS5Upload Play (PS4 test)".)
  The in-app version string is `ps4-test-0.1`.
- Checked on 2026-12-05 without a console: `make ps4-spike` built the package (33,161,216
  bytes); `ps4-app-pkg check` and a separate extraction with our reader gave all 39 files, every
  file of the folder with the same bytes, content id `IV0000-FAKE99262_00-PS5UPLOADPLAYPS4`,
  TITLE_ID `FAKE99262`, CATEGORY `gd`. Against the earlier package (Docker, `create-gp4` +
  `PkgTool.Core pkg_build`): `play.elf` is the same; `eboot.bin` differs only in the input path
  `create-fself` writes into it (`play.elf`, was `/out/play.elf`); `param.sfo` and
  `playgo-chunk.dat` only in the build date (and `playgo-chunk.sha`, their hashes); the old one
  also had five empty folders (`assets/audio`, `fonts`, `images`, `misc`, `videos`) that
  `create-gp4` always adds. Not installed or launched anywhere.

## What compiled

Everything the PS5 build compiles except `src/ps5/` (`src/pad/` is shared) compiles for the PS4 with **0 errors and 0
warnings** (with `-Wall -Wextra`), and links into one ELF:

| part | files | result |
| --- | --- | --- |
| core | 14 | ok |
| net | 7 (+ tls_roots.c) | ok |
| ui | 3 | ok |
| app | 16 | ok |
| libopus 1.5.2 (fixed point) | 129 | ok |
| BearSSL | 293 | ok |
| qrcodegen | 1 | ok |
| src/pad (shared with the PS5) | 1 | ok |
| src/ps4 (new) | 8 .cpp + emutls.c | ok |
| src/voice (shared with the PS5) | 2 | ok |
| the WebRTC library (`rtc/`, Rust) | 1 staticlib | ok |

Every import of the linked ELF is checked on every build (`tools/ps4-preflight.py`, below).

## WebRTC on the PS4 (2026-12-06; built, not run)

The PS4 app joins rooms over the internet by itself, as the PS5 app does (docs/ROUTES.md): the
same WebRTC library (`rtc/`, str0m 0.26), the same `src/net/rtc.cpp` and `app/guest_rtc.cpp`;
`route_pick.cpp` offers the WebRTC way on every build (the PS4-only "only reachable over the
internet" message and its fallbacks are gone; a WebRTC failure says what failed, as on the PS5).

- Built in `tools/ps4-spike.sh compile`, in the play build image, with the PS5 build's command
  (`tools/build-in-container.sh`): `cargo build --release --target x86_64-unknown-freebsd
  -Z build-std=std,panic_abort -Z panic-immediate-abort`, RUSTFLAGS `-Z tls-model=emulated
  -C panic=immediate-abort --cfg getrandom_backend="custom"`, plus `-C target-cpu=btver2` (Jaguar).
  Into `$PS4_OUT/rtc`; `CARGO_HOME` is `$PS4_OUT/cargo` (seeded from the PS5 build's downloads).
- Why the FreeBSD target fits: OpenOrbis's `libc.a` is musl, but its threads, clocks, errno
  (`__errno_location` calls libkernel's `__error`) and sockets are libkernel's, i.e. FreeBSD's ABI,
  which is what Rust's std for FreeBSD expects. The library's imports after linking, all
  libkernel's: `__error`, `_umtx_op`, `clock_gettime` (Rust passes FreeBSD's CLOCK_MONOTONIC = 4,
  the right id for libkernel), `pthread_getthreadid_np`, `pthread_key_create`,
  `pthread_key_delete`, `pthread_setspecific`. Its libc calls (malloc, posix_memalign, memcpy,
  strerror_r, log, pow, ...) come from musl's `libc.a`, linked in.
- Two things OpenOrbis does not have, now the app's own:
  - `__emutls_get_address` (`src/ps4/emutls.c`): emulated TLS, compiler-rt's scheme (an index per
    variable, a per-thread array in a libkernel pthread key, freed at thread end). It uses no
    `pthread_once` or mutex: musl's headers size those types differently from libkernel's. Tried
    off the console with 16 threads x 100,000 updates of four thread-local variables (initial
    value, zeroed, 100 bytes, 64-byte aligned): no mix-ups (x86 Linux, clang `-femulated-tls`).
  - `arc4random_buf` (`src/ps4/rtc_glue.cpp`): std's hash-map keys only; from `kern.arandom` (the
    app's `secure_random`), else the app's own mixer. The library's keys and certificates come
    from `prtc_platform_random`, as on the PS5.
- The import check, `tools/ps4-preflight.py` (run by `ps4-spike.sh` after linking): each import of
  `play.elf` must be exported by one of the modules it links (OpenOrbis's stubs: libkernel,
  libSceNet, libSceSysmodule, libSceUserService, libSceSystemService, libSceVideoOut, libScePad,
  libSceVideodec2, libSceAudioOut, libSceAudioIn), and an undefined weak symbol fails it (it
  would be called at address 0). 2026-12-06: 114 imports, 7 of them the WebRTC library's,
  0 missing.
- Size: `play.elf` went from 1.7 MB to 4.7 MB; the package from 33 MB to 35.5 MB.

Untested (needs a PS4): that the app starts with the library in; emulated TLS over libkernel's
pthread keys; `_umtx_op`; UDP to the internet from a PS4 app (STUN, ICE, DTLS through a home
router); the AES-GCM and SCTP rate on a 1.6 GHz Jaguar next to the picture decode.

## Room voice on the PS4 (2026-12-06; built, not run)

`src/ps5/voice.cpp` and `mic.cpp` moved to `src/voice/` (`voice_io.cpp`, `mic.cpp`) and are
built for both consoles unchanged: the microphone on a thread of its own through libSceAudioIn
(the voice-chat port, 16 kHz mono, 256-sample grains, opened only while the mic is switched on
in a room and the app is in front), Opus at 24 kb/s in 20 ms frames (12 kb/s in 40 ms when the
engine says so), the voice-activity gate for open mic, the host's mute, the others' voices
decoded and mixed into `src/ps4/sound.cpp`'s output with the game's sound dipped under them,
volume and mute per person, and the speaking indicator. `sound.cpp` also checks for a headset
every 2 s (`sceAudioOutGetPortState`, bit 0x40), as on the PS5: open mic needs one.

The one difference: **no push-to-talk button.** The DualShock 4's SHARE is the PS4's and never
reaches an app, so `platform::kTalkButton` is false on the PS4 and the Room menu's mic switch is
the talk switch ("While my mic is on"), as on a PS5 where the host lets the game have Create.

Untested (needs a PS4): `sceAudioInOpen(user, 0, 0, 256, 16000, 0)` on a PS4 (the PS5's
parameters; public PS4 sources give the same for the voice port), with the DualShock 4's own mic
and a headset on its jack; `sceAudioInGetSilentState`; the headset bit; the Opus encoder's CPU
time on a Jaguar beside the decode.

## The PS5 check (2026-12-06; built, not run)

A PS5 installs PS4 packages and opens them in its PS4 mode. At start the PS4 app reads the CPU
with CPUID (`src/ps4/console.cpp`, an instruction, no system call, logged as `cpu: ...`): every
PS4 and PS4 Pro has AMD Jaguar cores, family 16h; a PS5 has Zen 2, family 17h. Anything but an
AMD family 16h gets a screen in the console's language, "This is PS5Upload Play for PS4, and this
console is a PS5 ...", and the app closes on ✕ or ○; nothing else starts (no network, rooms or
sound). The family arithmetic is tested on the host (`test_ps4`).

Not known: whether a PS5's PS4 mode reports its own CPU to a PS4 app or a Jaguar. If it reports
a Jaguar, the check lets the app run there, as before. No other signal was found to be reliable
without a PS5 to look at: OpenOrbis's libkernel has no `sceKernelIsProspero`-style call, and
`sceKernelGetCompiledSdkVersion` is the app's own SDK, not the console's. And it cannot help
where the console powers off at launch (below): that happens before the app starts.

## What needed `#ifdef`s

Only small ones, all `PLAY_PS4` next to the existing `PLAY_PS5`:

- `net/net.cpp`, `net/hub.cpp`: non-blocking sockets through `SO_NBIO`, `sceNetInit`,
  `sceKernelUsleep`, no `getaddrinfo` (same as the PS5).
- `net/net.cpp` `now_us`: OpenOrbis's headers are musl's (CLOCK_MONOTONIC = 1) while
  `clock_gettime` is libkernel's (FreeBSD ids: 1 is CLOCK_VIRTUAL, 4 is CLOCK_MONOTONIC), so the
  PS4 build passes 4.
- `net/tls.cpp`: random numbers from `kern.arandom`, names through `sceNetResolver*` (same as the
  PS5).
- `app/platform.hpp`: `kTalkButton` (false: the DualShock 4 has no talk button for an app).
- Compiler flags: `-D_DEFAULT_SOURCE` (musl hides `usleep`/`nanosleep`/clock ids under
  `-std=c++20` otherwise); no `-mavx2 -mfma`.

## The PS4 platform layer (`src/ps4`)

- `display.cpp`: `sceVideoOutOpen`, three linear 1920x1080 A8R8G8B8 sRGB framebuffers in
  write-combined direct memory, flip with vsync; before drawing, it waits (on the flip event) until
  at most one flip is pending. The app's canvas is R,G,B,A in memory, so red and blue are swapped
  while copying. The copy, and the game picture's conversion, are split over the caller and three
  worker threads, as on the PS5. The overlay bands (chat, toasts) are blended over game pictures.
- `nv12.cpp`: decoded NV12 to A8R8G8B8, BT.709 limited range with the PS5's integer formula,
  respecting the decoder's pitch. Pictures smaller than the screen are scaled to fill it by nearest
  sample, as on the PS5; each source row is converted once even when the scale repeats it (a 720p
  picture costs 0.9 M conversions, not 2 M). Built with `-march=btver2` (Jaguar: SSE4.1 and AVX,
  no AVX2 or FMA) the rows go 8 pixels a step with SSE4.1 (`pmaddwd`, saturating packs), the
  scalar integer formula exactly; the scalar path stays for other builds. Tested on the host:
  `tests/test_ps4.cpp` checks every Y with every U,V pair, and rows of widths 1-70 at odd
  offsets, SSE4.1 against scalar, bit for bit (in `test_ps4_btver2`). Not timed on a PS4.
- `video.cpp`: the game picture, modelled on `src/ps5/video.cpp`: a queue of access units from
  the network thread, one libSceVideodec2 decoder (module 0xCF, as the PS5's 207), depth 1, the
  parameter sets in front of each keyframe, keyframe waits, skip to the newest when behind, a
  rebuild after five errors in a row, the same stats. **H.264 only**: the hello tells the engine
  `hevc:false, main10:false` (`app/guest.cpp`, `PLAY_PS4`), so an HEVC session gets the engine's
  codec warning and shows no picture. The libSceVideodec2 structures are shared with the PS5 build
  (`src/ps5/vdec2.hpp`, moved out of `src/ps5/sys.hpp` unchanged).
- `sound.cpp`: `src/ps5/sound.cpp` without the room's voices and the headset check:
  `sceAudioOutOpen` (256 frames, 48 kHz, S16 stereo), the game's Opus through the jitter buffer,
  menu music (`music.pcm`, now in the package) and button sounds.
- `mem.cpp`: direct memory, as `src/ps5/mem.cpp`.
- The controller is the PS5's own thread, now shared: `src/pad/padio.cpp` (moved from
  `src/ps5/`), with the mapping in `src/core/padmap.cpp` (tested on the host). One thread reads
  `scePadRead` every 4 ms for the menus (held and pressed bits, the left stick as the d-pad, "the
  system has the pad" from the intercepted bit); while joined it sends the pad to the host as the
  PS5 does (buttons through the held chords, sticks, triggers, up to two touches scaled to
  1920x1080, gyro and acceleration; on a change, motion alone every 8 ms, a heartbeat every
  100 ms; "nothing pressed" once while the system or the Room menu has the pad), applies the
  host's rumble (`scePadSetVibration`) and light bar (`scePadSetLightBar`, reset when leaving),
  and seats the other signed-in users' controllers on connections of their own, as the PS5 build
  does (integration design (d); not local multi-player in one window, #1075). The only
  difference: `scePadSetVibrationMode` is the PS5's only, so the PS5 passes it in
  `padio::Options` and the PS4 passes nothing. `tests/test_ps4.cpp` takes a DualShock 4 sample
  laid out byte by byte as the PS4's ScePadData through to the engine's pad frame.
- `platform.cpp`: `sceUserServiceInitialize` / `GetInitialUser` / `GetUserName`, the system
  language, files under `/data/ps5upload-play`, assets from `/app0/assets`, and `main`.
- Room voice: `src/voice/` (shared with the PS5), below. No-op: the power tick.

### Video and sound: written, built, not run (2026-12-05)

**Not run on a PS4 yet** (nor on a PS5: launching any PS4 fPKG powers our PS5 off, see below).
Everything here compiles with 0 errors and 0 warnings and links; the package builds. What is only
assumed, to check first on a real PS4 (each is logged):

- The libSceVideodec2 structures: the same as the PS5's (the sizes the shadPS4 emulator uses for
  PS4 games agree). If the output structure is the older, shorter one, `frame_pitch_in_bytes` is 0
  and the pixel pitch is used.
- The memory types: Onion (cached, type 0) for the decoder's CPU memory, CPU+GPU memory, its
  pictures (the CPU reads them for the conversion) and the access units; Garlic (write-combined,
  type 3) for its GPU memory. The PS5 uses type 12 for all of them, which the PS4 does not have.
- The H.264 level: it asks for 5.2 (as the PS5), then 5.1, then 4.2 if creating fails.
- That the pictures are linear NV12 with the chroma plane right after the reported height (as
  measured on the PS5). The first picture's size, format and pitch are logged.
- That `libSceVideodec2` resolves after `sceSysmoduleLoadModule(0xCF)` (the ELF imports it).
- Speed: the conversion is 4 threads of SSE4.1 rows on a 1.6 GHz Jaguar, plus the hardware
  decode. The log's `stats:` line every 10 s gives decode and convert times; 1080p60 may not
  keep up, 720p (the likely PS4 stream) has the better chance.

### The controller: written, built, not run (2026-12-05)

**Not run on a PS4 yet.** The PS4 build streams the pad, takes the host's rumble and light bar,
and seats other controllers, all with the PS5's code; it compiles with 0 warnings, links (the
ELF imports `scePadSetVibration`, `scePadSetLightBar`, `scePadResetLightBar`,
`scePadSetMotionSensorState`, `scePadGetControllerInformation`, `scePadClose`,
`sceUserServiceGetLoginUserIdList`, all in OpenOrbis's stubs) and the package builds. Assumed, to
check first on a real PS4:

- ScePadData is the PS5's 120-byte layout, with acceleration (g) at 0x1c and angular velocity
  (rad/s) at 0x28. OpenOrbis's `OrbisPadData` names these two the other way round (`vel`, then
  `acell`); if the console agrees with OpenOrbis, the host gets gyro and acceleration swapped (a
  game's motion aiming would move with tilt, not turn). Check: hold the pad still; acceleration
  reads about 1 g on one axis and the gyro about 0.
- `scePadGetControllerInformation` puts the touchpad's resolution at bytes 4-7 (the DualShock 4
  is expected to say about 1920x943). The log line `pad: touchpad WxH (info rc)` shows it; if it
  stays 1920x1080, touches near the bottom edge never reach the host's bottom rows.
- The DualShock 4's SHARE button is the system's and never reaches an app, so a PS4 guest has
  no Create bit (the host never sees Create; push-to-talk on Create has nothing to hold). The PS
  button goes through the held chord, as on the PS5.
- `scePadSetVibration`'s two bytes are {large (left), small (right)} motor, 0-255, as the host
  sends them. The log shows the first five calls and the `stats:` line counts them.
- An app may set the light bar (`scePadSetLightBar`), and `scePadResetLightBar` gives it back to
  the user's colour.
- Other signed-in users: `sceUserServiceGetLoginUserIdList` lists up to 4 ids on the PS4 (the
  buffer has room for 64), and `scePadOpen(user, 0, 0, NULL)` opens each one's pad from this
  app. The log says `pad: another user ... open`.
- The intercepted bit (0x80000000) marks the system's samples, as on the PS5.
- `scePadSetMotionSensorState(handle, true)` turns the motion sensors on (logged).

## On the PS5 (Pro, FW 13.60, kstuff-ng 1.02) — 2026-12-02

- **Install: yes.** `POST /api/pkg/install` with the pkg from `~/Downloads` (route `stream`,
  package type `PS4GD`). The console registered it: `apps/installed` listed `FAKE99262`
  "PS5Upload Play (PS4 test)". The engine's verify step was still waiting for
  `/user/app/FAKE99262/app.pkg` when the launch was sent (it looks for the PS5 layout; whether
  a PS4 install leaves that file was not checked).
- **Launch: the console went down.** `POST /api/ps5/app/launch {"title_id":"FAKE99262"}` at
  15:22:47 local: the helper stopped answering (12 s), the Remote Play stream stopped (15 s
  without data), and the Pro then answered neither ping nor the helper ports. ARP still knew
  its address; the Fat and the router answered. The syslog could not be read afterwards. The
  syslog and klog read before the install were flooded with ShellCore memory reports; they
  showed `kstuff.elf` resident, but no "FPKG patch installed" line was in the window.
- No picture of the app: the last Remote Play frame (before launch) is the home screen,
  `shot-0-home.png` in the session scratchpad.

What is proven: the package builds and installs, and the console stopped answering within
about 15 s of the launch call. What is not known: whether our eboot ran at all. Candidates,
none proven:
1. kstuff-ng 1.02 failing on this fself (OpenOrbis `create-fself` output) when the PS4 loader
   asks for it to be decrypted, taking the kernel down (the console is fully off, not hung in
   userland).
2. The helper's launch path for a PS4 title (sceLncUtilLaunchApp / the ShellUI fallback; see
   the 2026-11-27 lesson about a test launch restarting ShellUI).
3. Our code (direct memory, video out) — least likely to stop the whole console: a PS4 app
   crashing normally just ends with an error dialog.

To tell them apart next time: launch an untouched OpenOrbis sample fPKG (`hello_world`) the
same way. If that also takes the console down, it is the fself/kstuff path or the launch route,
not Play. Launching from the home screen by hand (not the helper's route) separates 1 from 2.

### Cause test (2026-12-02, 17:03, same Pro)

Setup: the Pro freshly powered on, kstuff-ng 1.02 logged "FPKG patch installed successfully",
ShadowMount+ and the helper running, no game open. Syslog and klog were polled once a second
from before the launch, so the last lines before the power-off were kept.

- The **stock OpenOrbis v0.5.4 `hello_world` sample** (release checksum checked; only the title
  id changed, to `FAKE99263`; packaged with the toolchain's own `create-fself` and
  `PkgTool.Core`) installed fine and showed on the home screen as a PS4 tile.
- **Launched by hand**: ✕ on its home-screen tile through Remote Play. The helper's launch route
  was not used.
- **The console powered off again.** The helper stopped answering at once, ping failed within
  about 10 s, Remote Play was lost at about 17 s. The console was fully off, not in rest mode.
- Last syslog lines: `launchApp(FAKE99263)` (BIG_APP, category `gd`) -> `BeginAppMount` ->
  `launch bigapp: category 0x0000f000` -> `PrepareProcessLaunchDir()` ->
  `[PlayGoCore][GetPfsBitmapInfoToMountHdd] end (FAKE99263, 0x00000000)`. Nothing after that.
  It goes down while the app's package file system is being mounted, before any app process
  exists.

Conclusion: the cause is **not** Play's code (the stock sample does the same, and the eboot is
never started), and **not** PS5Upload's launch route (a launch by hand does the same). Launching
an OpenOrbis PS4 fPKG powers this PS5 (FW 13.60, kstuff-ng 1.02) off at the mount step. The
likely cause is how the kernel, with kstuff's FPKG patch, handles a PS4 fake package's file
system on 13.60. This is not proven, and it is outside this repo. Candidate 2 above is ruled out,
and the 2026-11-27 ShellUI lesson does not apply here. No fix branch was made for the launch
route: it does not cause this.

## Blockers

- The launch-time power-off above: any PS4 fPKG launch on this 13.60 console with kstuff-ng 1.02.
  The PS4 guest cannot be tested on a PS5 until kstuff supports PS4 fake packages on 13.60;
  testing on a real PS4 is the other way forward.
- Video and sound: written (above), not run anywhere yet.
- Room voice and WebRTC: written and built (above), not run anywhere yet.
- Speed: a real PS4 (1.6 GHz Jaguar) will be slower than the PS5 in PS4 mode; any decode-time
  number measured on a PS5 says little about a PS4.

## Next steps and estimate

1. Find the power-off cause (sample fPKG test, launch by hand, read the console's crash log
   after it is back): 0.5 day with the owner at the console.
2. Home screen on screen and the pad working (this layer, once it runs): 0.5-1 day. The pad to
   the host, rumble, light bar and other controllers are written (2026-12-05, the PS5's code);
   check the controller assumptions above.
3. sceVideodec2 H.264 decode + NV12 to RGB on the CPU: written (2026-12-05), with SSE4.1 rows;
   on a real PS4, check the assumptions listed above from the log, then speed (the GPU, if 4
   threads of SSE4.1 rows are still too slow): 1-3 days with the console.
4. sceAudioOut sound and game audio: written (2026-12-05); check on a PS4: 0.5 day.
5. Mic / room voice: written (2026-12-06, the PS5's code); check on a PS4: 0.5 day.
5b. WebRTC across the internet: written (2026-12-06); check against a room on the internet: 0.5-1 day.
6. A real PS4 for testing (BC on the PS5 is not the same hardware, firmware or loader).

Refined estimate for a usable PS4 guest (home, join, picture, sound, pad; no voice): about
1.5-2 weeks of work after the power-off cause is known, most of it the decoder and its speed.
