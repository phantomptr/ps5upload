#!/bin/sh
# PS5Upload Linux launcher (fresh-install safe + white-screen safe).
#
# Why this wrapper exists:
#
# 1. FUSE (Ubuntu 24.04+, fresh arm64 images, most modern desktops):
#    Tauri's type-2 AppImage uses FUSE to self-mount at startup, but
#    those distros ship without libfuse2 by default — so a brand-new
#    user double-clicking PS5Upload.AppImage gets "AppImage requires
#    FUSE to run" and nothing happens. `APPIMAGE_EXTRACT_AND_RUN=1`
#    tells the AppImage runtime to self-extract to /tmp and exec from
#    there instead — no kernel module, no apt install, no daemon.
#
# 2. WebKitGTK white screen (Bazzite, SteamOS, NVIDIA, some Mesa
#    stacks): the app window comes up blank/white because WebKitGTK's
#    accelerated compositing + DMABUF renderer don't render on those
#    GPU/compositor combos. The folder/.deb build can hit this too,
#    but it's most common with the AppImage on gaming distros.
#    Disabling the DMABUF renderer makes WebKit fall back to a path
#    that renders correctly on those stacks, at no perceptible cost.
#    If the window is STILL blank, also disable accelerated
#    compositing: `WEBKIT_DISABLE_COMPOSITING_MODE=1 ./PS5Upload.sh`.
#    That one is not the default because it forces software rendering
#    of the whole page and makes scrolling sluggish for everyone.
#
#    If a white screen persists even with these set, escalate (see
#    FAQ -> "white screen on Linux"): force X11 with `GDK_BACKEND=x11`,
#    then software rendering with `LIBGL_ALWAYS_SOFTWARE=1`.
#
# Shipped in the Linux release .zip alongside PS5Upload.AppImage; the
# release workflow only copies this file into the zip (it doesn't
# generate it inline) so its contents go through the normal repo
# review / lint pipeline. Prefer launching via this wrapper rather than
# the bare PS5Upload.AppImage so both rescues apply.
set -e
here="$(cd "$(dirname "$0")" && pwd)"

# Overridable WebKitGTK rendering workaround — see note (2) above.
#
# Only DMABUF is disabled here. Disabling accelerated COMPOSITING as well
# used to be the default and made scrolling sluggish on every Linux install,
# because it drops the page to software rendering — which this app feels
# acutely, its main screens being long scrolling lists. The app itself now
# turns compositing off for the one stack that needs it (NVIDIA on Wayland);
# see client/src-tauri/src/linux_gpu.rs. It stays forceable by hand:
#   WEBKIT_DISABLE_COMPOSITING_MODE=1 ./PS5Upload.sh
#
# Settings › Window › Graphics › Faster video (issue #996) saved on: left
# unset, so the app decides (WebKitGTK's own renderer, or the rescues again
# in Safe graphics mode or after the app turned Faster video off).
gpu_renderer_file="${XDG_CONFIG_HOME:-$HOME/.config}/com.phantomptr.ps5upload/gpu-renderer"
if [ -z "${WEBKIT_DISABLE_DMABUF_RENDERER:-}" ] && [ ! -e "$gpu_renderer_file" ]; then
    WEBKIT_DISABLE_DMABUF_RENDERER=1
    export WEBKIT_DISABLE_DMABUF_RENDERER
fi

