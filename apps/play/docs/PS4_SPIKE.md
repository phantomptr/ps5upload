# PS4 spike: PS5Upload Play as a PS4 package (not for release)

Question: can PS5Upload Play be built as a PS4 app (fPKG) and run, first on a PS5 through
backward compatibility, later on a PS4? This page is the spike's record. Branch `spike-play-ps4`
only.

## How to build

```
make -C apps/play app                      # the PS5 build: makes build/assets (font, art, translations)
make -C apps/play ps4-spike OO_PS4_TOOLCHAIN=/path/to/OpenOrbis/PS4Toolchain PS4_OUT=/scratch/ps4
make -C apps/play unit                     # host tests; build/host-tests/test_ps4 checks the PS4 picture conversion
```

- Toolchain: the OpenOrbis PS4 Toolchain release v0.5.4, `toolchain-llvm-18.tar.gz`, from the
  project's GitHub releases. Its published sha256 is
  `3c7cd5bb593ca74fa1c13fd59f3938dc0fc07985167f7275063019e63abe4526`, and the download matched it.
- Stage `compile` runs in the play build image (clang-18, lld-18). Target
  `x86_64-pc-freebsd12-elf -march=btver2` (Jaguar has AVX and F16C, no AVX2 or FMA), with
  OpenOrbis's musl headers, libc++ and the libkernel/libSce* import stubs, and its `link.x`.
- Stage `pkg` runs in `ubuntu:20.04` (amd64; PkgTool.Core needs libssl1.1). It uses
  `create-fself` (paid 0x3800000000000011), `PkgTool.Core sfo_*`, `create-gp4` and `pkg_build`.
- Output: `IV0000-FAKE99262_00-PS5UPLOADPLAYPS4.pkg` (about 33 MB with the menu music). Title id `FAKE99262`, name
  "PS5Upload Play (PS4 test)", APP_VER/VERSION `00.01`, category `gd`. The in-app version string
  is `ps4-test-0.1`. The PS5 app's icon0.png is reused. The samples' `sce_module` (libc.prx,
  libSceFios2.prx) and `about/right.sprx` are included, as every OpenOrbis sample does.

## What compiled

Everything the PS5 build compiles except `src/ps5/` compiles for the PS4 with **0 errors and 0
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
| src/ps4 (new) | 7 .cpp + rtc_off.c | ok |

The WebRTC library (`apps/play/rtc`, Rust) is left out: `src/ps4/rtc_off.c` answers its C calls
with "not available", and `route_pick.cpp` never offers the WebRTC route. The engine's bridge is
the internet way on the PS4.

## What needed `#ifdef`s

Only small ones, all `PLAY_PS4` next to the existing `PLAY_PS5`:

- `net/net.cpp`, `net/hub.cpp`: non-blocking sockets through `SO_NBIO`, `sceNetInit`,
  `sceKernelUsleep`, no `getaddrinfo` (same as the PS5).
- `net/net.cpp` `now_us`: OpenOrbis's headers are musl's (CLOCK_MONOTONIC = 1) while
  `clock_gettime` is libkernel's (FreeBSD ids: 1 is CLOCK_VIRTUAL, 4 is CLOCK_MONOTONIC), so the
  PS4 build passes 4.
- `net/tls.cpp`: random numbers from `kern.arandom`, names through `sceNetResolver*` (same as the
  PS5).
- `app/route_pick.cpp`: no WebRTC route.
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
  picture costs 0.9 M conversions, not 2 M). Plain C++ (no SIMD intrinsics; Jaguar has SSE4.1/AVX
  but no AVX2/FMA, and the build uses `-march=btver2`). Tested on the host: `tests/test_ps4.cpp`.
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
- `pad.cpp`: `scePadInit`/`scePadOpen` for the initial user, a thread reading `scePadRead` every
  8 ms; held and pressed bits with the left stick as the d-pad, and "system has the pad" from
  the intercepted bit. The libScePad bits are the same as the PS5's.
- `platform.cpp`: `sceUserServiceInitialize` / `GetInitialUser` / `GetUserName`, the system
  language, files under `/data/ps5upload-play`, assets from `/app0/assets`, and `main`.
- Stubs (log once, do nothing): microphone and room voice, streaming the pad to a host,
  rumble/light, more controllers, power tick.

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
- Speed: the conversion is 4 threads of scalar code on a 1.6 GHz Jaguar, plus the hardware
  decode. The log's `stats:` line every 10 s gives decode and convert times; 1080p60 may not
  keep up, 720p (the likely PS4 stream) has the better chance.
- Rumble and light stay stubbed; the microphone and room voice are for later
  (`sceAudioIn` + libopus encode, as `src/ps5/mic.cpp` / `voice.cpp`).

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
- Room voice: `sceAudioIn` + libopus encode not ported (libopus builds already).
- Speed: a real PS4 (1.6 GHz Jaguar) will be slower than the PS5 in PS4 mode; any decode-time
  number measured on a PS5 says little about a PS4.

## Next steps and estimate

1. Find the power-off cause (sample fPKG test, launch by hand, read the console's crash log
   after it is back): 0.5 day with the owner at the console.
2. Home screen on screen and the pad working (this layer, once it runs): 0.5-1 day.
3. sceVideodec2 H.264 decode + NV12 to RGB on the CPU: written (2026-12-05); on a real PS4,
   check the assumptions listed above from the log, then speed (SSE4.1/AVX for the conversion, or
   the GPU, if 4 scalar threads are too slow): 1-3 days with the console.
4. sceAudioOut sound and game audio: written (2026-12-05); check on a PS4: 0.5 day.
5. Mic / room voice: 1-2 days.
6. A real PS4 for testing (BC on the PS5 is not the same hardware, firmware or loader).

Refined estimate for a usable PS4 guest (home, join, picture, sound, pad; no voice): about
1.5-2 weeks of work after the power-off cause is known, most of it the decoder and its speed.
