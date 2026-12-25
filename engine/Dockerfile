# PS5Upload's two images, from one build of the engine:
#   engine  the engine alone, for the desktop app on another computer or for scripts
#   webui   the engine with the app in it: open http://<server>:19113 in a browser (the default)
# Build context is the REPO ROOT (the build COPYs payload/ and third_party/), NOT engine/:
#   docker build -f engine/Dockerfile --target engine -t ps5upload-engine .
#   docker build -f engine/Dockerfile --target webui -t ps5upload-engine-webui .
# Official multi-arch images (.github/workflows/docker-engine.yml):
#   docker pull ghcr.io/phantomptr/ps5upload-engine:latest
#   docker pull ghcr.io/phantomptr/ps5upload-engine-webui:latest
# On a Linux server, use engine/compose.yaml, or the equivalent:
#   docker run -d --network host -v ps5upload-data:/data \
#     -e PS5_ADDR=192.168.1.50 -e PS5UPLOAD_ALLOW_IP=192.168.1.0/24 \
#     ghcr.io/phantomptr/ps5upload-engine
# Without PS5UPLOAD_ALLOW_IP every request from another machine gets a 403
# that names the address it refused.
# Env: PS5UPLOAD_ENGINE_PORT (19113), PS5_ADDR (192.168.137.2),
#      PS5UPLOAD_ALLOW_IP (comma-separated IPs or CIDR ranges allowed past the
#      loopback guard),
#      PS5UPLOAD_PKG_HOST_IP (host LAN IP the PS5 fetches pkg bytes from during a
#      stream install — REQUIRED on Docker Desktop macOS/Windows, where the
#      container's own routing guess is a NAT address the PS5 can't reach back),
#      PS5UPLOAD_PAYLOAD_DIR (directory holding ps5upload.elf +
#      ps5upload-installer.elf, overriding the images built into this binary —
#      only needed if you built the image without them).
#
# IMPORTANT for Docker Desktop (macOS/Windows): the engine's loopback guard
# rejects requests that don't come from 127.0.0.1/::1. Docker's port-forwarding
# NATs connections through the VM bridge, so the container sees a bridge IP
# (e.g. 172.17.0.1), NOT loopback — and all requests get 403 "loopback only".
# Two workarounds:
#   1. Set PS5UPLOAD_ALLOW_IP to the Docker bridge gateway IP:
#        docker run --rm -p 19113:19113 \
#          -e PS5_ADDR=192.168.1.50 \
#          -e PS5UPLOAD_ALLOW_IP=172.17.0.1 \
#          ps5upload-engine
#   2. On Linux hosts, use --network host (true loopback from the same machine only; other
#      machines still need PS5UPLOAD_ALLOW_IP):
#        docker run --rm --network host \
#          -e PS5_ADDR=192.168.1.50 \
#          ps5upload-engine
# Note: on macOS/Windows Docker Desktop, --network host does NOT work (the
# daemon runs in a VM and can't bind to the host's LAN). Use option 1 and
# note that the PS5 must be reachable from the Docker VM's network (may
# require additional routing/bridging for the VM to reach the LAN).
#
# SECURITY: the /api/* surface is UNAUTHENTICATED — it can install/uninstall
# titles and read/write/delete files on the PS5. By default only loopback may
# reach it. PS5UPLOAD_ALLOW_IP opens it to the listed IP(s) so a remote desktop
# client can drive a self-hosted engine. An IP allowlist is spoofable and grants
# any process on those hosts full control, so set it ONLY on a trusted LAN and
# NEVER publish this container to an untrusted network or the internet. Bind it
# to the LAN interface (e.g. `-p 192.168.1.10:19113:19113`), not 0.0.0.0 on a
# public host.

# ── The app (client/dist): the same files for every architecture ─────────────
# Pinned to a release with the October 2026 Node security fixes (Brotli, TLS hostname checks).
FROM --platform=$BUILDPLATFORM node:26.15.1-alpine3.25@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS frontend

# The client at its repo-relative place: the FAQ and Changelog screens bundle
# ../FAQ.md and ../CHANGELOG.md from the repo root.
WORKDIR /repo/client
# Copy only the client package files first so npm ci is cached
COPY client/package.json client/package-lock.json ./
RUN npm ci --silent --no-audit --no-fund

