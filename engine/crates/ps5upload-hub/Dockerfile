# The hub as a small container (Fly.io, or anywhere that runs images). Build context: this crate
# directory, so `fly deploy` works from here. The engine workspace is not in the context, so the
# build uses a one-crate workspace (deploy/workspace.toml) and a lock pruned from the engine's
# (deploy/Cargo.lock, refreshed by deploy/refresh-lock.sh).
#
#   docker build --platform linux/amd64 -t ps5upload-hub .

FROM rust:1.100.1-alpine3.25@sha256:1906bb6dd3d6de828a5b0707f06fb35c1f1de4e79c3bceb0193df54e7caa6d32 AS build
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY deploy/workspace.toml Cargo.toml
COPY deploy/Cargo.lock Cargo.lock
COPY Cargo.toml ps5upload-hub/Cargo.toml
COPY src ps5upload-hub/src
# Alpine's Rust targets musl and links statically by default: one self-contained binary.
RUN cargo build --release --locked -p ps5upload-hub \
 && cp target/release/ps5upload-hub /ps5upload-hub

# No shell, no package manager, runs as an unprivileged user.
FROM gcr.io/distroless/static-debian13:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
COPY --from=build /ps5upload-hub /usr/local/bin/ps5upload-hub
USER nonroot
ENV HUB_HTTP_LISTEN=0.0.0.0:8080
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/ps5upload-hub"]