# 3. AppImage + Wayland + NVIDIA: bundled libwayland-client mismatch.
#
#    An AppImage carries its own libwayland-client.so.0. When it is older
#    than the compositor the system is actually running, the Wayland
#    connection can fail and the window comes up white — the same symptom as
#    (2) but a different cause, which is why the WebKit switches alone did
#    not fix issue #285. Preloading the SYSTEM copy makes the app link
#    against the library its compositor matches.
#
#    Deliberately scoped to Wayland + NVIDIA, the configuration in that
#    report. Anyone on Wayland today whose window renders correctly keeps
#    exactly the library resolution they have now.
#
#    This cannot move into the app the way the WebKit variables did:
#    LD_PRELOAD is read by the dynamic linker when the process starts, so it
#    has to be set before exec.
#
#    Set LD_PRELOAD yourself to skip this entirely, or set
#    PS5UPLOAD_FORCE_WAYLAND_PRELOAD=1 to apply it when the detection below
#    does not recognise your setup.
if [ -z "${LD_PRELOAD:-}" ]; then
    # XDG_SESSION_TYPE is authoritative when set; a WAYLAND_DISPLAY
    # inherited from a parent shell can outlive the session it named.
    # Mirrors detect_wayland() in linux_gpu.rs.
    is_wayland=0
    if [ -n "${XDG_SESSION_TYPE:-}" ]; then
        case "$XDG_SESSION_TYPE" in
            [Ww]ayland) is_wayland=1 ;;
        esac
    elif [ -n "${WAYLAND_DISPLAY:-}" ]; then
        is_wayland=1
    fi

    # Proprietary NVIDIA driver only — nouveau does not show this and would
    # be changed for nothing.
    has_nvidia=0
    if [ -e /proc/driver/nvidia/version ] || [ -d /sys/module/nvidia ]; then
        has_nvidia=1
    fi

    if [ "${PS5UPLOAD_FORCE_WAYLAND_PRELOAD:-0}" = 1 ]; then
        is_wayland=1
        has_nvidia=1
    fi

    if [ "$is_wayland" = 1 ] && [ "$has_nvidia" = 1 ]; then
        # Ask the dynamic linker where the library actually is rather than
        # guessing a path: /usr/lib64 is right on Fedora/Arch/CachyOS but
        # wrong on Debian/Ubuntu, which use multiarch
        # (/usr/lib/x86_64-linux-gnu). ldconfig is commonly in /sbin, which
        # is not on a non-root PATH on some distros.
        wl_lib=""
        for ldc in ldconfig /sbin/ldconfig /usr/sbin/ldconfig; do
            if command -v "$ldc" >/dev/null 2>&1; then
                wl_lib=$("$ldc" -p 2>/dev/null \
                    | awk '/libwayland-client\.so\.0/ {print $NF; exit}')
                [ -n "$wl_lib" ] && break
            fi
        done
        # Fall back to the usual locations if ldconfig is unavailable.
        if [ -z "$wl_lib" ]; then
            for cand in \
                /usr/lib64/libwayland-client.so.0 \
                /usr/lib/x86_64-linux-gnu/libwayland-client.so.0 \
                /usr/lib/aarch64-linux-gnu/libwayland-client.so.0 \
                /usr/lib/libwayland-client.so.0
            do
                [ -e "$cand" ] && wl_lib="$cand" && break
            done
        fi
        if [ -n "$wl_lib" ] && [ -e "$wl_lib" ]; then
            LD_PRELOAD="$wl_lib"
            export LD_PRELOAD
        fi
    fi
fi

# The AppImage unpacks itself into $TMPDIR/appimage_extracted_<checksum> and deletes that folder
# when it ends. The name is the same at every start, so starting PS5Upload a second time (to bring
# its window back) deleted the files the running copy still needed. Each start gets a folder of
# its own; the app puts TMPDIR back for itself (PS5UPLOAD_TMPDIR, empty when it was not set).
# Nothing is left to remove that folder once the app runs in this process, and a session that was
# killed leaves a whole unpacked app in it, so each start removes the ones nobody uses any more: ours,
# its process gone (.pid; without one, older than 10 minutes), and no program running from it.
for old in "${TMPDIR:-/tmp}"/ps5upload-run.*; do
    # shellcheck disable=SC3067 # dash, bash and busybox all have -O
    if [ ! -d "$old" ] || [ -L "$old" ] || [ ! -O "$old" ]; then continue; fi
    old_pid=$(cat "$old/.pid" 2>/dev/null || true)
    if [ -n "$old_pid" ]; then
        if kill -0 "$old_pid" 2>/dev/null; then continue; fi
    elif [ -z "$(find "$old" -maxdepth 0 -mmin +10 2>/dev/null)" ]; then
        continue
    fi
    # shellcheck disable=SC2010 # the targets of the links are what is looked for
    if ls -l /proc/[0-9]*/exe 2>/dev/null | grep -qF "$old/"; then continue; fi
    rm -rf "$old" 2>/dev/null || true
done
if run_dir=$(mktemp -d "${TMPDIR:-/tmp}/ps5upload-run.XXXXXX" 2>/dev/null); then
    echo $$ > "$run_dir/.pid" 2>/dev/null || true
    PS5UPLOAD_TMPDIR="${TMPDIR:-}"
    TMPDIR="$run_dir"
    export PS5UPLOAD_TMPDIR TMPDIR
fi

exec env APPIMAGE_EXTRACT_AND_RUN=1 "$here/PS5Upload.AppImage" "$@"