# Now copy the rest of the client source and build
COPY client/ .
COPY FAQ.md CHANGELOG.md ../
# Left empty, the bundle's paths are relative and one image runs at any prefix: the engine writes
# PS5UPLOAD_BASE_URL into the page when it serves it. A value here bakes that prefix in instead.
ARG PS5UPLOAD_BASE_URL=
ENV VITE_BASE_URL=$PS5UPLOAD_BASE_URL
RUN npm run build:vite

# ── The engine ───────────────────────────────────────────────────────────────
FROM rust:1.100.1-alpine3.25@sha256:1906bb6dd3d6de828a5b0707f06fb35c1f1de4e79c3bceb0193df54e7caa6d32 AS builder

# g++ compiles unrar's bundled C++ (for the ps5upload-unrar helper) against
# musl; musl target links static.
# mimalloc3: only for the compiler (LD_PRELOAD below), which is twice as fast with it as with
# musl's own allocator. The engine itself doesn't use it.
RUN apk add --no-cache musl-dev g++ make mimalloc3

# Built from the REPO ROOT, not engine/, because the workspace patches
# `unrar` to the vendored copy at third_party/unrar (see that directory's
# README). A build context of engine/ puts that path outside the context
# and cargo fails with "unable to update /third_party/unrar".
WORKDIR /build
COPY engine engine
COPY third_party third_party
# The engine's own tailnet node: the C core (ps5upload-tailnet's build.rs compiles it).
COPY tailnet tailnet
# The engine serves these guides as MCP resources (src/mcp/resources.rs).
COPY AUTOMATION.md API.md MCP.md ./
# The PS5 helper ELFs the engine embeds (build.rs looks for them at
# <repo root>/payload). Without this the image builds fine but installs
# UPDATES and DLC with no installer to send — the exact #152 failure —
# because `have_bundled_dpi` is never set. ps5upload-installer.elf is committed,
# so this always works; ps5upload.elf appears only if you ran
# `make payload` first (it needs the PS5 payload SDK).
COPY payload payload
# The built-in Play Together hub serves the website's Share and Rooms pages (src/builtin_hub.rs).
COPY site/share/index.html site/share/index.html
COPY site/rooms/index.html site/rooms/manifest.webmanifest site/rooms/
COPY site/rooms/lang site/rooms/lang
COPY site/play site/play
COPY site/me/index.html site/me/index.html
COPY site/car site/car
# Thanks & Support's names and links (GET /api/support, src/support_api.rs).
COPY client/src/data/supporters.json client/src/data/support.json client/src/data/
WORKDIR /build/engine
# --locked: the image is built from a tag; the lockfile must already satisfy
# Cargo.toml (a stale lock after a squash merge fails here, not re-resolves).
# ps5upload-unrar is the RAR helper the engine starts (UnRAR is never linked into
# the engine; LICENSES/UnRAR-exception.md). It goes next to the engine below.
# The programs alone stay in the layer: the build's other files are gigabytes, too much for a
# build cache.
RUN LD_PRELOAD=/usr/lib/libmimalloc.so.3 cargo build --locked --release --target-dir /tmp/target -p ps5upload-engine -p ps5upload-unrar \
 && mkdir /out && mv /tmp/target/release/ps5upload-engine /tmp/target/release/ps5upload-unrar /out/ \
 && rm -r /tmp/target

# The runtime image is `scratch`, which has no /tmp and no home: the engine
# could not stage an uploaded package ("could not create upload dir:
# Permission denied"), cache artwork, or remember saved servers and install
# history. Make both here (scratch has no mkdir) and copy them across below.
# /data is world-writable too (sticky, like /tmp) so a `user:` override in
# Compose — common on NAS boxes, e.g. `user: "1000:1000"` (#346) — can still
# write its state there; its owner is the default runtime user.
# /config the same: a place for the settings apart from /data (PS5UPLOAD_DATA_DIR=/config, #1182).
RUN mkdir -p /rootfs/tmp /rootfs-data/data /rootfs-data/config \
 && chmod 1777 /rootfs/tmp /rootfs-data/data /rootfs-data/config

# Go live's ffmpeg (engine/crates/ps5upload-engine/src/ffmpeg_tool.rs) is downloaded at first
# use, into /data: the pinned BtbN Linux builds, which link glibc dynamically. scratch has no
# libc, so the download could not run here and Go live said "needs its own ffmpeg". This stage
# collects only what those builds load from the system (the loader, libc, libm, libdl,
# libpthread, librt, libgcc_s, and libmvec on x86_64; glibc 2.28 or newer) and the CA bundle
# their OpenSSL needs for rtmps:// sites. The engine itself is static musl and uses none of it.
FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS glibc
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && t="$(uname -m)-linux-gnu" \
 && mkdir -p /rootfs-glibc/lib /rootfs-glibc/etc/ssl/certs \
 && for f in libc.so.6 libm.so.6 libdl.so.2 libpthread.so.0 librt.so.1 libgcc_s.so.1; do \
      cp -L "/lib/$t/$f" /rootfs-glibc/lib/; \
    done \
 && case "$t" in \
      aarch64-*) cp -L /lib/ld-linux-aarch64.so.1 /rootfs-glibc/lib/ ;; \
      x86_64-*) mkdir -p /rootfs-glibc/lib64 && cp -L /lib64/ld-linux-x86-64.so.2 /rootfs-glibc/lib64/ \
                && cp -L "/lib/$t/libmvec.so.1" /rootfs-glibc/lib/ ;; \
      *) echo "no pinned ffmpeg build for $t" >&2; exit 1 ;; \
    esac \
 && cp -L /etc/ssl/certs/ca-certificates.crt /rootfs-glibc/etc/ssl/certs/ \
 && mkdir -p /rootfs-glibc/usr/share/doc \
 && cp -r /usr/share/doc/libc6 /usr/share/doc/libgcc-s1 /rootfs-glibc/usr/share/doc/

# ── The engine alone ─────────────────────────────────────────────────────────
FROM scratch AS engine
COPY LICENSE /LICENSE
COPY --from=builder /out/ps5upload-engine /ps5upload-engine
# The engine looks for the RAR helper next to its own binary.
COPY --from=builder /out/ps5upload-unrar /ps5upload-unrar
# /tmp: small scratch files. Uploaded packages and copies from a saved server
# go to the data folder (PS5UPLOAD_STAGING_DIR moves them), since this layer is
# no volume. It is copied as a child of /rootfs because copying a directory
# applies only its contents: `COPY /rootfs/tmp /tmp` left a 0755 root-owned /tmp
# and the upload still failed. /data: the engine's home (HOME=/data puts its state in
# /data/.ps5upload), owned by the runtime user so it is writable.
COPY --from=builder /rootfs/ /
COPY --from=builder --chown=65532:65532 /rootfs-data/ /
# glibc for the downloaded ffmpeg, and the CA bundle (the glibc stage above says why). Its
# licences are in /usr/share/doc.
COPY --from=glibc /rootfs-glibc/ /
ENV HOME=/data TMPDIR=/tmp PS5UPLOAD_DOCKER=1
# Saved servers (with their encrypted credentials), install history, the
# artwork cache and the backport library live here. Mount a volume on it so
# they survive a container upgrade: `-v ps5upload-data:/data`.
# To keep them out of /data: `-e PS5UPLOAD_DATA_DIR=/config -v ps5upload-config:/config`.
VOLUME ["/data"]
EXPOSE 19113
# PS5Upload Play finds the engine on the LAN (UDP probe; reaches the container with host networking).
EXPOSE 19261/udp
# Run as an unprivileged user (65532 = nobody in distroless convention).
# scratch has no /etc/passwd, so we use a raw numeric UID — the kernel
# doesn't need a passwd entry to run a process. Port 19113 > 1024 so
# no CAP_NET_BIND_SERVICE needed.
USER 65532:65532
# scratch has no shell or HTTP client, so the engine probes itself:
# `--healthcheck` exits 0 when GET /api/jobs answers 200 (no PS5 needed).
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/ps5upload-engine", "--healthcheck"]
ENTRYPOINT ["/ps5upload-engine"]

# ── The engine with the app in it ────────────────────────────────────────────
FROM engine AS webui
COPY --from=frontend /repo/client/dist/ /webui/
ENV PS5UPLOAD_WEBUI_DIR=/webui
# The same prefix as the one baked into the page above, when there is one.
ARG PS5UPLOAD_BASE_URL=
ENV PS5UPLOAD_BASE_URL=$PS5UPLOAD_BASE_URL
# The web UI over HTTPS too, on the engine port + 1 (19114; PS5UPLOAD_HTTPS_PORT moves it), with a
# self-signed certificate kept in /data/.ps5upload/https. A browser on another device needs it for
# controllers, the microphone and video decoding. PS5UPLOAD_HTTPS=0 turns it off.
ENV PS5UPLOAD_HTTPS=1
EXPOSE 19114
