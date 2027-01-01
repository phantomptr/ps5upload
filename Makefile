# PS5 Upload - Root Makefile
#
# Tree layout (current):
#   payload/   — PS5 C payload (FreeBSD 11)
#   engine/    — Rust workspace: ava1, ps5upload-core, -ava1, -engine HTTP service,
#                -lab CLI, -tests, -pkg
#   client/    — Tauri 2 desktop app, cross-platform (Linux/macOS/Windows, x64+arm64)
#   tests/     — root integration smoke + tests/lab/ (real-hardware shell scripts)
#   bench/     — hardware sweep, golden workloads and profiles
#   scripts/   — install + dev helpers (one per OS, plus shared mjs utilities)

JOBS ?= $(shell getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || echo 4)
# `npm ci` — NOT `npm install`. The lockfile carries `libc` fields that select
# musl vs glibc native binaries for the Alpine-based web UI image
# (engine/Dockerfile, node:26-alpine). npm 11 writes them; npm 10 does
# not know the field and DELETES it on every `npm install`. Since this target
# runs on every build, an older npm silently stripped that metadata and it had
# to be hand-reverted before each release. `npm ci` installs strictly FROM the
# lockfile and never rewrites it, which is also what CI does.
NPM_INSTALL ?= npm ci --no-audit --no-fund
CARGO ?= cargo

# AVA1 is the third_party/ava1 submodule (github.com/phantomptr/ava1). A clone made without
# --recurse-submodules, or a pull across the change that made it one, leaves it empty: fill it
# rather than fail later with missing-file errors.
ifeq ($(wildcard third_party/ava1/Cargo.toml),)
$(info third_party/ava1 is empty: git submodule update --init third_party/ava1)
$(shell git submodule update --init third_party/ava1 >&2)
endif

PS5_HOST ?= 192.168.137.2
PS5_LOADER_PORT ?= 9021

# Default PS5 payload SDK location — override on the command line if installed
# elsewhere. `setup-payload` validates this path exists before any C build.
PS5_PAYLOAD_SDK ?= /opt/ps5-payload-sdk
export PS5_PAYLOAD_SDK
PS5_SDK_TAG := $(shell sed -n 's/^PS5_SDK_TAG=//p' scripts/ps5-sdk.env 2>/dev/null)

# On macOS the payload SDK's `prospero-clang` wrapper resolves `ld.lld`
# and `clang` through `prospero-llvm-config`. SDK v0.50 supports LLVM 16–23.
# Homebrew exposes the current major as `llvm` (not `llvm@23`), so discover
# its real prefix and retain versioned fallbacks for older installations.
# Linux/WSL picks up `llvm-config-<N>` from apt naturally.
ifeq ($(shell uname -s),Darwin)
  MACOS_LLVM_CONFIG := $(shell \
    if command -v brew >/dev/null 2>&1; then \
      for formula in llvm llvm@23 llvm@23 llvm@18; do \
        prefix="$$(brew --prefix "$$formula" 2>/dev/null || true)"; \
        if [ -n "$$prefix" ] && [ -x "$$prefix/bin/llvm-config" ]; then \
          printf '%s\n' "$$prefix/bin/llvm-config"; \
          break; \
        fi; \
      done; \
    fi)
  LLVM_CONFIG ?= $(MACOS_LLVM_CONFIG)
  export LLVM_CONFIG
endif

# The desktop app's JPEG XR decoder is bound with bindgen, which needs libclang and the clang it
# belongs to. With several LLVM versions installed (the PS5 SDK wants a newer one than the
# system's) it can load one version's libclang and read another's headers, and the build then
# fails with "no field ... on type tagPKImageDecode". On Linux the system's own pair is named,
# unless the environment already says which.
ifeq ($(shell uname -s),Linux)
  ifndef LIBCLANG_PATH
    SYSTEM_LIBCLANG := $(shell sh scripts/system-libclang.sh)
    ifneq ($(SYSTEM_LIBCLANG),)
      export LIBCLANG_PATH := $(SYSTEM_LIBCLANG)
      CLANG_PATH ?= $(patsubst %/lib,%/bin/clang,$(SYSTEM_LIBCLANG))
      export CLANG_PATH
    endif
  endif
endif

# rustup puts cargo in ~/.cargo/bin, and a terminal only finds it there once it was opened anew:
# right after `make install-ubuntu` or `make install-macos`, the same window would stop at
# "rustc is not installed". (Not on Windows: its make takes PATH in Windows' own form.)
ifneq ($(OS),Windows_NT)
  ifneq ($(wildcard $(HOME)/.cargo/bin),)
    export PATH := $(HOME)/.cargo/bin:$(PATH)
  endif
endif

PAYLOAD_DIR := payload
PAYLOAD_ELF := $(PAYLOAD_DIR)/ps5upload.elf
# The PS5Upload installer daemon (our own; :9115, FW 11+ pkg installs).
# Built from the same SDK; the engine auto-sends it to the loader port
# (:9021) as a companion image when :9115 isn't already listening.
INSTALLER_DIR := $(PAYLOAD_DIR)/installer
INSTALLER_ELF := $(INSTALLER_DIR)/ps5upload-installer.elf
ENGINE_DIR  := engine
CLIENT_DIR  := client

# Android (Tauri mobile). The engine is linked in-process (no sidecar);
# only the PS5 payload is bundled. Needs the Android SDK (ANDROID_HOME),
# a JDK (25 LTS; 17 or newer works), an NDK, and the aarch64-linux-android Rust target via rustup
# (Homebrew `rust` ships only the host std and can't cross-compile).
# JDK/NDK are auto-detected where possible — override any on the CLI.
ANDROID_TARGET     ?= aarch64
ANDROID_RUST_TARGET ?= aarch64-linux-android
# macOS resolves a JDK via java_home, the newest LTS first; elsewhere fall back to $JAVA_HOME.
ANDROID_JAVA_HOME  ?= $(shell /usr/libexec/java_home -F -v 25 2>/dev/null || /usr/libexec/java_home -F -v 21 2>/dev/null || /usr/libexec/java_home -F -v 17 2>/dev/null || echo "$$JAVA_HOME")
# Newest NDK installed under the SDK.
ANDROID_NDK_HOME   ?= $(shell ls -d "$(ANDROID_HOME)"/ndk/* 2>/dev/null | sort -V | tail -1)
ANDROID_GEN_DIR    := $(CLIENT_DIR)/src-tauri/gen/android
ANDROID_APK        := $(ANDROID_GEN_DIR)/app/build/outputs/apk/universal/debug/app-universal-debug.apk
# Package id (matches tauri.conf.json `identifier`). Used to recover from a
# signature-mismatched prior install during the convenience deploy step.
ANDROID_APP_ID     := com.phantomptr.ps5upload
# rustup's *real* toolchain bin (not the ~/.cargo/bin shim). The Android std
# lives only here; Homebrew `rust` ships only the host std. We pin PATH to this
# dir for the android recipes so cross-compilation works even when Homebrew's
# cargo precedes rustup on PATH (otherwise `cargo --target aarch64-linux-android`
# picks Homebrew's cargo and fails with "can't find crate for `core`/`std`").
RUSTUP_CARGO_BIN := $(shell dirname "$$(rustup which cargo 2>/dev/null)" 2>/dev/null)
# Env preamble shared by the android recipes.
# Debug APKs keep line tables only. With full debug info the app library was
# 558 MB, stored uncompressed, so the APK passed 1.1 GB and `adb install`
# failed on an emulator with INSTALL_FAILED_INSUFFICIENT_STORAGE. Line tables
# keep function names and file:line in backtraces. Set here, not in
# Cargo.toml, so the desktop `tauri dev` build keeps its full debug info.
ANDROID_ENV = JAVA_HOME="$(ANDROID_JAVA_HOME)" ANDROID_HOME="$(ANDROID_HOME)" NDK_HOME="$(ANDROID_NDK_HOME)" CARGO_PROFILE_DEV_DEBUG=line-tables-only $(if $(RUSTUP_CARGO_BIN),PATH="$(RUSTUP_CARGO_BIN):$$PATH")
# adb from the SDK (falls back to PATH if a device-only adb is installed).
ADB ?= $(ANDROID_HOME)/platform-tools/adb

.PHONY: all help
.PHONY: install install-ubuntu install-macos install-windows update-sdk
.PHONY: setup setup-engine setup-payload setup-client
.PHONY: build payload installer engine client _engine-release _payload-if-ready _android-build-if-ready
.PHONY: test test-root test-engine test-engine-coverage test-desktop test-payload test-client test-client-coverage
.PHONY: lint lint-scripts lint-client audit-scripts coverage coverage-engine coverage-client
.PHONY: quality quality-full quality-hardware ci ci-full release-check fast-release stress-new-tests console-smoke
.PHONY: clean clean-payload clean-engine clean-client
.PHONY: verify info install-hooks
.PHONY: test-ava1 test-ava1-sanitize ava1-app-gen ava1-version-check rust-toolchain-check check-no-ftx2
.PHONY: fuzz-smoke
.PHONY: run-engine run-client dev start _check-tauri-system-deps
.PHONY: install-engine uninstall-engine
.PHONY: dist dist-win dist-win-arm dist-mac dist-mac-x64 dist-linux dist-linux-arm
.PHONY: ios-init ios-build run-ios android-deps android-init android-build android-deploy _android-install-if-device run-android run-android-background
.PHONY: emu-create emu-start emu-stop emu-status emu-test
.PHONY: send-payload gen-fixtures sweep validate validate-xl
.PHONY: sync-version sync-version-check check-helper-version check-play-version play-app
.PHONY: docker-engine docker-engine-run

# Default target
all: build

#──────────────────────────────────────────────────────────────────────────────
# Help
#──────────────────────────────────────────────────────────────────────────────

help:
	@echo "PS5 Upload - Build System"
	@echo ""
	@echo "First-time setup (fresh machine):"
	@echo "  make install          - Auto-detect host OS and install all dev deps"
	@echo "  make install-ubuntu   - Ubuntu/Debian/WSL2: apt + rustup + node + PS5 SDK $(PS5_SDK_TAG)"
	@echo "  make install-macos    - macOS: brew + rustup + LLVM + PS5 SDK $(PS5_SDK_TAG)"
	@echo "  make install-windows  - Windows 11: winget + rustup + VS Build Tools + PS5 SDK $(PS5_SDK_TAG)"
	@echo "  make update-sdk       - Move the PS5 SDK pin to the latest release and install it"
	@echo "                          (SDK_TAG=vX.Y for a specific one; SDK_CHECK=1 to only check)"
	@echo ""
	@echo "Quick start (after install):"
	@echo "  1. make setup         - Check toolchains, install client deps"
	@echo "  2. make build         - Build payload ELF + Rust engine + client UI"
	@echo "  3. make send-payload  - Upload payload ELF to PS5 (PS5_HOST=$(PS5_HOST))"
	@echo "  4. make run-client    - Start the Tauri desktop app (spawns engine automatically)"
	@echo ""
	@echo "Validation:"
	@echo "  make validate         - Rebuild + send + smoke + full sweep + timestamped report"
	@echo "  make validate-xl      - Same as validate plus the 200k-file stress profile"
	@echo "  make sweep            - Run sweep against an already-loaded payload"
	@echo ""
	@echo "Build parts:"
	@echo "  make payload          - Build the PS5 payload in $(PAYLOAD_DIR)/"
	@echo "  make engine           - Build the Rust engine workspace"
	@echo "  make client           - Build the Tauri/React UI"
	@echo ""
	@echo "Testing:"
	@echo "  make lint             - script syntax + frontend ESLint"
	@echo "  make lint-scripts     - Node/Bash/Python/PowerShell syntax checks"
	@echo "  make audit-scripts    - Inventory script/test utilities"
	@echo "  make security         - Scan dependencies and git history (cargo/npm audit, gitleaks)"
	@echo "  make quality          - Full non-hardware validation gate"
	@echo "  make quality-full     - quality + payload validation"
	@echo "  make quality-hardware - quality + live PS5 validate"
	@echo "  make release-check    - Before a release: quality, then Playwright e2e, then"
	@echo "  make fast-release V=X.Y.Z - A small change out now as a pre-release: bare checks, no CI wait"
	@echo "  make stress-new-tests - Run each new or changed test 20 times (ASan + UBSan, CPU load, slowed); FLAKY fails"
	@echo "  make console-smoke HOST=<ip> [V=X.Y.Z] - After a release: helper, upload, Minion, Play on a real PS5"
	@echo "                          test-payload (BUILD_LOCK=<file> serializes the heavy builds)"
	@echo "  make coverage         - Rust + frontend coverage reports"
	@echo "  make coverage-engine  - Rust coverage report only"
	@echo "  make coverage-client  - Frontend coverage report only"
	@echo "  make test-engine      - cargo test --workspace (C interop serial)"
	@echo "  make test-desktop     - Tauri Rust cargo check/clippy/test"
	@echo "  make test-ava1        - AVA1 Rust + C conformance and interop tests"
	@echo "  make fuzz-smoke       - Fuzz every file reader for 20 s each (needs cargo-fuzz + nightly; skips without)"
	@echo "  make test-payload     - Validate $(PAYLOAD_ELF)"
	@echo "  make test-client      - Type-check + lint + unit tests + build client UI"
	@echo ""
	@echo "Version:"
	@echo "  make sync-version       - Sync downstream files from VERSION (canonical source)"
	@echo "  make sync-version-check - Fail if any downstream file drifts from VERSION"
	@echo "  make check-play-version - Fail if PS5Upload Play's contentVersion differs from VERSION"
	@echo ""
	@echo "Packaging:"
	@echo "  make dist             - Tauri bundle for the current OS"
	@echo "  make dist-win|dist-win-arm"
	@echo "  make dist-mac|dist-mac-x64"
	@echo "  make dist-linux|dist-linux-arm"
	@echo ""
	@echo "Android (Tauri mobile — needs Android SDK + JDK 25 + NDK + rustup):"
	@echo "  make run-android      - Build + run with live reload; emulator in the FOREGROUND (window)"
	@echo "  make run-android-background - Same, but the emulator runs headless (no window)"
	@echo "      Both reuse a running emulator instead of booting another; run-android"
	@echo "      brings its window to the front (and reopens a headless one with a window)."
	@echo "  make android-deploy   - Build APK + install/update it on connected device(s)"
	@echo "  make android-build    - Build a debug APK (no device needed)"
	@echo "  make android-init     - One-time: scaffold src-tauri/gen/android"
	@echo "  make ios-build        - Build an unsigned iPhone .ipa for sideloading (macOS + Xcode)"
	@echo "  make run-ios          - Run the app in the iPhone Simulator with live reload (macOS + Xcode)"
	@echo "  make android-deps     - Check the Android toolchain is ready"
	@echo "  make emu-test         - Build + run the app on a headless emulator, with a screenshot"
	@echo "  make emu-start        - Boot the test emulator (headless); emu-stop to shut it down"
	@echo "  make emu-status       - Show AVDs, whether one is running, and where artifacts go"
	@echo "      emu-test leaves the emulator up for fast re-runs; PS5UPLOAD_EMU_TEARDOWN=1 stops it"
	@echo ""
	@echo "Auto-launch (engine starts at OS login):"
	@echo "  make install-engine    - Register systemd/launchd/Task Scheduler job"
	@echo "  make uninstall-engine  - Remove the auto-launch registration"
	@echo ""
	@echo "Docker (self-hosted engine; CI publishes the same image to GHCR):"
	@echo "  make docker-engine      - Build the engine image locally (scratch + static binary)"
	@echo "  make docker-engine-run  - Run it (PS5_HOST=$(PS5_HOST)); exposes :19113"
	@echo ""
	@echo "Environment overrides (defaults shown):"
	@echo "  PS5_HOST=$(PS5_HOST)          PS5 IP address"
	@echo "  PS5_LOADER_PORT=$(PS5_LOADER_PORT)               PS5 payload loader port"
	@echo "  PS5_PAYLOAD_SDK=$(PS5_PAYLOAD_SDK)     PS5 C payload SDK install"
ifeq ($(shell uname -s),Darwin)
	@echo "  LLVM_CONFIG=$(LLVM_CONFIG)"
	@echo "                                Auto-set on macOS (needs Homebrew llvm)"
endif

#──────────────────────────────────────────────────────────────────────────────
# Install — fresh-machine bootstrap (apt/brew/winget + rustup + Node + PS5 SDK)
#
# `setup` only *checks* toolchains and runs `npm install`; `install` actually
# installs everything from scratch. The per-OS scripts live in `scripts/` and
# are idempotent — each step skips if already satisfied — so re-running them
# after a partial setup is safe.
#──────────────────────────────────────────────────────────────────────────────

install:
	@os="$$(uname -s)"; \
	case "$$os" in \
	  Linux*)                $(MAKE) install-ubuntu ;; \
	  Darwin*)               $(MAKE) install-macos ;; \
	  MINGW*|MSYS*|CYGWIN*)  $(MAKE) install-windows ;; \
	  *) echo "Unsupported host OS: $$os"; \
	     echo "Run install-ubuntu / install-macos / install-windows directly."; \
	     exit 1 ;; \
	esac

install-ubuntu:
	@bash scripts/install-ubuntu.sh

install-macos:
	@bash scripts/install-macos.sh

# On Windows the script is invoked via PowerShell. Tries pwsh (PowerShell 7+)
# first, then falls back to legacy Windows PowerShell. Run from any shell where
# `powershell.exe` or `pwsh` is on PATH (Git Bash, MSYS2, native PowerShell).
install-windows:
	@if command -v pwsh >/dev/null 2>&1; then \
	  pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/install-windows.ps1; \
	elif command -v powershell.exe >/dev/null 2>&1; then \
	  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/install-windows.ps1; \
	else \
	  echo "ERROR: neither pwsh nor powershell.exe on PATH."; \
	  echo "  Run scripts/install-windows.ps1 directly from a PowerShell prompt."; \
	  exit 1; \
	fi

# Bump the PS5 Payload SDK pin (scripts/ps5-sdk.env) to the latest upstream
# release, or SDK_TAG, and install it into $(PS5_PAYLOAD_SDK); the old SDK is
# kept as a backup. SDK_CHECK=1 only reports whether a newer release exists.
update-sdk:
	@PS5_SDK_INSTALL_DIR="$(PS5_PAYLOAD_SDK)" bash scripts/update-ps5-sdk.sh \
	  $(if $(SDK_TAG),--tag $(SDK_TAG)) $(if $(SDK_CHECK),--check)

#──────────────────────────────────────────────────────────────────────────────
# Setup
#──────────────────────────────────────────────────────────────────────────────

setup: setup-payload setup-engine setup-client
	@echo ""
	@echo "✓ Setup complete"
	@echo ""
	@echo "Suggested next steps:"
	@echo "  1. make build"
	@echo "  2. make run-client"
	@echo ""

setup-payload:
	@echo "Checking PS5 Payload SDK..."
	@if [ -z "$(PS5_PAYLOAD_SDK)" ]; then \
		echo ""; \
		echo "ERROR: PS5_PAYLOAD_SDK is not set."; \
		echo "Install the PS5 Payload SDK and export PS5_PAYLOAD_SDK=/opt/ps5-payload-sdk"; \
		echo ""; \
		exit 1; \
	fi
	@if [ ! -f "$(PS5_PAYLOAD_SDK)/toolchain/prospero.mk" ]; then \
		echo ""; \
		echo "ERROR: SDK files not found at $(PS5_PAYLOAD_SDK)"; \
		echo ""; \
		exit 1; \
	fi
	@echo "✓ PS5 SDK found: $(PS5_PAYLOAD_SDK)"
ifeq ($(shell uname -s),Darwin)
	@if [ -z "$(LLVM_CONFIG)" ] || [ ! -x "$(LLVM_CONFIG)" ]; then \
		echo ""; \
		echo "ERROR: Homebrew llvm-config was not found."; \
		echo "Install it with: brew install llvm"; \
		echo "Or export LLVM_CONFIG=/path/to/llvm-config"; \
		echo ""; \
		exit 1; \
	fi
	@echo "✓ LLVM found: $(LLVM_CONFIG) ($$($(LLVM_CONFIG) --version))"
endif

setup-engine:
	@echo "Checking Rust toolchain..."
	@command -v rustc >/dev/null 2>&1 || { \
		echo "ERROR: rustc is not installed."; \
		echo "Install Rust via https://rustup.rs"; \
		exit 1; \
	}
	@command -v $(CARGO) >/dev/null 2>&1 || { \
		echo "ERROR: cargo is not installed."; \
		echo "Install Rust via https://rustup.rs"; \
		exit 1; \
	}
	@echo "✓ Rust toolchain found: rustc $$(rustc --version), cargo $$($(CARGO) --version)"

setup-client:
	@echo "Checking client toolchain..."
	@command -v node >/dev/null 2>&1 || { echo "ERROR: Node.js is not installed."; exit 1; }
	@command -v npm >/dev/null 2>&1 || { echo "ERROR: npm is not installed."; exit 1; }
	@echo "✓ Node.js toolchain found: node $$(node --version), npm $$(npm --version)"
	@# Reinstall only when the lockfile (or Node) changed since the last install. npm ci
	@# deletes node_modules first — including Vite's dependency cache — so running it on
	@# every make broke any dev server already running (make run-client beside
	@# run-android or emu-test): its screens failed with "Importing a module script failed".
	@cd $(CLIENT_DIR) && want="$$(node -e "const c=require('crypto'),f=require('fs');process.stdout.write(c.createHash('sha256').update(f.readFileSync('package-lock.json')).update(process.version).digest('hex'))")"; \
	if [ -f node_modules/.ps5upload-installed ] && [ "$$(cat node_modules/.ps5upload-installed)" = "$$want" ]; then \
		echo "✓ Client dependencies already match package-lock.json"; \
	else \
		echo "Installing client dependencies..." && $(NPM_INSTALL) && printf '%s' "$$want" > node_modules/.ps5upload-installed && \
		echo "✓ Client dependencies installed"; \
	fi

#──────────────────────────────────────────────────────────────────────────────
# Build
#──────────────────────────────────────────────────────────────────────────────

# Build the Android APK only when the toolchain is configured; otherwise skip
# with a notice so `make build` still works on machines without the Android
# SDK/NDK/JDK (desktop-only contributors, CI desktop jobs). Uses the same
# vars `android-deps` checks. `android-build` self-depends on `payload`, so the
# embedded ELF is always current.
_android-build-if-ready:
	@if command -v rustup >/dev/null 2>&1 && [ -n "$(ANDROID_HOME)" ] && [ -n "$(ANDROID_NDK_HOME)" ] && [ -n "$(ANDROID_JAVA_HOME)" ]; then \
		echo "Android toolchain detected — building/refreshing the APK..."; \
		$(MAKE) android-build && $(MAKE) _android-install-if-device; \
	else \
		echo "⚠ Skipping Android APK build — toolchain not configured."; \
		echo "  Need rustup + ANDROID_HOME + an NDK + a JDK (25). Run 'make android-deps' to see what's missing."; \
	fi

# Install the freshly-built universal debug APK onto every connected device
# (`adb install -r` updates in place, keeping app data). This is the step that
# actually refreshes the app ON the phone after a build. No-op with a notice
# when no device is attached — so it's safe in CI and on dev machines with no
# phone plugged in.
_android-install-if-device:
	@apk="$(ANDROID_APK)"; \
	adb="$(ADB)"; command -v "$$adb" >/dev/null 2>&1 || adb="adb"; \
	if [ ! -f "$$apk" ]; then echo "⚠ No APK at $$apk — run 'make android-build' first."; exit 0; fi; \
	if ! command -v "$$adb" >/dev/null 2>&1; then echo "⚠ adb not found — APK is at $$apk."; exit 0; fi; \
	devs=$$("$$adb" devices 2>/dev/null | awk 'NR>1 && $$2=="device"{print $$1}'); \
	if [ -z "$$devs" ]; then \
		echo "⚠ No Android device connected — APK is at $$apk."; \
		echo "  Plug in a device (USB debugging on), then: $$adb install -r \"$$apk\""; \
	else \
		failed=0; \
		for d in $$devs; do \
			echo "Updating the app on device $$d (adb install -r)..."; \
			out=$$("$$adb" -s "$$d" install -r "$$apk" 2>&1); \
			if [ $$? -eq 0 ] && ! printf '%s' "$$out" | grep -qi 'Failure'; then \
				echo "✓ App updated on $$d"; \
			elif printf '%s' "$$out" | grep -qi 'UPDATE_INCOMPATIBLE\|signatures do not match'; then \
				echo "⚠ Existing install on $$d was signed with a different key — reinstalling fresh (its app data is cleared)..."; \
				"$$adb" -s "$$d" uninstall "$(ANDROID_APP_ID)" >/dev/null 2>&1 || true; \
				if "$$adb" -s "$$d" install "$$apk" >/dev/null 2>&1; then \
					echo "✓ App reinstalled on $$d"; \
				else \
					echo "⚠ Could not install on $$d — APK is at $$apk (install manually: $$adb -s $$d install -r \"$$apk\")."; \
					failed=1; \
				fi; \
			elif printf '%s' "$$out" | grep -qi 'INSUFFICIENT_STORAGE' && case "$$d" in emulator-*) true;; *) false;; esac; then \
				echo "⚠ $$d is out of space — removing the old install (an emulator's app data is disposable) and retrying..."; \
				"$$adb" -s "$$d" uninstall "$(ANDROID_APP_ID)" >/dev/null 2>&1 || true; \
				if out=$$("$$adb" -s "$$d" install "$$apk" 2>&1) && ! printf '%s' "$$out" | grep -qi 'Failure'; then \
					echo "✓ App reinstalled on $$d"; \
				else \
					echo "⚠ Still could not install on $$d — free space on it (or wipe it: emulator -avd <name> -wipe-data):"; \
					printf '%s\n' "$$out" | sed 's/^/    /'; \
					failed=1; \
				fi; \
			else \
				echo "⚠ adb install failed on $$d (build is fine — APK is at $$apk):"; \
				printf '%s\n' "$$out" | sed 's/^/    /'; \
				if printf '%s' "$$out" | grep -qi 'INSUFFICIENT_STORAGE'; then \
					echo "  The device is out of space. Free some, then: $$adb -s $$d install -r \"$$apk\""; \
				fi; \
				failed=1; \
			fi; \
		done; \
		if [ $$failed -eq 0 ]; then echo "✓ Android build deployed to connected device(s)."; \
		else echo "⚠ Android build NOT deployed to every device — see above."; fi; \
	fi

# Build the Android APK and install/update it on the connected device(s) in
# one step — the simplest "push my latest changes to the phone".
# The install step reports its own outcome: it used to be followed by an
# unconditional "✓ deployed", even straight after a failed install.
android-deploy: android-build _android-install-if-device

# Rebuild the payload only when the PS5 SDK is configured; otherwise skip so a
# frontend-only `make run-client` keeps working without the SDK. The shell
# embeds whatever ps5upload.elf.gz is on disk (build.rs re-embeds on change).
_payload-if-ready:
	@if [ -n "$(PS5_PAYLOAD_SDK)" ] && [ -f "$(PS5_PAYLOAD_SDK)/toolchain/prospero.mk" ]; then \
		$(MAKE) payload; \
	else \
		echo "⚠ Skipping payload rebuild (PS5_PAYLOAD_SDK not set) — using existing $(PAYLOAD_ELF) if present."; \
	fi

# Build only the release engine binary (the binary Tauri spawns). Skips the
# dev-profile workspace build that the standalone `engine` target does —
# `make build` only needs the release binary, not the dev workspace.
build: sync-version-check payload _engine-release client
	@$(MAKE) _android-build-if-ready
	@echo ""
	@echo "✓ Build complete"
	@echo ""
	@echo "Outputs:"
	@echo "  - $(PAYLOAD_ELF)"
	@echo "  - $(ENGINE_DIR)/target/"
	@echo "  - $(CLIENT_DIR)/dist/"
	@echo "  - $(ANDROID_APK) (when the Android toolchain is present)"
	@echo ""

# VERSION (repo root) is the canonical source of truth. `sync-version`
# rewrites downstream files (payload config.h macro, client package
# manifests, Tauri conf + Cargo.toml) from it; `sync-version-check`
# fails if any downstream file has drifted — wired into `build` so
# a desync gets caught before we ship an ELF + bundle with mismatched
# version strings.
sync-version:
	@node scripts/update-version.js

sync-version-check:
	@node scripts/update-version.js --check

# PS5Upload Play (apps/play) carries this version as its contentVersion (13.0.0 -> 13.000.000).
# With PLAY_ZIP=<file> (or after `make play-app`, the zip in apps/play/dist) the built zip too.
check-play-version:
	@if [ -n "$(PLAY_ZIP)" ]; then node scripts/check-play-version.mjs --zip "$(PLAY_ZIP)"; \
	elif [ -d apps/play/dist ]; then node scripts/check-play-version.mjs --dist; \
	else node scripts/check-play-version.mjs; fi

# The PS5Upload Play release zip (apps/play/dist/PS5Upload-Play-FAKE99261-<version>.zip), built in
# Docker by the app's own Makefile; the engine embeds it when present (engine build.rs). Nothing
# to do while the app is not in the tree.
play-app:
	@if [ -f apps/play/Makefile ]; then $(MAKE) -C apps/play release && node scripts/check-play-version.mjs --dist; \
	else echo "play-app: no apps/play/Makefile in this tree; skipped"; fi

payload: setup-payload installer
	@echo "Building PS5 payload..."
	@$(MAKE) -C $(PAYLOAD_DIR) -j$(JOBS)
	@echo "✓ Built $(PAYLOAD_ELF)"

# PS5Upload installer daemon (our own; supersedes the DPI daemon).
installer: setup-payload
	@echo "Building PS5Upload installer daemon..."
	@$(MAKE) -C $(INSTALLER_DIR) -j$(JOBS)
	@echo "✓ Built $(INSTALLER_ELF)"

# The converter as a program for the PS5 itself (engine/crates/ps5upload-convert), built as a PS5
# ELF in Docker: Rust's std is compiled for the console there (payload/convert/Dockerfile), so no
# local PS5 SDK or Rust nightly is needed, only Docker. The script also checks the ELF's shape
# and that the console exports everything it imports. CONVERT_CHECK=1 only checks a built ELF.
.PHONY: console-convert
console-convert:
	@echo "Building ps5upload-convert for the PS5 (Docker)..."
	@bash payload/convert/build.sh $(if $(CONVERT_CHECK),--check)
	@echo "✓ Built payload/convert/ps5upload-convert.elf"

# The patched elfldr the engine sends to replace a console's stock one (see
# third_party/elfldr/README.md). Its ELF is checked in, so a build without the
# SDK still embeds it; rebuild after changing the vendored sources.
.PHONY: elfldr
elfldr: setup-payload
	@echo "Building the patched elfldr..."
	@$(MAKE) -C third_party/elfldr
	@rm -f third_party/elfldr/*.o
	@echo "✓ Built third_party/elfldr/elfldr-ps5.elf"

# The checked-in ELF is still what those sources build: scripts/check-elfldr-build.mjs builds them
# in a temporary folder and compares strings, symbols and entry points. Never writes the ELF.
.PHONY: check-elfldr
check-elfldr: setup-payload
	@node scripts/check-elfldr-build.mjs

send-payload: payload
	@echo "Sending payload to $(PS5_HOST):$(PS5_LOADER_PORT) ..."
	@if ! command -v python3 >/dev/null 2>&1; then \
		echo "ERROR: python3 not found — required for bounded payload upload"; exit 1; \
	fi
	@python3 -c 'import pathlib, socket, sys; host, port, payload_path = sys.argv[1], int(sys.argv[2]), pathlib.Path(sys.argv[3]); payload = payload_path.read_bytes(); sock = socket.create_connection((host, port), timeout=5); sock.settimeout(5); sock.sendall(payload); sock.shutdown(socket.SHUT_WR); sock.close()' "$(PS5_HOST)" "$(PS5_LOADER_PORT)" "$(PAYLOAD_ELF)"
	@echo "✓ Payload sent — wait for PS5 notification before testing"

engine: setup-engine
	@echo "Building Rust engine workspace..."
	@cd $(ENGINE_DIR) && $(CARGO) build --workspace
	@echo "Building release ps5upload-engine + ps5upload-unrar (the binaries Tauri embeds)..."
	@cd $(ENGINE_DIR) && $(CARGO) build --release -p ps5upload-engine -p ps5upload-unrar
	@echo "✓ Engine workspace built"

# Internal helper: build the `ps5upload-engine` release binary, which the
# Tauri setup hook (client/src-tauri/src/engine.rs) spawns as a child of
# the window process. `cargo build --release` is itself incremental, so
# this is a cheap no-op when sources are unchanged — and a real rebuild
# the moment they aren't. (An earlier version guarded with
# `[ ! -x binary ]`, which stayed stale through code changes; removed.)
# ps5upload-unrar (the RAR helper; UnRAR is never linked into the engine, see
# LICENSES/UnRAR-exception.md) is built into the same directory: the desktop
# build embeds it next to the engine.
_engine-release: setup-engine
	@if [ -n "$(ENGINE_TARGET)" ]; then \
		cd $(ENGINE_DIR) && $(CARGO) build --release -p ps5upload-engine -p ps5upload-unrar --target "$(ENGINE_TARGET)"; \
	else \
		cd $(ENGINE_DIR) && $(CARGO) build --release -p ps5upload-engine -p ps5upload-unrar; \
	fi

client: setup-client
	@echo "Building client UI..."
	@cd $(CLIENT_DIR) && npm run build:vite
	@echo "✓ Client UI built"

#──────────────────────────────────────────────────────────────────────────────
# Benchmarking + validation
#
# `make validate` is the single-command flow for "we are still progressing":
# rebuild payload, send to PS5, wait for ready, run smoke + full sweep, write
# a timestamped report under bench/reports/ and print a summary table.
# `make validate-xl` adds the 200k-file stress profile.
#──────────────────────────────────────────────────────────────────────────────

gen-fixtures:
	@echo "Generating benchmark fixtures under bench/fixtures/..."
	@node scripts/gen-fixtures.mjs

sweep:
	@echo "Running the upload sweep against live PS5 at $(PS5_HOST) ..."
	@node bench/run-sweep.mjs --spawn-engine --gen-fixtures

# Wait for the payload's runtime port to accept connections after send.
# Retries 15×/2s = 30s ceiling; exits non-zero if the port never opens.
_wait-payload-ready:
	@echo "Waiting for the helper's AVA1 port 9120 ..."
	@i=0; while [ $$i -lt 15 ]; do \
		if nc -z -w 1 "$(PS5_HOST)" 9120 >/dev/null 2>&1; then \
			echo "✓ runtime port open"; exit 0; \
		fi; \
		i=$$((i+1)); sleep 2; \
	done; \
	echo "ERROR: PS5 AVA1 port 9120 did not open within 30s"; exit 1

#──────────────────────────────────────────────────────────────────────────────
# check-no-ftx2: the retired protocol (FTX2) and its ports (9113 transfer, 9114
# management) must not reappear anywhere in the repository.
#
# The scope is the whole tree, payload and the host C tests included, except the history the
# project keeps on purpose and the files that must name the legacy protocol (listed below). The
# pattern is case-insensitive "ftx2" or a bare port 9113/9114. Digits on either side are excluded
# so the engine's own 19113 is not a match. Binary files and lockfiles are not searched.
#
# Exceptions (each is a path excluded from the search; keep this list to files that must name
# the legacy protocol, and reword anything else to AVA1 terms):
#   CHANGELOG.md                     history keeps FTX2 by design.
#   site/releases.json               the website's copy of the release notes (same history).
#   protocol/ps5upload-ava1/         the method checklist describes the migration from FTX2.
#   Makefile, .github/workflows/engine-ci.yml
#                                    name this check and its pattern.
#   .../ps5upload-ctest/tests/payload_cutover.rs
#                                    asserts the payload no longer says FTX2 or 9113/9114.
#   .../ps5upload-engine/src/ava1_only_tests.rs
#                                    the tests that pin the engine free of the retired symbols.
#   client/src/lib/addr.ts,
#   client/src/lib/humanizeError.ts  tolerate a stale host:9113 / host:9114 a user or an
#                                    older engine message still carries.
#   *.test.ts, *.test.tsx            use 9113/9114 as fixture addresses for that same tolerance.
#   engine .../install/, fakelibs_api.rs, icon_cache.rs, ps5upload-ava1 pool.rs, the lab's
#   main.rs and bench.rs             old-port strip logic and its fixtures.
#   payload/third_party              vendored code (zlib's CRC table holds 0x...9113 words).
#   scripts/i18n-source-hashes.json  generated hashes, which can hold those digits anywhere.
CHECK_NO_FTX2_PATTERN := ftx2|(^|[^0-9])911[34]([^0-9]|$$)
CHECK_NO_FTX2_SCOPE := .
CHECK_NO_FTX2_EXCEPT := \
	':!engine/crates/ps5upload-ctest/tests/payload_cutover.rs' \
	':!CHANGELOG.md' ':!site/releases.json' \
	':!CONTRIBUTING.md' ':!TESTING.md' ':!RELEASING.md' ':!scripts/release/fast-release.sh' \
	':!protocol/ps5upload-ava1' ':!third_party/ava1' \
	':!Makefile' \
	':!.github/workflows/engine-ci.yml' \
	':!*Cargo.lock' ':!*package-lock.json' \
	':!engine/crates/ps5upload-engine/src/ava1_only_tests.rs' \
	':!engine/crates/ps5upload-engine/src/install' \
	':!engine/crates/ps5upload-engine/src/fakelibs_api.rs' \
	':!engine/crates/ps5upload-engine/src/icon_cache.rs' \
	':!engine/crates/ps5upload-ava1/src/pool.rs' \
	':!engine/crates/ps5upload-lab/src/main.rs' \
	':!engine/crates/ps5upload-lab/src/bench.rs' \
	':!client/src/lib/addr.ts' \
	':!client/src/lib/humanizeError.ts' \
	':!client/src/**/*.test.ts' ':!client/src/**/*.test.tsx' \
	':!payload/third_party' ':!scripts/i18n-source-hashes.json'

check-no-ftx2:
	@if git grep -n -I -i -E '$(CHECK_NO_FTX2_PATTERN)' -- $(CHECK_NO_FTX2_SCOPE) $(CHECK_NO_FTX2_EXCEPT); then \
		echo "ERROR: FTX2 or port 9113/9114 found above (see the check-no-ftx2 notes in the Makefile)"; exit 1; \
	else echo "✓ check-no-ftx2: clean"; fi

# The helper this build carries must be this version (12.6.15): a stale payload/ps5upload.elf
# embedded in the app was sent to consoles as "the current helper" and then replaced again and
# again. The helper says its version in a marker (payload/src/main.c); the app and the engine read
# it too and never send a helper of another version by themselves.
check-helper-version:
	@want="$$(tr -d '[:space:]' < VERSION)"; \
	test -s "$(PAYLOAD_ELF)" || { echo "ERROR: $(PAYLOAD_ELF) is missing"; exit 1; }; \
	got="$$(LC_ALL=C grep -a -o 'PS5UPLOAD_HELPER_VERSION=[0-9A-Za-z.+-]*;' "$(PAYLOAD_ELF)" | head -1 | sed 's/^PS5UPLOAD_HELPER_VERSION=//; s/;$$//')"; \
	if [ -z "$$got" ]; then echo "ERROR: $(PAYLOAD_ELF) carries no version marker (a build from before 12.6.15, or not the helper)"; exit 1; fi; \
	if [ "$$got" != "$$want" ]; then echo "ERROR: $(PAYLOAD_ELF) is helper v$$got but VERSION is $$want: run make payload"; exit 1; fi; \
	echo "✓ check-helper-version: $(PAYLOAD_ELF) is v$$got"

validate: check-no-ftx2 send-payload _wait-payload-ready
	@echo ""
	@echo "── Running smoke suite ────────────────────────────────"
	@npm run --silent smoke:hardware
	@echo ""
	@echo "── Running sweep (default profiles) ────────────────────"
	@node bench/run-sweep.mjs --spawn-engine --gen-fixtures
	@echo ""
	@echo "✓ validate complete — see bench/reports/ for the full report"

validate-xl: send-payload _wait-payload-ready
	@echo ""
	@echo "── Running smoke suite ────────────────────────────────"
	@npm run --silent smoke:hardware
	@echo ""
	@echo "── Running sweep (INCLUDING XL 200k-file stress) ───────"
	@node bench/run-sweep.mjs --spawn-engine --gen-fixtures --xl
	@echo ""
	@echo "✓ validate-xl complete — see bench/reports/ for the full report"

#──────────────────────────────────────────────────────────────────────────────
# Distribution — all drive `tauri build`, producing ~14 MB .app/.AppImage/.msi
# instead of Electron's ~300 MB bundles. The Rust engine binary is bundled as
# a Tauri resource and discovered at runtime by client/src-tauri/src/engine.rs.
# `payload` and `_engine-release` run first so the bundle includes a current
# ELF and a freshly-built engine.
#──────────────────────────────────────────────────────────────────────────────

dist: payload _engine-release setup-client
	@echo "Building desktop distribution (Tauri)..."
	@cd $(CLIENT_DIR) && npm run dist
	@echo "✓ Distribution packages built: $(CLIENT_DIR)/src-tauri/target/release/bundle/"

dist-win: ENGINE_TARGET := x86_64-pc-windows-msvc
dist-win: payload setup-client
	@$(MAKE) _engine-release ENGINE_TARGET=$(ENGINE_TARGET)
	@echo "Building Windows distribution (Tauri)..."
	@cd $(CLIENT_DIR) && npm run dist:win
	@echo "✓ Windows packages built: $(CLIENT_DIR)/src-tauri/target/x86_64-pc-windows-msvc/release/bundle/"

dist-win-arm: ENGINE_TARGET := aarch64-pc-windows-msvc
dist-win-arm: payload setup-client
	@$(MAKE) _engine-release ENGINE_TARGET=$(ENGINE_TARGET)
	@echo "Building Windows ARM64 distribution (Tauri)..."
	@cd $(CLIENT_DIR) && npm run dist:win-arm
	@echo "✓ Windows ARM64 packages built: $(CLIENT_DIR)/src-tauri/target/aarch64-pc-windows-msvc/release/bundle/"

dist-mac: ENGINE_TARGET := aarch64-apple-darwin
dist-mac: payload setup-client
	@$(MAKE) _engine-release ENGINE_TARGET=$(ENGINE_TARGET)
	@echo "Building macOS Apple Silicon distribution (Tauri)..."
	@cd $(CLIENT_DIR) && npm run dist:mac
	@echo "✓ macOS Apple Silicon packages built: $(CLIENT_DIR)/src-tauri/target/aarch64-apple-darwin/release/bundle/"

dist-mac-x64: ENGINE_TARGET := x86_64-apple-darwin
dist-mac-x64: payload setup-client
	@$(MAKE) _engine-release ENGINE_TARGET=$(ENGINE_TARGET)
	@echo "Building macOS Intel distribution (Tauri)..."
	@cd $(CLIENT_DIR) && npm run dist:mac-x64
	@echo "✓ macOS Intel packages built: $(CLIENT_DIR)/src-tauri/target/x86_64-apple-darwin/release/bundle/"

dist-linux: ENGINE_TARGET := x86_64-unknown-linux-gnu
dist-linux: payload setup-client
	@$(MAKE) _engine-release ENGINE_TARGET=$(ENGINE_TARGET)
	@echo "Building Linux x64 distribution (Tauri)..."
	@# As our releases build it: the AppImage tools run unpacked (no FUSE needed, so also in a
	@# container) and leave the libraries as they are (their own strip stops at newer ones).
	@cd $(CLIENT_DIR) && APPIMAGE_EXTRACT_AND_RUN=1 NO_STRIP=true npm run dist:linux
	@echo "✓ Linux x64 packages built: $(CLIENT_DIR)/src-tauri/target/x86_64-unknown-linux-gnu/release/bundle/"

dist-linux-arm: ENGINE_TARGET := aarch64-unknown-linux-gnu
dist-linux-arm: payload setup-client
	@$(MAKE) _engine-release ENGINE_TARGET=$(ENGINE_TARGET)
	@echo "Building Linux ARM64 distribution (Tauri)..."
	@cd $(CLIENT_DIR) && APPIMAGE_EXTRACT_AND_RUN=1 NO_STRIP=true npm run dist:linux-arm
	@echo "✓ Linux ARM64 packages built: $(CLIENT_DIR)/src-tauri/target/aarch64-unknown-linux-gnu/release/bundle/"

#──────────────────────────────────────────────────────────────────────────────
# Android (Tauri mobile). Like the `dist` targets but produces an APK. The
# engine is linked in-process (engine_mobile.rs) rather than spawned, and only
# the PS5 payload is bundled — so `payload` runs first to embed a current ELF.
# gen/ is gitignored, so the recipes auto-run `android-init` if it's missing.
#──────────────────────────────────────────────────────────────────────────────

android-deps:
	@command -v rustup >/dev/null 2>&1 || { echo "ERROR: rustup is required for Android cross-compilation (Homebrew 'rust' ships only the host std). Install from https://rustup.rs"; exit 1; }
	@test -n "$(ANDROID_HOME)" || { echo "ERROR: ANDROID_HOME is not set — point it at your Android SDK (e.g. ~/Library/Android/sdk)"; exit 1; }
	@test -n "$(ANDROID_NDK_HOME)" || { echo "ERROR: no NDK under $(ANDROID_HOME)/ndk — install via Android Studio or 'sdkmanager \"ndk;30.0.16248370\"'"; exit 1; }
	@test -n "$(ANDROID_JAVA_HOME)" || { echo "ERROR: no JDK found — set JAVA_HOME or install Temurin 25"; exit 1; }
	@rustup target list --installed 2>/dev/null | grep -qx '$(ANDROID_RUST_TARGET)' || rustup target add $(ANDROID_RUST_TARGET)
	@echo "Android toolchain OK — JDK=$(ANDROID_JAVA_HOME) NDK=$(ANDROID_NDK_HOME) target=$(ANDROID_RUST_TARGET)"

# ─── Headless emulator for testing without a physical device ─────────────
# Lifecycle lives in scripts/android-emu.sh. Artifacts (screenshots, logcat,
# install logs) are written OUTSIDE the repo, to ~/.ps5upload/android-test/ —
# this repo has already leaked debug screenshots into a public repo, and a
# file that is not in the working tree cannot be committed by accident.
emu-create:
	@bash scripts/android-emu.sh create

emu-start:
	@bash scripts/android-emu.sh start

emu-stop:
	@bash scripts/android-emu.sh stop

emu-status:
	@bash scripts/android-emu.sh status

# Build the APK, then install + launch it on the emulator and capture proof.
# Depends on android-build so `make emu-test` is the single command.
emu-test: android-build
	@bash scripts/android-emu.sh test

android-init: android-deps setup-client
	@echo "Scaffolding Android project (tauri android init)..."
	@cd $(CLIENT_DIR) && $(ANDROID_ENV) npx tauri android init
	@echo "Allowing loopback cleartext so the in-process engine is reachable..."
	@bash scripts/release/android-postinit-patch.sh

android-build: android-deps payload setup-client
	@test -d $(ANDROID_GEN_DIR) || $(MAKE) android-init
	@# Re-apply the (idempotent) post-init patches on every build. They used to
	@# run only at init, so an existing gen/ never picked up a new patch step and
	@# a local APK silently differed from the CI one, which inits fresh.
	@bash scripts/release/android-postinit-patch.sh
	@echo "Building Android APK (debug, $(ANDROID_TARGET))..."
	@cd $(CLIENT_DIR) && $(ANDROID_ENV) npx tauri android build --debug --apk --target $(ANDROID_TARGET)
	@apk=$$(find "$(ANDROID_GEN_DIR)/app/build/outputs/apk" -name 'app-*-debug.apk' -print -quit 2>/dev/null); \
		echo "✓ APK built: $${apk:-under $(ANDROID_GEN_DIR)/app/build/outputs/apk}"

# iPhone: an unsigned .ipa for sideloading (AltStore, Sideloadly), as the release
# builds it. macOS with Xcode only; Xcode needs its iOS platform once
# (`xcodebuild -downloadPlatform iOS`).
IOS_GEN_DIR := $(CLIENT_DIR)/src-tauri/gen/apple

ios-init: setup-client
	@echo "Scaffolding iOS project (tauri ios init)..."
	@cd $(CLIENT_DIR) && npx tauri ios init --ci
	@bash scripts/release/ios-postinit-patch.sh

ios-build: payload setup-client
	@test -d $(IOS_GEN_DIR) || $(MAKE) ios-init
	@bash scripts/release/ios-postinit-patch.sh
	@echo "Building unsigned iPhone IPA (arm64)..."
	@cd $(CLIENT_DIR) && npx tauri ios build --ci --target aarch64 --no-sign
	@python3 scripts/release/verify-ios-ipa.py output/PS5Upload-ios-unsigned.ipa

# iPhone Simulator: see the app on a simulated iPhone, with live reload, like run-android.
# Reuses a booted iPhone simulator or boots one (scripts/ios-sim.sh), pre-grants the app's
# privacy permissions, and on Ctrl-C stops the dev server and shuts down only a simulator it booted. PS5UPLOAD_IOS_SIM="iPhone 17 Pro" picks the device. Needs Xcode's iOS platform once:
# `xcodebuild -downloadPlatform iOS`. For a real iPhone, build the .ipa (make ios-build).
IOS_VITE_PORT ?= 1440
IOS_SIM_RUST_TARGET := $(if $(filter arm64,$(shell uname -m)),aarch64-apple-ios-sim,x86_64-apple-ios)

run-ios: payload setup-client
	@command -v xcodebuild >/dev/null 2>&1 || { echo "ERROR: run-ios needs macOS with Xcode"; exit 1; }
	@rustup target list --installed 2>/dev/null | grep -qx '$(IOS_SIM_RUST_TARGET)' || rustup target add $(IOS_SIM_RUST_TARGET)
	@test -d $(IOS_GEN_DIR) || $(MAKE) ios-init
	@bash scripts/release/ios-postinit-patch.sh
	@out=$$(bash $(CURDIR)/scripts/ios-sim.sh ensure) || exit 1; \
	state=$$(printf '%s' "$$out" | cut -f1); name=$$(printf '%s' "$$out" | cut -f2); udid=$$(printf '%s' "$$out" | cut -f3); \
	if [ "$$state" = "booted" ]; then \
		trap 'trap - EXIT INT TERM; echo ""; echo "Shutting down the simulator this run booted..."; PS5UPLOAD_IOS_SIM_UDID='"$$udid"' bash $(CURDIR)/scripts/ios-sim.sh stop' EXIT INT TERM; \
	else \
		echo "  (leaving the running simulator up)"; \
	fi; \
	PS5UPLOAD_IOS_SIM_UDID="$$udid" bash $(CURDIR)/scripts/ios-sim.sh grant; \
	echo "Launching on $$name (tauri ios dev)..."; \
	cd $(CLIENT_DIR) && PS5UPLOAD_VITE_PORT=$(IOS_VITE_PORT) npx tauri ios dev "$$name" \
		--config '{"build":{"devUrl":"http://localhost:$(IOS_VITE_PORT)"}}'

# Boots the headless test emulator when nothing is attached, and shuts down
# ONLY an emulator this invocation booted -- a phone you plugged in, or an
# emulator you already had running, is left alone. The trap covers Ctrl-C,
# which is how `tauri android dev` normally ends.
# run-android: the emulator boots WITH its window (foreground) so the app can be
# seen and used. run-android-background: it boots headless, as emu-test does.
# Either way the dev server stays attached here for live reload.
# Android dev's Vite ports (live reload on the next one up), separate from
# desktop dev's 1420/1421 so `make run-client` and `make run-android` can run
# at the same time.
ANDROID_VITE_PORT ?= 1430

run-android: EMU_WINDOW := 1
run-android-background: EMU_WINDOW := 0
# Ctrl-C ends it cleanly: the dev server and the permission helper stop, any Gradle or Kotlin
# daemon this run started is stopped (by PID; daemons that were already running, such as Android
# Studio's, are left alone), and the emulator is shut down only when this run booted it.
GRADLE_DAEMON_RE := org.gradle.launcher.daemon.bootstrap.GradleDaemon|KotlinCompileDaemon
run-android run-android-background: android-deps payload setup-client
	@test -d $(ANDROID_GEN_DIR) || $(MAKE) android-init
	@bash scripts/release/android-postinit-patch.sh >/dev/null
	@state=$$(PS5UPLOAD_EMU_WINDOW=$(EMU_WINDOW) bash $(CURDIR)/scripts/android-emu.sh ensure) || exit 1; \
	grant=""; daemons_before=" $$(pgrep -f '$(GRADLE_DAEMON_RE)' | tr '\n' ' ') "; \
	trap 'trap - EXIT INT TERM; [ -n "$$grant" ] && kill $$grant 2>/dev/null; \
		for p in $$(pgrep -f "$(GRADLE_DAEMON_RE)"); do case "'"$$daemons_before"'" in *" $$p "*) ;; *) kill $$p 2>/dev/null;; esac; done; \
		if [ "'"$$state"'" = booted ]; then echo ""; echo "Shutting down the emulator this run booted..."; bash $(CURDIR)/scripts/android-emu.sh stop; fi' EXIT INT TERM; \
	[ "$$state" = booted ] || echo "  (leaving the existing device/emulator running)"; \
	bash $(CURDIR)/scripts/android-emu.sh grant --wait & grant=$$!; \
	echo "Launching on the attached Android device/emulator (tauri android dev)..."; \
	cd $(CLIENT_DIR) && PS5UPLOAD_VITE_PORT=$(ANDROID_VITE_PORT) $(ANDROID_ENV) npx tauri android dev \
		--config '{"build":{"devUrl":"http://localhost:$(ANDROID_VITE_PORT)"}}'

#──────────────────────────────────────────────────────────────────────────────
# Docker — self-hosted engine image. Mirrors what .github/workflows/
# docker-engine.yml publishes to ghcr.io/<owner>/ps5upload-engine on each
# release tag (multi-arch there; single-arch host build here). The REPO ROOT is
# the build context (the Dockerfile copies payload/ and third_party/ too); the
# Dockerfile is a scratch image wrapping the static binary.
#
# SECURITY: the engine API is unauthenticated. Bind to a LAN interface and set
# PS5UPLOAD_ALLOW_IP only on a trusted network — never expose it to the
# internet. See the header of engine/Dockerfile.
#──────────────────────────────────────────────────────────────────────────────

DOCKER ?= docker
DOCKER_ENGINE_IMAGE ?= ps5upload-engine
# Who may reach the engine through the published port. With `-p` the container
# sees Docker's bridge gateway, not loopback, so without this every request got
# "403 loopback only" (engine/Dockerfile header). 172.17.0.1 is the default
# bridge on Linux, 192.168.65.x the VM gateway on Docker Desktop; override with
# your LAN range (DOCKER_ALLOW_IP=192.168.1.0/24) to use it from other machines.
DOCKER_ALLOW_IP ?= 172.16.0.0/12,192.168.65.0/24
# This host's LAN IP, which the PS5 fetches package bytes from during a stream
# install. Required on Docker Desktop (macOS/Windows), where the container's
# own guess is a NAT address the PS5 cannot reach; on Linux prefer
# `docker run --network host` (engine/compose.yaml) and leave it empty.
DOCKER_PKG_HOST_IP ?=

docker-engine:
	@command -v $(DOCKER) >/dev/null 2>&1 || { echo "ERROR: docker not found on PATH."; exit 1; }
	@echo "Building $(DOCKER_ENGINE_IMAGE) image (context: repo root, as in CI)..."
	@$(DOCKER) build -t $(DOCKER_ENGINE_IMAGE) -f $(ENGINE_DIR)/Dockerfile .
	@echo "✓ Built image $(DOCKER_ENGINE_IMAGE) — run with: make docker-engine-run"

# Run the locally-built engine image. Binds the published port and points it at
# the PS5 (AVA1, port 9120). Override PS5_HOST, DOCKER_ALLOW_IP and
# DOCKER_PKG_HOST_IP as needed.
docker-engine-run: docker-engine
	@echo "Running $(DOCKER_ENGINE_IMAGE) — engine on :19113, PS5 at $(PS5_HOST), allowed from $(DOCKER_ALLOW_IP) ..."
	@$(DOCKER) run --rm -p 19113:19113 -e PS5_ADDR=$(PS5_HOST) \
		-e PS5UPLOAD_ALLOW_IP=$(DOCKER_ALLOW_IP) \
		$(if $(DOCKER_PKG_HOST_IP),-e PS5UPLOAD_PKG_HOST_IP=$(DOCKER_PKG_HOST_IP),) \
		$(DOCKER_ENGINE_IMAGE)

#──────────────────────────────────────────────────────────────────────────────
# Testing
#──────────────────────────────────────────────────────────────────────────────

test: test-root test-engine test-desktop test-payload test-client
	@echo ""
	@echo "✓ All tests passed"
	@echo ""

# Known-vulnerable dependencies and committed secrets (cargo audit, npm audit, gitleaks).
.PHONY: security
security:
	@bash scripts/security-scan.sh

lint: lint-scripts lint-client

lint-scripts:
	@npm run scripts:check

lint-client:
	@cd $(CLIENT_DIR) && npm run lint

audit-scripts:
	@npm run scripts:audit

coverage:
	@npm run coverage

coverage-engine:
	@npm run coverage -- --engine-only

coverage-client:
	@npm run coverage -- --client-only

quality:
	@npm run validate

quality-full:
	@npm run validate:full

# quality, then the e2e suite, then test-payload; see scripts/release/release-check.sh.
release-check:
	@bash scripts/release/release-check.sh

# A small change, shipped at once as a pre-release: bare checks, PR merged without waiting for
# CI, tagged with force. See scripts/release/fast-release.sh and RELEASING.md.
fast-release:
	@test -n "$(V)" || { echo "usage: make fast-release V=X.Y.Z"; exit 2; }
	@bash scripts/release/fast-release.sh "$(V)" $(if $(GATE),--gate)

# Each test this branch added or changed, about 20 times (quiet, CPUs busy, slowed down), C under
# ASan + UBSan. See scripts/stress-new-tests.mjs and RELEASING.md "Stress gate".
stress-new-tests:
	@node scripts/stress-new-tests.mjs $(STRESS_ARGS)

# After a release, against a real console. See scripts/release/console-smoke.sh.
console-smoke:
	@test -n "$(HOST)" || { echo "usage: make console-smoke HOST=<ip> [V=X.Y.Z]"; exit 2; }
	@bash scripts/release/console-smoke.sh "$(HOST)" $(V)

quality-hardware:
	@npm run validate:hardware

ci: quality

ci-full: quality-full

# Root-level tests: syntax-check the node scripts that back the bench + smoke
# harnesses. Hardware smoke coverage lives in `make sweep` / `make validate`.
test-root:
	@echo "Syntax-checking root node scripts..."
	@node --check tests/smoke-hardware.mjs
	@node --check bench/run-sweep.mjs
	@node --check scripts/gen-fixtures.mjs
	@node --check scripts/check-lockfile.mjs
	@node scripts/check-lockfile.mjs --self-test
	@echo "Checking the client lockfile kept its libc metadata..."
	@node scripts/check-lockfile.mjs
	@python3 scripts/release/verify-android-apk.py --self-test
	@echo "✓ Root scripts valid"

test-engine: setup-engine
	@echo "Running Rust engine tests..."
	@# With cargo-nextest installed this runs the same tests the way scripts/validate-repo.mjs
	@# does (and CI, except for the C interop suite): test binaries side by side (most sit in
	@# network sleeps), each test in its own process, so the C interop tests' one server per
	@# process holds without --test-threads=1; engine/.config/nextest.toml serializes the
	@# timing-sensitive binaries.
	@# nextest skips doctests, so they run separately. Without nextest: cargo test, serially.
	@# The RAR tests start the ps5upload-unrar helper from the target directory: build it first.
	@cd $(ENGINE_DIR) && $(CARGO) build -p ps5upload-unrar
	@if $(CARGO) nextest --version >/dev/null 2>&1; then \
		cd $(ENGINE_DIR) && $(CARGO) nextest run --workspace --exclude ps5upload-ctest && \
		$(CARGO) test --workspace --exclude ps5upload-ctest --doc && \
		$(CARGO) nextest run -p ps5upload-ctest; \
	else \
		cd $(ENGINE_DIR) && $(CARGO) test --workspace --exclude ps5upload-ctest && \
		$(CARGO) test -p ps5upload-ctest -- --test-threads=1; \
	fi
	@echo "✓ Engine tests passed"
	@# Android cross-compile check. The engine cfg's some code out on
	@# Android (RAR, which needs the ps5upload-unrar helper program), so a call site added
	@# without the matching cfg builds fine on every desktop target and fails
	@# ONLY here. That is exactly how v5.31.0 shipped with no APK: every local
	@# gate was green on macOS while the Android build was broken, and it was
	@# not caught until the release workflow. `cargo check` is enough — this
	@# needs to catch a compile error, not produce an artifact.
	@if rustup target list --installed 2>/dev/null | grep -q aarch64-linux-android; then \
		echo "Checking engine against the Android target..."; \
		cd $(ENGINE_DIR) && $(CARGO) check -p ps5upload-engine --target aarch64-linux-android; \
		echo "✓ Engine compiles for Android"; \
	else \
		echo "⚠ aarch64-linux-android target not installed — SKIPPING the Android check."; \
		echo "  CI still runs it, so a cfg mistake will surface there instead of here."; \
		echo "  Install with: rustup target add aarch64-linux-android"; \
	fi

test-engine-coverage:
	@$(MAKE) coverage-engine

test-desktop: setup-engine
	@echo "Checking Tauri Rust shell..."
	@# No separate `cargo check --all-targets`: clippy --all-targets type-checks the same code
	@# (CI and scripts/validate-repo.mjs dropped it for the same reason).
	@cd $(CLIENT_DIR)/src-tauri && $(CARGO) clippy --all-targets -- -D warnings
	@cd $(CLIENT_DIR)/src-tauri && $(CARGO) test
	@echo "✓ Desktop Rust checks passed"

# Each host self-test runs under a time limit (scripts/run-limited.pl): one that hangs fails by
# name with a stack sample instead of silently eating CI's 20 minutes (twice in Oct 2026 a macOS
# runner hung in this target, and a cancelled job keeps no log).
SELFTEST_LIMIT ?= 240
# For the SMB copy test under the sanitizers: its threads hand over so many small pieces that it
# takes minutes with clang on a busy machine.
SELFTEST_LIMIT_SLOW ?= 600
RUN_LIMITED = perl $(CURDIR)/scripts/run-limited.pl $(SELFTEST_LIMIT)
# Binaries and fixtures of the host self-tests: per checkout, so two checkouts (or two users) running
# this at once do not overwrite each other's.
SELFTEST_DIR := $(CURDIR)/$(PAYLOAD_DIR)/build/selftests
# The host self-tests use clang, as the payload does: macOS's cc is clang, Linux's is GCC, whose
# format-truncation guesses fail -Werror on code that clang accepts.
SELFTEST_CC ?= $(if $(and $(filter Linux,$(shell uname)),$(shell command -v clang 2>/dev/null)),clang,cc)
# Self-tests of code that uses BSD's sysctl, statfs or unmount: the PS5 and macOS have them, Linux
# doesn't, so there they are skipped and say so (CI runs `make test-payload` on macOS).
SELFTEST_BSD := $(filter-out Linux,$(shell uname))
# A self-test that only compiles sysctl and never needs its answer runs on Linux too, with this.
SELFTEST_SYSCTL := $(if $(SELFTEST_BSD),,-D_GNU_SOURCE -I$(PAYLOAD_DIR)/tests/hostshim-linux)
SELFTEST_BSD_CC = $(if $(SELFTEST_BSD),$(SELFTEST_CC),:)
SELFTEST_BSD_RUN = $(if $(SELFTEST_BSD),$(RUN_LIMITED),:)
SELFTEST_BSD_OK = $(if $(SELFTEST_BSD),✓,skipped (macOS/FreeBSD only):)

# BearSSL built for the host, for the network sources daemon's self-tests (TLS fingerprints, Digest).
BEARSSL_HOST_DIR := $(SELFTEST_DIR)/bearssl
BEARSSL_HOST_LIB := $(BEARSSL_HOST_DIR)/libbearssl.a
BEARSSL_HOST_SRCS := $(sort $(wildcard third_party/bearssl/src/*/*.c))
BEARSSL_HOST_OBJS := $(patsubst third_party/bearssl/src/%.c,$(BEARSSL_HOST_DIR)/%.o,$(BEARSSL_HOST_SRCS))
$(BEARSSL_HOST_DIR)/%.o: third_party/bearssl/src/%.c
	@mkdir -p $(dir $@)
	@$(SELFTEST_CC) -O2 -w -Ithird_party/bearssl/inc -Ithird_party/bearssl/src -c -o $@ $<
$(BEARSSL_HOST_LIB): $(BEARSSL_HOST_OBJS)
	@rm -f $@
	@ar rcs $@ $^

test-payload: payload check-elfldr
	@echo "Validating payload binaries..."
	@for elf in "$(PAYLOAD_ELF)" "$(INSTALLER_ELF)"; do \
		if [ ! -s "$$elf" ]; then \
			echo "ERROR: $$elf is missing or empty."; \
			exit 1; \
		fi; \
		file "$$elf" | grep -q "ELF.*FreeBSD" || { \
			echo "ERROR: $$elf is not a PS5/FreeBSD ELF file."; \
			exit 1; \
		}; \
		if [ ! -s "$$elf.gz" ]; then \
			echo "ERROR: $$elf.gz is missing or empty."; \
			exit 1; \
		fi; \
		gzip -t "$$elf.gz" || { \
			echo "ERROR: $$elf.gz is not a valid gzip resource."; \
			exit 1; \
		}; \
	done
	@echo "✓ Main payload and PS5Upload installer are PS5 ELFs with gzip resources"
	@mkdir -p $(SELFTEST_DIR)
	@echo "Running the FW 4.03 Remote Play banner policy self-test (mock operations, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror \
		-I$(PAYLOAD_DIR)/include -o $(SELFTEST_DIR)/ps5upload-rp-banner-selftest \
		$(PAYLOAD_DIR)/tests/rp_banner_selftest.c $(PAYLOAD_DIR)/src/rp_banner_sdk_policy.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-rp-banner-selftest
	@echo "Running the Download to PS5 HTTP client self-test and fuzz loop (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/include -o $(SELFTEST_DIR)/ps5upload-http-download-selftest \
		$(PAYLOAD_DIR)/tests/http_download_selftest.c $(PAYLOAD_DIR)/src/http_download.c $(PAYLOAD_DIR)/src/http1.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-http-download-selftest
	@echo "✓ pieces over several connections, retries, a file that changes on the server, continuing kept pieces"
	@echo "Running Download to PS5 DNS fallback and resume record self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror \
		-I$(PAYLOAD_DIR)/include -o $(SELFTEST_DIR)/ps5upload-dl-dns-resume-selftest \
		$(PAYLOAD_DIR)/tests/dl_dns_resume_selftest.c $(PAYLOAD_DIR)/src/dl_dns.c $(PAYLOAD_DIR)/src/dl_resume.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-dl-dns-resume-selftest
	@echo "Running Stream & Install's USB relay self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/include -o $(SELFTEST_DIR)/ps5upload-stream-relay-selftest \
		$(PAYLOAD_DIR)/tests/stream_relay_selftest.c $(PAYLOAD_DIR)/src/stream_relay.c \
		$(PAYLOAD_DIR)/installer/http_range.c $(PAYLOAD_DIR)/smb/smbd_json.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-stream-relay-selftest
	@echo "Running Minion's library care self-test: trash, organize, leases (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-library-care-selftest \
		$(PAYLOAD_DIR)/tests/library_care_selftest.c $(PAYLOAD_DIR)/src/library_care.c $(PAYLOAD_DIR)/src/leases.c \
		$(PAYLOAD_DIR)/src/path_policy.c \
		$(PAYLOAD_DIR)/src/webui_codec.c $(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-library-care-selftest
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror \
		-I$(PAYLOAD_DIR)/include -o $(SELFTEST_DIR)/ps5upload-copy-check-selftest \
		$(PAYLOAD_DIR)/tests/copy_check_selftest.c $(PAYLOAD_DIR)/src/copy_check.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-copy-check-selftest
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/include -o $(SELFTEST_DIR)/ps5upload-klog-relay-selftest \
		$(PAYLOAD_DIR)/tests/klog_relay_selftest.c $(PAYLOAD_DIR)/src/klog_relay.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-klog-relay-selftest
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include -o $(SELFTEST_DIR)/ps5upload-life-port-selftest \
		$(PAYLOAD_DIR)/tests/life_port_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-life-port-selftest
	@echo "Running the archive extractor's tests (host build)..."
	@$(MAKE) -j$(JOBS) -C $(PAYLOAD_DIR)/extractor host-test
	@echo "Running paged answer keep self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include -o $(SELFTEST_DIR)/ps5upload-mgmt-page-keep-selftest \
		$(PAYLOAD_DIR)/tests/mgmt_page_keep_selftest.c -lpthread
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-mgmt-page-keep-selftest
	@echo "Running play-time launch/resume self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -o $(SELFTEST_DIR)/ps5upload-activity-selftest \
		$(PAYLOAD_DIR)/tests/activity_launch_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-activity-selftest
	@echo "Running play-time title pick self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-play-pick-selftest \
		$(PAYLOAD_DIR)/tests/play_pick_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-play-pick-selftest
	@echo "Running app-info layout self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -o $(SELFTEST_DIR)/ps5upload-app-info-selftest \
		$(PAYLOAD_DIR)/tests/app_info_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-app-info-selftest
	@echo "Running param.json key self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-json-key-selftest \
		$(PAYLOAD_DIR)/tests/json_key_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-json-key-selftest
	@echo "✓ a registered game's title is its en-US block's, not the one after defaultLanguage"
	@echo "Running file compare self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-file-compare-selftest \
		$(PAYLOAD_DIR)/tests/file_compare_selftest.c $(PAYLOAD_DIR)/src/file_compare.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-file-compare-selftest
	@echo "✓ the save write-back sees an edit that left the copy's size and mtime as they were"
	@echo "Running uninstall outcome self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-unregister-outcome-selftest \
		$(PAYLOAD_DIR)/tests/unregister_outcome_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-unregister-outcome-selftest
	@echo "Running install wait self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror \
		-I$(PAYLOAD_DIR)/include -o $(SELFTEST_DIR)/ps5upload-install-wait-selftest \
		$(PAYLOAD_DIR)/tests/install_wait_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-install-wait-selftest
	@echo "✓ the wait for the installer's answer renews the install lock as it goes, and a Stop ends it"
	@echo "Running folder re-bind self-test (host build, #1084)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-folder-rebind-selftest \
		$(PAYLOAD_DIR)/tests/folder_rebind_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-folder-rebind-selftest
	@echo "Running console-install guard self-test (host build, #884)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-DREGISTER_C_PATH='"$(PAYLOAD_DIR)/src/register.c"' \
		-o $(SELFTEST_DIR)/ps5upload-install-guard-selftest \
		$(PAYLOAD_DIR)/tests/install_guard_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-install-guard-selftest
	@echo "Running metadata title-id normalizer self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -o $(SELFTEST_DIR)/ps5upload-tmdb-id-selftest \
		$(PAYLOAD_DIR)/tests/tmdb_id_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-tmdb-id-selftest
	@echo "Running console port scan self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-net-ports-selftest \
		$(PAYLOAD_DIR)/tests/net_ports_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-net-ports-selftest
	@echo "Running fan servo self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-fan-servo-selftest \
		$(PAYLOAD_DIR)/tests/fan_servo_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-fan-servo-selftest
	@echo "✓ fan target writes keep the rest of the profile; the guard writes only after a reset and gives up after 5 failures"
	@echo "Running cheat XML UTF-16 normalizer self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-xml-encoding-selftest \
		$(PAYLOAD_DIR)/tests/xml_encoding_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-xml-encoding-selftest
	@echo "✓ UTF-16 SHN/MC4 cheat files convert so their cheats appear"
	@echo "Running web UI HTTP parser self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-webui-http-selftest \
		$(PAYLOAD_DIR)/tests/webui_http_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-webui-http-selftest
	@echo "Running webui strings lookup self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-webui-strings-selftest \
		$(PAYLOAD_DIR)/tests/webui_strings_selftest.c $(PAYLOAD_DIR)/src/webui_strings.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-webui-strings-selftest
	@echo "✓ GET /strings/<lang>.json answers only the embedded languages, never a crafted path"
	@echo "Running console package reader self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-pkg-info-selftest \
		$(PAYLOAD_DIR)/tests/pkg_info_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-pkg-info-selftest
	@echo "✓ the console page's package preview reads PS4/PS5 headers and refuses out-of-range offsets"
	@echo "Running the console's package rename self-test (host build, ASan + UBSan, real fake package)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/include -o $(SELFTEST_DIR)/ps5upload-pkg-name-selftest \
		$(PAYLOAD_DIR)/tests/pkg_name_selftest.c $(PAYLOAD_DIR)/src/pkg_info.c
	@# One line on purpose: the stress gate replays only the lines naming the binary, so each run
	@# unpacks its own fresh fixture (the test renames it in place) and removes it after.
	@rm -rf $(SELFTEST_DIR)/pkg-name-ps4.pkg $(SELFTEST_DIR)/pkg-name-fixture.pkg $(SELFTEST_DIR)/pkg-name-fixture.pkg.d && gzip -dc engine/crates/ps5upload-fpkg/tests/fixtures/ps4/synthetic.pkg.gz > $(SELFTEST_DIR)/pkg-name-ps4.pkg && gzip -dc $(PAYLOAD_DIR)/tests/fixtures/pkg_name_fixture.pkg.gz > $(SELFTEST_DIR)/pkg-name-fixture.pkg && $(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-pkg-name-selftest $(SELFTEST_DIR)/pkg-name-fixture.pkg $(SELFTEST_DIR)/pkg-name-ps4.pkg; rc=$$?; rm -rf $(SELFTEST_DIR)/pkg-name-ps4.pkg $(SELFTEST_DIR)/pkg-name-fixture.pkg $(SELFTEST_DIR)/pkg-name-fixture.pkg.d; exit $$rc
	@echo "✓ a fake package's name changes in place, as the engine changes it (same bytes), and a refused or cut-off rename leaves it as it was (#1140)"
	@echo "Running webui offline copy lookup self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-webui-offline-selftest \
		$(PAYLOAD_DIR)/tests/webui_offline_selftest.c $(PAYLOAD_DIR)/src/webui_offline.c $(PAYLOAD_DIR)/src/webui_http.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-webui-offline-selftest
	@echo "✓ GET /sw.js and /minion.appcache answer with their own types; the old /cache.appcache is 410 Gone; an old stored page is nudged to reload once"
	@echo "Running webui auth self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-webui-auth-selftest \
		$(PAYLOAD_DIR)/tests/webui_auth_selftest.c $(PAYLOAD_DIR)/src/webui_auth.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-webui-auth-selftest
	@# A 2 s connection deadline and a 1 s listener watch instead of the helper's 5 s each: the
	@# same timeout paths, a fraction of the wait.
	@echo "Running webui server self-test (host build, ~15 s)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -DWEBUI_CONN_MS=2000u -DWEBUI_WATCH_MS=1000u \
		-I$(PAYLOAD_DIR)/include -I$(AVA1_C) \
		-o $(SELFTEST_DIR)/ps5upload-webui-server-selftest \
		$(PAYLOAD_DIR)/tests/webui_server_selftest.c $(PAYLOAD_DIR)/src/webui_server.c \
		$(PAYLOAD_DIR)/src/webui_http.c $(PAYLOAD_DIR)/src/webui_auth.c $(PAYLOAD_DIR)/src/rate_gate.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-webui-server-selftest
	@echo "✓ silent, half-sent and flooding web clients never stall the helper; an idle connection holds no worker; transfers leave one worker for the page"
	@echo "Running webui codec self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-webui-codec-selftest \
		$(PAYLOAD_DIR)/tests/webui_codec_selftest.c $(PAYLOAD_DIR)/src/webui_codec.c \
		$(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-webui-codec-selftest
	@echo "✓ Unicode, quoted and very large folders survive the web UI's JSON both ways"
	@echo "Running console link self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-launch-link-selftest \
		$(PAYLOAD_DIR)/tests/launch_link_selftest.c $(PAYLOAD_DIR)/src/webui_codec.c \
		$(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-launch-link-selftest
	@echo "Running webui file transfer self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-webui-files-selftest \
		$(PAYLOAD_DIR)/tests/webui_files_selftest.c $(PAYLOAD_DIR)/src/webui_files.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-webui-files-selftest
	@echo "✓ text saves and uploads go through a same-folder temp + rename; a cut-off upload leaves no file; folders stream as a valid .tar"
	@echo "Running SMB daemon path/address/JSON self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/smb -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-smbd-path-selftest $(PAYLOAD_DIR)/tests/smbd_path_selftest.c \
		$(PAYLOAD_DIR)/smb/smbd_path.c $(PAYLOAD_DIR)/smb/smbd_json.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-smbd-path-selftest
	@echo "✓ share paths, server addresses and non-ASCII names parse; bad ones are refused"
	@echo "Running SMB daemon copy state-machine self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/smb -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-smbd-copy-selftest $(PAYLOAD_DIR)/tests/smbd_copy_selftest.c \
		$(PAYLOAD_DIR)/smb/smbd_copy.c $(PAYLOAD_DIR)/smb/smbd_path.c $(PAYLOAD_DIR)/smb/smbd_localfs.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-smbd-copy-selftest
	@echo "✓ share copies go through a part file, survive a dropped server, cancel and refuse cleanly, with several reads in flight answered out of order, one read ahead, or one at a time"
	@echo "Running SMB daemon copy self-test again (host build, ASan + UBSan: the read-ahead and window buffers and threads on every way out)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/smb -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-smbd-copy-asan-selftest $(PAYLOAD_DIR)/tests/smbd_copy_selftest.c \
		$(PAYLOAD_DIR)/smb/smbd_copy.c $(PAYLOAD_DIR)/smb/smbd_path.c $(PAYLOAD_DIR)/smb/smbd_localfs.c
	@perl $(CURDIR)/scripts/run-limited.pl $(SELFTEST_LIMIT_SLOW) $(SELFTEST_DIR)/ps5upload-smbd-copy-asan-selftest
	@echo "✓ share copies with and without the read-ahead free what they hold however they end"
	@echo "Running FTP reply and listing parser self-test and fuzz loop (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/smb \
		-o $(SELFTEST_DIR)/ps5upload-ftp-parse-selftest $(PAYLOAD_DIR)/tests/ftp_parse_selftest.c $(PAYLOAD_DIR)/smb/ftp_parse.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-ftp-parse-selftest
	@echo "✓ MLSD, Unix and Windows listings from real servers, passive replies, FEAT and PWD read right; random lines are refused safely"
	@$(MAKE) --no-print-directory $(BEARSSL_HOST_LIB)
	@echo "Running the rule for where a WebDAV redirect may lead (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror \
		-I$(PAYLOAD_DIR)/smb -o $(SELFTEST_DIR)/ps5upload-net-scope-selftest $(PAYLOAD_DIR)/tests/net_scope_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-net-scope-selftest
	@echo "Running TLS fingerprint, certificate-name and connection address self-test and fuzz loop (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-DNIO_SELFTEST -I$(PAYLOAD_DIR)/smb -I$(PAYLOAD_DIR)/include -Ithird_party/bearssl/inc \
		-o $(SELFTEST_DIR)/ps5upload-nio-selftest $(PAYLOAD_DIR)/tests/nio_selftest.c $(PAYLOAD_DIR)/smb/nio.c $(BEARSSL_HOST_LIB)
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-nio-selftest
	@echo "✓ certificate fingerprints match the desktop app's; names and expiry come out of a certificate, broken ones are refused"
	@echo "✓ a redirect never connects to loopback, and from a server on the internet never to an address at home, whichever address of a name it is"
	@echo "Running the FTP client against a fake server (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/smb -I$(PAYLOAD_DIR)/include -Ithird_party/bearssl/inc \
		-o $(SELFTEST_DIR)/ps5upload-ftpfs-selftest $(PAYLOAD_DIR)/tests/ftpfs_selftest.c $(PAYLOAD_DIR)/smb/ftpfs.c \
		$(PAYLOAD_DIR)/smb/ftp_parse.c $(PAYLOAD_DIR)/smb/nio.c $(PAYLOAD_DIR)/smb/smbd_path.c $(BEARSSL_HOST_LIB)
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-ftpfs-selftest
	@echo "Running HTTP/1.1 response reader self-test and fuzz loop (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-http1-selftest $(PAYLOAD_DIR)/tests/http1_selftest.c $(PAYLOAD_DIR)/src/http1.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-http1-selftest
	@echo "Running WebDAV listing (PROPFIND XML) self-test and fuzz loop (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -w -I$(PAYLOAD_DIR)/third_party/yxml \
		-c -o $(SELFTEST_DIR)/yxml-asan.o $(PAYLOAD_DIR)/third_party/yxml/yxml.c
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/smb \
		-I$(PAYLOAD_DIR)/third_party/yxml -o $(SELFTEST_DIR)/ps5upload-dav-xml-selftest $(PAYLOAD_DIR)/tests/dav_xml_selftest.c \
		$(PAYLOAD_DIR)/smb/dav_xml.c $(SELFTEST_DIR)/yxml-asan.o
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-dav-xml-selftest
	@echo "Running WebDAV Basic and Digest sign-in self-test and fuzz loop (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/smb -I$(PAYLOAD_DIR)/include -Ithird_party/bearssl/inc \
		-o $(SELFTEST_DIR)/ps5upload-http-auth-selftest $(PAYLOAD_DIR)/tests/http_auth_selftest.c $(PAYLOAD_DIR)/smb/http_auth.c \
		$(PAYLOAD_DIR)/smb/nio.c $(BEARSSL_HOST_LIB)
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-http-auth-selftest
	@echo "✓ HTTP answers, WebDAV listings from real servers and Digest sign-in (RFC vectors) read right; random input is refused safely"
	@echo "Running WebDAV redirect URL self-test and fuzz loop (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/smb \
		-o $(SELFTEST_DIR)/ps5upload-dav-url-selftest $(PAYLOAD_DIR)/tests/dav_url_selftest.c $(PAYLOAD_DIR)/smb/dav_url.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-dav-url-selftest
	@echo "Running WebDAV User-Agent self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror \
		-I$(PAYLOAD_DIR)/smb -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-user-agent-selftest $(PAYLOAD_DIR)/tests/user_agent_selftest.c $(PAYLOAD_DIR)/smb/smbd_json.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-user-agent-selftest
	@echo "Running the WebDAV client against fake servers (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-DNIO_SELFTEST -I$(PAYLOAD_DIR)/smb -I$(PAYLOAD_DIR)/include -Ithird_party/bearssl/inc -I$(PAYLOAD_DIR)/third_party/yxml \
		-o $(SELFTEST_DIR)/ps5upload-davfs-selftest $(PAYLOAD_DIR)/tests/davfs_selftest.c $(PAYLOAD_DIR)/smb/davfs.c \
		$(PAYLOAD_DIR)/smb/dav_url.c $(PAYLOAD_DIR)/smb/dav_xml.c $(PAYLOAD_DIR)/smb/http_auth.c $(PAYLOAD_DIR)/smb/nio.c \
		$(PAYLOAD_DIR)/smb/smbd_path.c $(PAYLOAD_DIR)/src/http1.c $(SELFTEST_DIR)/yxml-asan.o $(BEARSSL_HOST_LIB)
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-davfs-selftest
	@echo "✓ a read a WebDAV server sends on arrives whole and never reaches loopback or, from the internet, the home network; a folder that moved says where instead of listing as empty"
	@echo "Checking the WebDAV client's stack frames (the PS5 build's compiler and flags)..."
	@if [ "$$(uname)" = Darwin ] && ! [ -d "$$("$(PS5_PAYLOAD_SDK)/bin/prospero-llvm-config" --bindir 2>/dev/null)" ]; then \
		echo "note: no LLVM for the PS5 SDK on this Mac: stack frames not checked (Linux CI does)"; \
	else $(MAKE) --no-print-directory -C $(PAYLOAD_DIR)/smb frame-check; fi
	@echo "Running game library scan self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/smb -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-smbd-library-selftest $(PAYLOAD_DIR)/tests/smbd_library_selftest.c \
		$(PAYLOAD_DIR)/smb/smbd_library.c $(PAYLOAD_DIR)/smb/smbd_image.c $(PAYLOAD_DIR)/smb/smbd_localfs.c \
		$(PAYLOAD_DIR)/smb/smbd_path.c $(PAYLOAD_DIR)/smb/smbd_json.c $(PAYLOAD_DIR)/src/pkg_info.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-smbd-library-selftest
	@echo "✓ the library scan finds packages, folder dumps and images with their covers, stays inside its limits and never walks a dump"
	@echo "Running the shared library cases through the PS5 page's reader (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/smb -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-library-cases-selftest $(PAYLOAD_DIR)/tests/library_cases_selftest.c \
		$(PAYLOAD_DIR)/smb/smbd_library.c $(PAYLOAD_DIR)/smb/smbd_image.c $(PAYLOAD_DIR)/smb/smbd_localfs.c \
		$(PAYLOAD_DIR)/smb/smbd_path.c $(PAYLOAD_DIR)/smb/smbd_json.c $(PAYLOAD_DIR)/src/pkg_info.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-library-cases-selftest tests/library-cases
	@echo "✓ every case in tests/library-cases (docs/library-rules.md) lists as the case says"
	@echo "Running stream install serve session self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/smb -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-smbd-serve-selftest $(PAYLOAD_DIR)/tests/smbd_serve_selftest.c \
		$(PAYLOAD_DIR)/smb/smbd_serve.c $(PAYLOAD_DIR)/smb/smbd_localfs.c $(PAYLOAD_DIR)/smb/smbd_path.c \
		$(PAYLOAD_DIR)/smb/smbd_json.c $(PAYLOAD_DIR)/installer/http_range.c $(PAYLOAD_DIR)/installer/jobs.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-smbd-serve-selftest
	@echo "✓ a share's package is served to Sony's installer by range, tail first and head again, never cut short by a read that recovers, counted by exact coverage, and ends when done, stalled or unreadable"
	@echo "Running SMB daemon replacement self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -DSMBD_DIR='"$(SELFTEST_DIR)/ps5upload-smbc-selftest.d"' \
		-I$(PAYLOAD_DIR)/smb -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-smb-client-selftest $(PAYLOAD_DIR)/tests/smb_client_selftest.c \
		$(PAYLOAD_DIR)/smb/smbd_json.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-smb-client-selftest
	@echo "✓ a daemon of another build is replaced, but not while Sony still reads an install from it"
	@echo "Running self-test for a package in parts on the PS5 (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/smb -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-pkg-parts-selftest $(PAYLOAD_DIR)/tests/pkg_parts_selftest.c \
		$(PAYLOAD_DIR)/src/pkg_parts.c $(PAYLOAD_DIR)/smb/smbd_partsfs.c $(PAYLOAD_DIR)/smb/smbd_serve.c \
		$(PAYLOAD_DIR)/smb/smbd_path.c $(PAYLOAD_DIR)/smb/smbd_json.c $(PAYLOAD_DIR)/installer/http_range.c \
		$(PAYLOAD_DIR)/installer/jobs.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-pkg-parts-selftest tests/pkg-parts-cases.txt
	@echo "✓ a package in parts is served to Sony's installer as the one file it was; a missing, cut-off or foreign part is named and refused, and one that changes ends the install"
	@echo "Running disk image metadata self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/smb -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-smbd-image-selftest $(PAYLOAD_DIR)/tests/smbd_image_selftest.c \
		$(PAYLOAD_DIR)/smb/smbd_image.c $(PAYLOAD_DIR)/src/pkg_info.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-smbd-image-selftest
	@echo "✓ .exfat, .ffpkg and .ffpfs images name themselves from sce_sys/param.json with their icon0.png in a few small reads; a compressed or foreign one says why"
	@echo "Running console page network-share routes self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include -I$(PAYLOAD_DIR)/smb \
		-I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen -I$(AVA1_C)/third_party/monocypher \
		-o $(SELFTEST_DIR)/ps5upload-webui-smb-selftest $(PAYLOAD_DIR)/tests/webui_smb_selftest.c \
		$(PAYLOAD_DIR)/src/webui_smb.c $(PAYLOAD_DIR)/src/smb_shares.c $(PAYLOAD_DIR)/smb/smbd_json.c \
		$(PAYLOAD_DIR)/smb/smbd_path.c $(AVA1_C)/third_party/monocypher/monocypher.c \
		$(PAYLOAD_DIR)/src/leases.c $(PAYLOAD_DIR)/src/lease_guard.c $(PAYLOAD_DIR)/src/library_manifest.c \
		$(PAYLOAD_DIR)/src/console_events.c $(PAYLOAD_DIR)/src/webui_codec.c $(AVA1_C)/gen/ava1_gen.c \
		$(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-webui-smb-selftest
	@echo "✓ saved shares keep passwords out of the page and the file; copies obey the helper's path policy"
	@echo "Running path policy self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-path-policy-selftest $(PAYLOAD_DIR)/tests/path_policy_selftest.c \
		$(PAYLOAD_DIR)/src/path_policy.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-path-policy-selftest
	@echo "✓ the trust store and the saved shares' key are refused under /data and /user/data alike"
	@echo "Running shell protected-path self-test (host build)..."
	@$(SELFTEST_BSD_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-include $(PAYLOAD_DIR)/tests/hostshim/nmount_shim.h \
		-o $(SELFTEST_DIR)/ps5upload-shell-protected-selftest $(PAYLOAD_DIR)/tests/shell_protected_selftest.c \
		$(PAYLOAD_DIR)/src/shell_builtin.c $(PAYLOAD_DIR)/src/path_policy.c $(PAYLOAD_DIR)/src/klog_relay.c
	@$(SELFTEST_BSD_RUN) $(SELFTEST_DIR)/ps5upload-shell-protected-selftest
	@echo "$(SELFTEST_BSD_OK) the shell cannot read, delete, move or lock the trust store either"
	@echo "Running file index name-match self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-index-glob-selftest $(PAYLOAD_DIR)/tests/index_glob_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-index-glob-selftest
	@echo "✓ index name patterns match in linear time, whatever the pattern"
	@echo "Running file manager prefs self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-files-prefs-selftest \
		$(PAYLOAD_DIR)/tests/files_prefs_selftest.c $(PAYLOAD_DIR)/src/files_prefs.c $(PAYLOAD_DIR)/src/webui_codec.c \
		$(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-files-prefs-selftest
	@echo "✓ pinned/recent folders stay bounded; a garbled prefs file reads as empty; saves are atomic"
	@echo "Running multi-device mesh self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-mesh-selftest \
		$(PAYLOAD_DIR)/tests/mesh_selftest.c $(PAYLOAD_DIR)/src/mesh.c $(PAYLOAD_DIR)/src/webui_codec.c \
		$(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-mesh-selftest
	@echo "✓ devices connect (or ask, and are allowed or declined), are listed, renamed, blocked and pruned; locks lapse; shared documents keep their revision"
	@echo "Running PS5Upload Play's loopback app API self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror \
		-I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-app-api-selftest \
		$(PAYLOAD_DIR)/tests/app_api_selftest.c $(PAYLOAD_DIR)/src/app_api.c $(PAYLOAD_DIR)/src/webui_http.c \
		$(PAYLOAD_DIR)/src/webui_codec.c $(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-app-api-selftest
	@echo "✓ the app API answers only 127.0.0.1/localhost Hosts with no Origin, within its size limit; Remote Play turns on only when confirmed"
	@echo "Running Play Rooms hosted-by marker + one-time grant self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror \
		-I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-play-host-selftest \
		$(PAYLOAD_DIR)/tests/play_host_selftest.c $(PAYLOAD_DIR)/src/play_host.c \
		$(PAYLOAD_DIR)/src/webui_codec.c $(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-play-host-selftest
	@echo "✓ a room is kept per engine, replaced whole, gone after its time, bounded and cleaned; a grant is handed out once and expires"
	@echo "Running the helper's request-rate gate self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/include -o $(SELFTEST_DIR)/ps5upload-rate-gate-selftest \
		$(PAYLOAD_DIR)/tests/rate_gate_selftest.c $(PAYLOAD_DIR)/src/rate_gate.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-rate-gate-selftest
	@echo "✓ a person's pace is always served; only a source that keeps going while told to wait waits longer, never banned"
	@echo "Running PS5Upload Play install self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror \
		-I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-play-app-selftest \
		$(PAYLOAD_DIR)/tests/play_app_selftest.c $(PAYLOAD_DIR)/src/play_app.c \
		$(PAYLOAD_DIR)/src/webui_codec.c $(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-play-app-selftest
	@echo "✓ PS5Upload Play installs the store app's way: staging, one folder rename or an overlay with param.json last, the same receipt"
	@echo "Running the tailnet core's unit tests (host build, ASan + UBSan)..."
	@$(MAKE) -j$(JOBS) -s -C tailnet test
	@$(MAKE) -j$(JOBS) -s -C tailnet SAN=1 lib
	@echo "Running the tailnet node self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen -Itailnet/include \
		-o $(SELFTEST_DIR)/ps5upload-tailnet-node-selftest \
		$(PAYLOAD_DIR)/tests/tailnet_node_selftest.c $(PAYLOAD_DIR)/src/tailnet_node.c $(PAYLOAD_DIR)/src/webui_codec.c \
		$(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c \
		tailnet/build/asan/libtailnet.a tailnet/build/asan/liblwip.a tailnet/build/asan/libbearssl.a
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-tailnet-node-selftest
	@echo "✓ tailnet: on/off/sign-out, rename, renew, the allow-list, more ports (list, all, FTP helper), extra public addresses, rest/wake cycles in every state, settings on disk (no auth key stored), status JSON; core crypto, WireGuard, disco, STUN, IP"
	@echo "Running lease table self-test (host build, ASan + UBSan: overlap, modes, TTL, fencing, aliases, waiting, the RPC gate)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-lease-selftest \
		$(PAYLOAD_DIR)/tests/lease_selftest.c $(PAYLOAD_DIR)/src/leases.c $(PAYLOAD_DIR)/src/lease_guard.c $(PAYLOAD_DIR)/src/webui_codec.c \
		$(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-lease-selftest
	@echo "✓ leases overlap both ways, modes follow the table, lapse, fence, alias the mesh locks, cap their waiters, and guard deletes and moves"
	@echo "Running console journal self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-console-events-selftest \
		$(PAYLOAD_DIR)/tests/console_events_selftest.c $(PAYLOAD_DIR)/src/console_events.c $(PAYLOAD_DIR)/src/webui_codec.c \
		$(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-console-events-selftest
	@echo "✓ the journal resumes from since N, says gap on overrun or a new boot, filters, coalesces progress and caps its waiters"
	@echo "Running shared library cache self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-library-manifest-selftest \
		$(PAYLOAD_DIR)/tests/library_manifest_selftest.c $(PAYLOAD_DIR)/src/library_manifest.c $(PAYLOAD_DIR)/src/console_events.c \
		$(PAYLOAD_DIR)/src/webui_codec.c $(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-library-manifest-selftest
	@echo "✓ one scan is everyone's: rev rises with new results and our own writes, not_modified, a stale share rescans once"
	@echo "Running the SFTP client's SSH self-tests (host build, ASan + UBSan; BearSSL from the tailnet build above)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/smb -I$(PAYLOAD_DIR)/smb/ssh -I$(PAYLOAD_DIR)/include -Ithird_party/bearssl/inc \
		-Ithird_party/bearssl/src -I$(AVA1_C)/third_party/monocypher \
		-o $(SELFTEST_DIR)/ps5upload-ssh-selftest $(PAYLOAD_DIR)/tests/ssh_selftest.c \
		$(PAYLOAD_DIR)/smb/ssh/ssh_buf.c $(PAYLOAD_DIR)/smb/ssh/ssh_crypto.c $(PAYLOAD_DIR)/smb/ssh/ssh_kex.c \
		$(PAYLOAD_DIR)/smb/ssh/ssh_key.c $(PAYLOAD_DIR)/smb/ssh/sftp_wire.c $(PAYLOAD_DIR)/smb/smbd_path.c \
		$(AVA1_C)/third_party/monocypher/monocypher.c tailnet/build/asan/libbearssl.a
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-ssh-selftest
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/smb -I$(PAYLOAD_DIR)/smb/ssh -I$(PAYLOAD_DIR)/include -Ithird_party/bearssl/inc \
		-Ithird_party/bearssl/src -I$(AVA1_C)/third_party/monocypher \
		-o $(SELFTEST_DIR)/ps5upload-ssh-hostile-selftest $(PAYLOAD_DIR)/tests/ssh_hostile_selftest.c \
		$(PAYLOAD_DIR)/smb/ssh/ssh_buf.c $(PAYLOAD_DIR)/smb/ssh/ssh_crypto.c $(PAYLOAD_DIR)/smb/ssh/ssh_kex.c \
		$(PAYLOAD_DIR)/smb/ssh/ssh_key.c $(PAYLOAD_DIR)/smb/ssh/ssh.c $(PAYLOAD_DIR)/smb/smbd_path.c \
		$(AVA1_C)/third_party/monocypher/monocypher.c tailnet/build/asan/libbearssl.a
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-ssh-hostile-selftest
	@echo "✓ SFTP: Ed25519/X25519 vectors, OpenSSH fingerprints, strict key exchange or AES-GCM only, no CBC/SHA-1/group1, both ciphers refuse a flipped bit, RSA and ed25519 keys sign; a hostile server (bad length, padding, tag, signature, downgrade, strict-kex break) is refused before any user data is sent; a cancel ends a wait at once"
	@echo "Running console page tasks self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-console-tasks-selftest \
		$(PAYLOAD_DIR)/tests/console_tasks_selftest.c $(PAYLOAD_DIR)/src/console_tasks.c $(PAYLOAD_DIR)/src/webui_codec.c \
		$(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-console-tasks-selftest
	@echo "✓ the apps see what the page started, how it ended and that it was cancelled, and nothing a PC started"
	@echo "Running console page queue self-test (host build, #982)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-console-queue-selftest \
		$(PAYLOAD_DIR)/tests/console_queue_selftest.c $(PAYLOAD_DIR)/src/console_queue.c $(PAYLOAD_DIR)/src/webui_codec.c \
		$(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-console-queue-selftest
	@echo "✓ the console's queue runs in order, one at a time; cancel, move to top, failures go on, a restart pauses after an install"
	@echo "Running install cancel on the console self-test (host build, Sony calls stubbed, #1017)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-install-cancel-selftest \
		$(PAYLOAD_DIR)/tests/install_cancel_selftest.c $(PAYLOAD_DIR)/src/install_cancel.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-install-cancel-selftest 2>/dev/null
	@echo "✓ a cancel finds the task by content id and kind, stops it, unregisters it and checks it is gone; any refusal stops there"
	@echo "Running helper log levels self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-plog-selftest \
		$(PAYLOAD_DIR)/tests/plog_selftest.c $(PAYLOAD_DIR)/src/plog.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-plog-selftest
	@echo "✓ per-category levels gate lines, a raise ends on time, bad settings change nothing"
	@echo "Running AVA1 connection-end ring self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/include -o $(SELFTEST_DIR)/ps5upload-ava1-ends-selftest \
		$(PAYLOAD_DIR)/tests/ava1_ends_selftest.c $(PAYLOAD_DIR)/src/ava1_ends.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-ava1-ends-selftest
	@echo "✓ the newest 50 connection ends are kept across a restart, one line each, in a file a bug report reads"
	@echo "Running Download to PS5 leftover clean-up self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/include -o $(SELFTEST_DIR)/ps5upload-dl-inflight-selftest \
		$(PAYLOAD_DIR)/tests/dl_inflight_selftest.c $(PAYLOAD_DIR)/src/dl_inflight.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-dl-inflight-selftest
	@echo "✓ a .part left by a helper that stopped is removed at the next start; nothing else is ever deleted"
	@echo "Running Show on TV / Show on PC handoff self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-files-handoff-selftest \
		$(PAYLOAD_DIR)/tests/files_handoff_selftest.c $(PAYLOAD_DIR)/src/files_handoff.c $(PAYLOAD_DIR)/src/files_prefs.c \
		$(PAYLOAD_DIR)/src/webui_codec.c $(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-files-handoff-selftest
	@echo "✓ a handoff opens once, expires after two minutes, and the PC reads the same prefs as the console"
	@echo "Running Install through a computer self-test (host build)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/include -I$(PAYLOAD_DIR)/smb \
		-I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen -I$(AVA1_C)/third_party/monocypher \
		-o $(SELFTEST_DIR)/ps5upload-install-help-selftest $(PAYLOAD_DIR)/tests/install_help_selftest.c \
		$(PAYLOAD_DIR)/src/install_help.c $(PAYLOAD_DIR)/src/smb_shares.c $(PAYLOAD_DIR)/smb/smbd_json.c \
		$(PAYLOAD_DIR)/smb/smbd_path.c $(AVA1_C)/third_party/monocypher/monocypher.c \
		$(PAYLOAD_DIR)/src/webui_codec.c $(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-install-help-selftest
	@echo "✓ an engine offers, takes the page's request and reports it; timeouts, Stop and refused input all end it plainly"
	@echo "Running the PC keyboard and mouse (vinput) self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-vinput-selftest \
		$(PAYLOAD_DIR)/tests/vinput_selftest.c $(PAYLOAD_DIR)/src/vinput.c \
		$(PAYLOAD_DIR)/src/webui_codec.c $(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-vinput-selftest
	@echo "✓ the stub says not supported; sessions open, hand over and close; a missed heartbeat or a stop lets go of every key"
	@echo "Running the keyboard & mouse companion + relay self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -DVWIRE_DIR='"/tmp"' -DFRESH_ASK_MS=700 -I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-vinput-relay-selftest \
		$(PAYLOAD_DIR)/tests/vinput_relay_selftest.c $(PAYLOAD_DIR)/src/vinput_relay.c $(PAYLOAD_DIR)/src/vinput_companion.c \
		$(PAYLOAD_DIR)/src/vinput_wire.c $(PAYLOAD_DIR)/src/vinput.c \
		$(PAYLOAD_DIR)/src/webui_codec.c $(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-vinput-relay-selftest
	@echo "✓ the companion takes only its token and one helper; the relay starts it, kills a silent one, starts it again with the devices, and never restarts one that did not get through Init on its own"
	@echo "Running the Play Together controllers (vpad) self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-vpad-selftest \
		$(PAYLOAD_DIR)/tests/vpad_selftest.c $(PAYLOAD_DIR)/src/vpad.c \
		$(PAYLOAD_DIR)/src/webui_codec.c $(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-vpad-selftest
	@echo "✓ pads open, resume and refuse another owner; old states are ignored; a silent pad rests once, an abandoned one goes; close, output and a stop remove them"
	@echo "Running webui settings + tile self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -DWEBUI_TILE_HOST_TEST -I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-webui-settings-selftest \
		$(PAYLOAD_DIR)/tests/webui_settings_selftest.c $(PAYLOAD_DIR)/src/webui_settings.c \
		$(PAYLOAD_DIR)/src/webui_tile.c $(PAYLOAD_DIR)/src/webui_codec.c \
		$(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-webui-settings-selftest
	@echo "✓ a missing or garbled settings file falls back to defaults; the tile is written only when it differs"
	@echo "Running webui input log self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-webui-inputlog-selftest \
		$(PAYLOAD_DIR)/tests/webui_inputlog_selftest.c $(PAYLOAD_DIR)/src/webui_inputlog.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-webui-inputlog-selftest
	@echo "✓ the controller input log takes only plain short lines and never grows past its 64 KiB ring"
	@echo "Running webui cheat download store self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-webui-cheats-store-selftest \
		$(PAYLOAD_DIR)/tests/webui_cheats_store_selftest.c $(PAYLOAD_DIR)/src/webui_cheats_store.c \
		$(PAYLOAD_DIR)/src/webui_files.c $(PAYLOAD_DIR)/src/webui_codec.c \
		$(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-webui-cheats-store-selftest
	@echo "✓ a downloaded cheat is stored only under a plain name with its format's extension, through a same-folder temp + rename"
	@echo "Running snapshots self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-backup-selftest \
		$(PAYLOAD_DIR)/tests/backup_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-backup-selftest
	@echo "✓ a snapshot restores byte for byte, the newest five are kept, the list stays valid and inside its buffer; a restore that put nothing back is not ok"
	@echo "Running failed request log self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-rpc-fail-log-selftest \
		$(PAYLOAD_DIR)/tests/rpc_fail_log_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-rpc-fail-log-selftest
	@echo "✓ a missing file is not logged, and a failure that repeats is one line with its count"
	@echo "Running file replace self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-atomic-file-selftest \
		$(PAYLOAD_DIR)/tests/atomic_file_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-atomic-file-selftest
	@echo "✓ a replaced file is on disk before its rename, and a failure leaves the old one"
	@echo "Running PSN sign-in backup self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-profile-np-selftest \
		$(PAYLOAD_DIR)/tests/profile_np_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-profile-np-selftest
	@echo "✓ a sign-in backup restores byte for byte, stays the first one, and a damaged one writes nothing wrong"
	@echo "Running account name self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-profile-name-selftest \
		$(PAYLOAD_DIR)/tests/profile_name_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-profile-name-selftest
	@echo "✓ a rename passes the registry field's own size, and a name too long is refused, not cut"
	@echo "Running notification store self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-notif-selftest \
		$(PAYLOAD_DIR)/tests/notif_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-notif-selftest
	@echo "✓ saved notifications come back exactly, the sequence never rewinds, a cut store keeps what it can"
	@echo "Running JSON string escape self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-json-escape-selftest \
		$(PAYLOAD_DIR)/tests/json_escape_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-json-escape-selftest
	@echo "✓ a quote, a backslash or a control byte in a string cannot break a reply"
	@echo "Running drive partitions self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror \
		-I$(PAYLOAD_DIR)/include -o $(SELFTEST_DIR)/ps5upload-drive-partitions-selftest \
		$(PAYLOAD_DIR)/tests/drive_partitions_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-drive-partitions-selftest
	@echo "✓ every partition of a USB drive is listed with its own mount point, format and space"
	@echo "Running UTF-8 cut self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-utf8-cut-selftest \
		$(PAYLOAD_DIR)/tests/utf8_cut_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-utf8-cut-selftest
	@echo "✓ a path cut short on a status line keeps whole characters"
	@echo "Running user delete gate self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-user-guard-selftest \
		$(PAYLOAD_DIR)/tests/user_guard_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-user-guard-selftest
	@echo "✓ a signed-in user is never deleted, and an unknown state counts as signed in"
	@echo "Running left-behind extraction request self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-archive-request-selftest \
		$(PAYLOAD_DIR)/tests/archive_request_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-archive-request-selftest
	@echo "✓ a request an extractor never read (it can hold a password) is deleted, one it may still read is kept"
	@echo "Running extraction clean-up self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -DEXTRACT_DIR='"$(SELFTEST_DIR)/ps5upload-extract-selftest.d"' \
		-I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(AVA1_C)/third_party/monocypher -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-archive-extract-selftest \
		$(PAYLOAD_DIR)/tests/archive_extract_selftest.c $(PAYLOAD_DIR)/src/webui_codec.c \
		$(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-archive-extract-selftest
	@echo "✓ an extraction that does not finish removes the folder it made, never one somebody else put there"
	@echo "Running image unpack self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-ffpfsc-unpack-selftest $(PAYLOAD_DIR)/tests/ffpfsc_unpack_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-ffpfsc-unpack-selftest
	@echo "✓ an unpack that fails at the end leaves nothing open or behind, and never replaces a file that arrived meanwhile"
	@echo "Running console convert self-test (host build)..."
	@$(SELFTEST_BSD_CC) -O2 -Wall -Wextra -Werror -pthread -DCONSOLE_CONVERT_SELFTEST -DCONVERT_START_MS=1500 \
		-DCONVERT_KILL_AFTER_MS=1000 -DCONVERT_KILL_WAIT_MS=1000 -DCONVERT_POWER_TICK_MS=100 \
		-I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-console-convert-selftest \
		$(PAYLOAD_DIR)/tests/console_convert_selftest.c $(PAYLOAD_DIR)/src/console_convert.c \
		$(PAYLOAD_DIR)/src/console_convert_wire.c $(PAYLOAD_DIR)/src/webui_codec.c \
		$(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(SELFTEST_BSD_RUN) $(SELFTEST_DIR)/ps5upload-console-convert-selftest
	@echo "$(SELFTEST_BSD_OK) the converter's request, status (also cut short or garbage), Stop, kill, leftover sweep and zstd runtime"
	@echo "Running AVA1 in-flight RPC gate self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(AVA1_C) \
		-o $(SELFTEST_DIR)/ps5upload-ava1-rpc-gate-selftest \
		$(PAYLOAD_DIR)/tests/ava1_rpc_gate_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-ava1-rpc-gate-selftest
	@echo "✓ the helper's exit waits for web UI calls and refuses new ones"
	@echo "Running cheat title list self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-cheats-list-selftest \
		$(PAYLOAD_DIR)/tests/cheats_list_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-cheats-list-selftest
	@echo "✓ a large or badly encoded cheat pack lists as valid, bounded JSON"
	@echo "Running cheat JSON field self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-cheats-json-selftest \
		$(PAYLOAD_DIR)/tests/cheats_json_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-cheats-json-selftest
	@echo "✓ a cheat's name is never taken for the game's; escapes decode; slips in a file do not lose its fields"
	@echo "Running cheat reply self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-cheats-reply-selftest \
		$(PAYLOAD_DIR)/tests/cheats_reply_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-cheats-reply-selftest
	@echo "✓ an XML attribute is never read past its tag; a cheat list too long for its reply ends at a whole cheat"
	@echo "Running cheat apply-plan self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-cheats-plan-selftest \
		$(PAYLOAD_DIR)/tests/cheats_plan_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-cheats-plan-selftest
	@echo "✓ a cheat's code caves are written before the jumps into them, and removed after"
	@echo "Running cheat engine guard self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-cheats-guard-selftest \
		$(PAYLOAD_DIR)/tests/cheats_guard_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-cheats-guard-selftest
	@echo "✓ the cheat engine switch survives a helper restart, and a game its cheats keep crashing is paused"
	@echo "Running cheat session self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-cheats-session-selftest \
		$(PAYLOAD_DIR)/tests/cheats_session_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-cheats-session-selftest
	@echo "✓ saved cheats apply once the game's code is loaded, are put back when the game undoes them, and say why when they cannot"
	@echo "Running cheat file removal self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-cheats-remove-selftest \
		$(PAYLOAD_DIR)/tests/cheats_remove_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-cheats-remove-selftest
	@echo "✓ removing one cheat file leaves the other files' switches on their own cheats"
	@echo "Running XML game patch self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-game-patch-selftest \
		$(PAYLOAD_DIR)/tests/game_patch_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-game-patch-selftest
	@echo "✓ PS-Game-Patch XML entries parse to the addresses, patterns and bytes GoldHEN would write"
	@echo "Running title dump self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-app-dump-selftest \
		$(PAYLOAD_DIR)/tests/app_dump_selftest.c $(PAYLOAD_DIR)/src/app_dump_core.c \
		$(PAYLOAD_DIR)/src/app_dump_journal.c $(PAYLOAD_DIR)/src/app_dump_pkg.c \
		$(PAYLOAD_DIR)/src/app_dump_fself.c $(PAYLOAD_DIR)/src/app_dump_self.c $(PAYLOAD_DIR)/src/app_dump_gpu.c $(PAYLOAD_DIR)/src/app_dump_sha256.c \
		$(PAYLOAD_DIR)/src/webui_codec.c $(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-app-dump-selftest
	@echo "✓ a running title dumps with its package entries, appmeta, trophy and DLC; a stop leaves dump-incomplete.txt; one cut off at any step goes on to the same files; decryption failures are counted, an unknown firmware keeps the plain copy"
	@echo "Running trophy account fix self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-trophy-fix-selftest \
		$(PAYLOAD_DIR)/tests/trophy_fix_selftest.c $(PAYLOAD_DIR)/src/trophy_fix.c $(PAYLOAD_DIR)/src/app_dump_sha256.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-trophy-fix-selftest
	@echo "✓ trophy files: only the exact old account id is replaced (both byte orders, hashes written again), links never followed, a dry run changes nothing, a backup is kept first and puts the file back"
	@echo "Running home-screen restore self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-title-restore-selftest \
		$(PAYLOAD_DIR)/tests/title_restore_selftest.c $(PAYLOAD_DIR)/src/title_restore.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-title-restore-selftest
	@echo "✓ restore: only a package no database knows is moved aside (same drive, databases backed up first); a failed install puts it back into a free place (its unfinished copy uninstalled first), a finished one deletes only the copy aside; the internal drive is asked for 1.2x + 1 GiB"
	@echo "Running console clean-up rules self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-cleanup-rules-selftest \
		$(PAYLOAD_DIR)/tests/cleanup_rules_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-cleanup-rules-selftest
	@echo "✓ clean-up removes only its categories' paths: never the package library, saves, installed games or another drive's system folders"
	@echo "Running attached-image mount self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-image-mount-selftest \
		$(PAYLOAD_DIR)/tests/image_mount_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-image-mount-selftest
	@echo "✓ a title's nullfs link to a disk image keeps no drive margin, so edits to the game fit its spare room"
	@echo "Running drive id self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-drive-id-selftest \
		$(PAYLOAD_DIR)/tests/drive_id_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-drive-id-selftest
	@echo "✓ a drive is named by its disk serial, else its file system serial, else the marker file naming writes; never by its mount path, and each failed step says why"
	@echo "Checking per-console isolation..."
	@./scripts/check-per-console-isolation.sh
	@echo "✓ one console's data cannot be shown under another's name"
	@echo "Checking Sony-API lock coverage..."
	@./scripts/check-sony-api-lock.sh $(PAYLOAD_DIR)/src
	@echo "✓ every sceUserService/sceRegMgr caller is serialized"
	@echo "Checking /dev/mp1 stays read-only..."
	@./payload/tools/check-mp1-readonly.sh $(PAYLOAD_DIR)
	@echo "✓ no clock-changing /dev/mp1 request anywhere in the payload"
	@echo "Running GPU/CPU clock (mp1) self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-mp1-clock-selftest \
		$(PAYLOAD_DIR)/tests/mp1_clock_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-mp1-clock-selftest
	@echo "✓ clock reads are bounded, cached for 2 s, stop for good after one refusal (not a busy moment), and never change a clock"
	@echo "Running \"Remove PS5Upload from this PS5\" folder delete self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-helper-uninstall-selftest \
		$(PAYLOAD_DIR)/tests/helper_uninstall_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-helper-uninstall-selftest
	@echo "✓ everything goes but a kept folder; links are removed, never followed; another filesystem is never entered"
	@echo "Running home screen restart self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror \
		-DHOME_RESTART_HOST_TEST -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-home-restart-selftest \
		$(PAYLOAD_DIR)/tests/home_restart_selftest.c $(PAYLOAD_DIR)/src/home_restart.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-home-restart-selftest
	@echo "✓ home screen restart: only the one process with the exact name, never a second signal to a reused pid or an unreadable one, refusals send nothing, 30 s between two"
	@echo "Running registry read self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror \
		-DREG_SCAN_HOST_TEST -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-reg-scan-selftest \
		$(PAYLOAD_DIR)/tests/reg_scan_selftest.c $(PAYLOAD_DIR)/src/reg_scan.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-reg-scan-selftest
	@echo "✓ registry reads: typed, auto and ranged reads, secrets only as a hash, the probe cap, the lock in short chunks, resume after the time budget"
	@echo "Running game frame count (/dev/dce) self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-game-fps-selftest \
		$(PAYLOAD_DIR)/tests/game_fps_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-game-fps-selftest
	@echo "✓ the frame count is read from what the kernel wrote, \"no game\" is an answer, a failure reopens the device, and the reply keys are the engine's"
	@echo "Running measured CPU clock self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-cpu-measure-selftest \
		$(PAYLOAD_DIR)/tests/cpu_measure_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-cpu-measure-selftest
	@echo "✓ each core measured once on a worker thread, best run wins, cached for 2 s, tried again when no CPU takes the pin"
	@echo "Running CPU usage (idle threads) self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-cpu-usage-selftest \
		$(PAYLOAD_DIR)/tests/cpu_usage_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-cpu-usage-selftest
	@echo "✓ CPU usage: idle threads found by name once, busy share per CPU, the getter never told more room than it has, off for the session after a first failure"
	@echo "Running SIGPIPE guard self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-sigpipe-guard-selftest \
		$(PAYLOAD_DIR)/tests/sigpipe_guard_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-sigpipe-guard-selftest
	@echo "✓ with SIGPIPE at its default for one Sony call, a write to a closed peer on any other thread kills nothing"
	@echo "Running basic sensor read self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-hw-temps-flight-selftest \
		$(PAYLOAD_DIR)/tests/hw_temps_flight_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-hw-temps-flight-selftest
	@echo "✓ one sensor read at a time, a stalled getter holds nobody up, a stale answer says so"
	@echo "Running clock read self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-hw-bg-read-selftest \
		$(PAYLOAD_DIR)/tests/hw_bg_read_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-hw-bg-read-selftest
	@echo "✓ a clock read that does not come back costs one thread and holds nobody up"
	@echo "Running hw-guard fault-recovery self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -o $(SELFTEST_DIR)/ps5upload-hw-guard-selftest \
		$(PAYLOAD_DIR)/tests/hw_guard_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-hw-guard-selftest
	@echo "✓ hw-guard recovers Sony-getter faults without dropping the helper"
	@echo "Running wake-watchdog safety self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-wake-watchdog-selftest \
		$(PAYLOAD_DIR)/tests/wake_watchdog_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-wake-watchdog-selftest
	@echo "✓ only a ucred that really changed is written again: a clock jump or a throttled thread never is"
	@echo "Running power-phase self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-power-phase-selftest \
		$(PAYLOAD_DIR)/tests/power_phase_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-power-phase-selftest
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-power-phase-live-selftest \
		-DPOWER_LOG_PATH='"$(SELFTEST_DIR)/ps5upload-power-phase-live.log"' \
		$(PAYLOAD_DIR)/tests/power_phase_live_selftest.c $(PAYLOAD_DIR)/src/power_phase.c \
		$(PAYLOAD_DIR)/src/rest_log.c $(PAYLOAD_DIR)/src/ava1_ends.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-power-phase-live-selftest
	@echo "✓ going to rest and the minute after a wake: no fan or kernel work, tailnet without sockets until the network is back; nothing written to the drive by the helper itself (#1454)"
	@echo "Running rest log self-test (host build, ASan + UBSan, #1454)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/include -o $(SELFTEST_DIR)/ps5upload-rest-log-selftest \
		$(PAYLOAD_DIR)/tests/rest_log_selftest.c $(PAYLOAD_DIR)/src/rest_log.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-rest-log-selftest
	@echo "✓ around a rest the log goes to memory: the file gets nothing, no writer waits, and every line is there afterwards, in order"
	@echo "Running USB Ethernet adapter self-tests (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-usbnet-selftest $(PAYLOAD_DIR)/tests/usbnet_selftest.c $(PAYLOAD_DIR)/src/usbnet_util.c \
		$(PAYLOAD_DIR)/src/webui_http.c $(PAYLOAD_DIR)/usbnet/rtl.c $(PAYLOAD_DIR)/usbnet/ncm.c $(PAYLOAD_DIR)/usbnet/link.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-usbnet-selftest
	@echo "✓ adapter IDs, descriptors, bulk aggregates, large frames, checksum flags, the link debounce and Minion's PROXY line"
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-usbnet-perf-selftest $(PAYLOAD_DIR)/tests/usbnet_perf_selftest.c \
		$(PAYLOAD_DIR)/usbnet/perf.c $(PAYLOAD_DIR)/src/usbnet_util.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-usbnet-perf-selftest
	@echo "✓ where an upload's time goes in the adapter's daemon: shares, the status's figures as the helper passes them on, the log line (#986)"
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -Dioctl=usbn_test_ioctl \
		-Dusleep=usbn_test_usleep -I$(PAYLOAD_DIR)/tests/usbnet_host -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-usbnet-regs-selftest $(PAYLOAD_DIR)/tests/usbnet_regs_selftest.c \
		$(PAYLOAD_DIR)/usbnet/vendor_regs.c $(PAYLOAD_DIR)/usbnet/rtl.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-usbnet-regs-selftest
	@echo "✓ the adapter chip's register requests, byte for byte, and its large packet sizes, against a fake chip"
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror -pthread \
		-Dioctl=usbn_test_ioctl -Dpoll=usbn_test_poll -I$(PAYLOAD_DIR)/tests/usbnet_host -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-usbnet-vendor-selftest $(PAYLOAD_DIR)/tests/usbnet_vendor_selftest.c \
		$(PAYLOAD_DIR)/usbnet/vendor.c $(PAYLOAD_DIR)/usbnet/perf.c $(PAYLOAD_DIR)/usbnet/rtl.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-usbnet-vendor-selftest
	@echo "✓ the adapter's receive depth: eight while serving, and a deeper ring falls back if the console refuses more; the pipelined receive keeps transfers waiting while lwIP works, in order; larger transfers from the same pool, and back to 48 KiB if refused; automatic 128 KiB on the RTL8157/8159; Maximum speed with 32 buffers and 16 waiting, back to the usual ones if refused (#986)"
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -w -pthread -I$(PAYLOAD_DIR)/usbnet \
		-I$(PAYLOAD_DIR)/include -Ithird_party/lwip/src/include -o $(SELFTEST_DIR)/ps5upload-usbnet-dhcp-selftest \
		$(PAYLOAD_DIR)/tests/usbnet_dhcp_selftest.c $(PAYLOAD_DIR)/usbnet/net.c $(PAYLOAD_DIR)/usbnet/sys_arch.c \
		$(wildcard third_party/lwip/src/core/*.c) $(wildcard third_party/lwip/src/core/ipv4/*.c) \
		$(wildcard third_party/lwip/src/api/*.c) third_party/lwip/src/netif/ethernet.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-usbnet-dhcp-selftest
	@echo "✓ the adapter's network layer gets, reads back and releases a DHCP lease, and takes a static address"
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -w -pthread -I$(PAYLOAD_DIR)/usbnet \
		-I$(PAYLOAD_DIR)/include -Ithird_party/lwip/src/include -o $(SELFTEST_DIR)/ps5upload-usbnet-tcp-selftest \
		$(PAYLOAD_DIR)/tests/usbnet_tcp_selftest.c $(PAYLOAD_DIR)/usbnet/net.c $(PAYLOAD_DIR)/usbnet/sys_arch.c \
		$(wildcard third_party/lwip/src/core/*.c) $(wildcard third_party/lwip/src/core/ipv4/*.c) \
		$(wildcard third_party/lwip/src/api/*.c) third_party/lwip/src/netif/ethernet.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-usbnet-tcp-selftest off
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-usbnet-tcp-selftest on
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-usbnet-tcp-selftest pool
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-usbnet-tcp-selftest huge
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-usbnet-tcp-selftest huge16
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-usbnet-tcp-selftest hugedrop
	@echo "✓ the adapter's TCP with large packets off (1500, as before) and on (9000, the chip's checksums, a 1500 computer still served), large frames in one buffer each, and 16K (a 9014 computer still at 8960; 16K frames a switch drops: back to 9000 for the session)"
	@echo "Running save param.sfo self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror \
		-I$(PAYLOAD_DIR)/include -o $(SELFTEST_DIR)/ps5upload-save-sfo-selftest \
		$(PAYLOAD_DIR)/tests/save_sfo_selftest.c $(PAYLOAD_DIR)/src/save_sfo.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-save-sfo-selftest
	@echo "✓ a save's param.sfo: fields read, the owner written in place, damaged files refused"
	@echo "Running save read-only close self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror \
		-I$(PAYLOAD_DIR)/include -o $(SELFTEST_DIR)/ps5upload-save-readonly-selftest \
		$(PAYLOAD_DIR)/tests/save_readonly_selftest.c $(PAYLOAD_DIR)/src/save_readonly.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-save-readonly-selftest
	@echo "✓ a save opened read-only closes with its copy deleted and the save folder untouched (#1186)"
	@echo "Running process-identity self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-proc-identity-selftest \
		$(PAYLOAD_DIR)/tests/proc_identity_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-proc-identity-selftest
	@echo "✓ only our own threads are ever in SIGKILL range"
	@echo "Running start lock + takeover wait self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -DTAKEOVER_FLOCK=test_flock -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-takeover-lock-selftest \
		$(PAYLOAD_DIR)/tests/takeover_lock_selftest.c $(PAYLOAD_DIR)/src/takeover_flag.c $(PAYLOAD_DIR)/src/start_dedupe.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-takeover-lock-selftest
	@echo "✓ two helpers starting together run one after the other, or the second leaves the start to a same-or-newer one that answers; a holder that dies, hangs or has no flock never leaves nobody serving; the busy report and if_idle read right"
	@echo "Running start/stop trace self-test (host build, #903)..."
	@$(SELFTEST_BSD_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror \
		-DSTART_TRACE_MAX=300 -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-start-trace-selftest \
		$(PAYLOAD_DIR)/tests/start_trace_selftest.c $(PAYLOAD_DIR)/src/start_trace.c
	@$(SELFTEST_BSD_RUN) $(SELFTEST_DIR)/ps5upload-start-trace-selftest
	@echo "$(SELFTEST_BSD_OK) every start/stop step is one whole line on the disk before the next step, with its pid; an unmount is bracketed"
	@echo "Running helper folder self-test (host build, ASan + UBSan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror \
		-I$(PAYLOAD_DIR)/include -o $(SELFTEST_DIR)/ps5upload-data-root-selftest \
		$(PAYLOAD_DIR)/tests/data_root_selftest.c $(PAYLOAD_DIR)/src/data_root.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-data-root-selftest
	@echo "✓ the helper's folders are made; a file in their place is moved aside once; a link or a permission failure is left alone; the damage errnos are named right"
	@echo "Running prior-instance verdict self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-instance-verdict-selftest \
		$(PAYLOAD_DIR)/tests/instance_verdict_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-instance-verdict-selftest
	@echo "✓ an externally-killed predecessor is reported, never guessed at"
	@echo "Running ptrace timeout-recovery self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -o $(SELFTEST_DIR)/ps5upload-ptrace-recovery-selftest \
		$(PAYLOAD_DIR)/tests/ptrace_recovery_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-ptrace-recovery-selftest
	@echo "✓ ptrace timeout recovery never resumes injected registers"
	@echo "Running SDK startup code kernel access self-test (host build, pretend kernel)..."
	@$(SELFTEST_CC) -O2 -ffreestanding -fno-builtin -fms-extensions -w -pthread -I$(PAYLOAD_DIR)/third_party/sdk-crt \
		-c -o $(SELFTEST_DIR)/sdk-crt-kernel.o $(PAYLOAD_DIR)/third_party/sdk-crt/kernel.c
	@$(SELFTEST_CC) -O2 -ffreestanding -fno-builtin -fms-extensions -w -pthread -I$(PAYLOAD_DIR)/third_party/sdk-crt \
		-c -o $(SELFTEST_DIR)/sdk-crt-iommu.o $(PAYLOAD_DIR)/third_party/sdk-crt/kernel_iommu.c
	@$(SELFTEST_CC) -O2 -ffreestanding -fno-builtin -fms-extensions -w -pthread -I$(PAYLOAD_DIR)/third_party/sdk-crt \
		-c -o $(SELFTEST_DIR)/sdk-crt-procio.o $(PAYLOAD_DIR)/third_party/sdk-crt/kernel_procio.c
	@$(SELFTEST_CC) -O2 -ffreestanding -fno-builtin -fms-extensions -w -pthread -I$(PAYLOAD_DIR)/third_party/sdk-crt \
		-c -o $(SELFTEST_DIR)/sdk-crt-mdbg.o $(PAYLOAD_DIR)/third_party/sdk-crt/mdbg.c
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -o $(SELFTEST_DIR)/ps5upload-sdk-crt-kernel-selftest \
		$(PAYLOAD_DIR)/tests/sdk_crt_kernel_selftest.c $(SELFTEST_DIR)/sdk-crt-kernel.o $(SELFTEST_DIR)/sdk-crt-iommu.o \
		$(SELFTEST_DIR)/sdk-crt-procio.o $(SELFTEST_DIR)/sdk-crt-mdbg.o
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-sdk-crt-kernel-selftest
	@echo "✓ no kernel scan at the start, threads never aim over each other's kernel copy, the credentials always go back"
	@echo "Running SDK startup code process memory self-test (host build, pretend page tables)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -o $(SELFTEST_DIR)/ps5upload-sdk-crt-procio-selftest \
		$(PAYLOAD_DIR)/tests/sdk_crt_procio_selftest.c $(SELFTEST_DIR)/sdk-crt-procio.o
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-sdk-crt-procio-selftest
	@echo "✓ a copy to or from another process moves exactly the bytes asked for, across pages that lie apart"
	@echo "Running SDK startup code library closing self-test (host build, ASan)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address -ffreestanding -fms-extensions -w -I$(PAYLOAD_DIR)/third_party/sdk-crt \
		-c -o $(SELFTEST_DIR)/sdk-crt-rtld.o $(PAYLOAD_DIR)/third_party/sdk-crt/rtld.c
	@$(SELFTEST_CC) -O1 -g -fsanitize=address -Wall -Wextra -Werror -rdynamic -o $(SELFTEST_DIR)/ps5upload-sdk-crt-rtld-selftest \
		$(PAYLOAD_DIR)/tests/sdk_crt_rtld_selftest.c $(SELFTEST_DIR)/sdk-crt-rtld.o -ldl
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-sdk-crt-rtld-selftest
	@echo "✓ libraries close once each, the last one first, without reading what is already freed"
	@echo "Running ShellUI launch result self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -o $(SELFTEST_DIR)/ps5upload-shellui-launch-selftest \
		$(PAYLOAD_DIR)/tests/shellui_launch_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-shellui-launch-selftest
	@echo "✓ a Sony launch error reaches the caller as an error with its code, not as 'never ran'"
	@echo "Running launch route self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -o $(SELFTEST_DIR)/ps5upload-launch-route-selftest \
		$(PAYLOAD_DIR)/tests/launch_route_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-launch-route-selftest
	@echo "✓ a launch the console refuses for the title itself stops before the ShellUI route"
	@echo "Running app.db raw-scan self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -o $(SELFTEST_DIR)/ps5upload-appdb-scan-selftest \
		$(PAYLOAD_DIR)/tests/appdb_scan_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-appdb-scan-selftest
	@echo "✓ app.db scan recovers titles without sqlite"
	@echo "Running content-database self-test (host build)..."
	@mkdir -p $(SELFTEST_DIR)/ps5upload-cdb
	@$(SELFTEST_CC) -O1 -w -c -o $(SELFTEST_DIR)/ps5upload-cdb/sqlite3.o \
		-DSQLITE_OS_UNIX=1 -DSQLITE_THREADSAFE=1 -DSQLITE_TEMP_STORE=2 \
		-DSQLITE_OMIT_LOAD_EXTENSION=1 -DSQLITE_OMIT_DEPRECATED=1 \
		-DSQLITE_OMIT_JSON=1 -DSQLITE_DEFAULT_MEMSTATUS=0 -DSQLITE_DQS=0 \
		-DSQLITE_UNTESTABLE=1 \
		$(PAYLOAD_DIR)/third_party/sqlite3/sqlite3.c
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-I$(PAYLOAD_DIR)/third_party/sqlite3 \
		-DCONTENT_DB_APP='"$(SELFTEST_DIR)/ps5upload-cdb/app.db"' \
		-DCONTENT_DB_APPINFO='"$(SELFTEST_DIR)/ps5upload-cdb/appinfo.db"' \
		-DCONTENT_DB_APP_BACKUP='"$(SELFTEST_DIR)/ps5upload-cdb/app.db.before-hide"' \
		-o $(SELFTEST_DIR)/ps5upload-content-db-selftest \
		$(PAYLOAD_DIR)/src/content_db.c \
		$(PAYLOAD_DIR)/tests/content_db_selftest.c \
		$(SELFTEST_DIR)/ps5upload-cdb/sqlite3.o
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-content-db-selftest
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -Wall -Wextra -Werror \
		-I$(PAYLOAD_DIR)/include -I$(PAYLOAD_DIR)/third_party/sqlite3 \
		-DCONTENT_DB_APP='"$(SELFTEST_DIR)/ps5upload-cdb/app.db"' \
		-DCONTENT_DB_APPINFO='"$(SELFTEST_DIR)/ps5upload-cdb/appinfo.db"' \
		-DCONTENT_DB_APP_BACKUP='"$(SELFTEST_DIR)/ps5upload-cdb/app.db.before-hide"' \
		-o $(SELFTEST_DIR)/ps5upload-content-db-selftest-asan \
		$(PAYLOAD_DIR)/src/content_db.c \
		$(PAYLOAD_DIR)/tests/content_db_selftest.c \
		$(SELFTEST_DIR)/ps5upload-cdb/sqlite3.o
	@$(SELFTEST_DIR)/ps5upload-content-db-selftest-asan >/dev/null
	@echo "✓ content databases read via SQL, with guarded writes"
	@echo "Running Game Activity JSON self-test (host build)..."
	@mkdir -p $(SELFTEST_DIR)/ps5upload-actjson
	@$(SELFTEST_CC) $(SELFTEST_SYSCTL) -O2 -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/include -I$(PAYLOAD_DIR)/tests/hostshim \
		-I$(PAYLOAD_DIR)/third_party/sqlite3 \
		-DKERN_PROC_PROC=8 \
		-DCONTENT_DB_APP='"$(SELFTEST_DIR)/ps5upload-actjson/app.db"' \
		-DCONTENT_DB_APPINFO='"$(SELFTEST_DIR)/ps5upload-actjson/appinfo.db"' \
		-DACTIVITY_FILE='"$(SELFTEST_DIR)/ps5upload-actjson/activity.json"' \
		-DACTIVITY_DIR='"$(SELFTEST_DIR)/ps5upload-actjson"' \
		-DACTIVITY_SL2_DB='"$(SELFTEST_DIR)/ps5upload-actjson/sl2_log.db"' \
		-o $(SELFTEST_DIR)/ps5upload-actjson/selftest \
		$(PAYLOAD_DIR)/src/content_db.c \
		$(PAYLOAD_DIR)/tests/activity_json_selftest.c \
		$(SELFTEST_DIR)/ps5upload-cdb/sqlite3.o
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-actjson/selftest
	@echo "✓ every Game Activity tab names its titles, in the keys the engine reads"
	@echo "Running timed initializer serialization self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-timed-init-selftest \
		$(PAYLOAD_DIR)/tests/timed_init_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-timed-init-selftest
	@echo "✓ timed-out Sony initialization cannot overlap a retry"
	@echo "Running installer daemon logic self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/installer \
		-o $(SELFTEST_DIR)/ps5upload-installer-selftest \
		$(PAYLOAD_DIR)/tests/installer_selftest.c \
		$(PAYLOAD_DIR)/installer/protocol.c \
		$(PAYLOAD_DIR)/installer/pathsafe.c \
		$(PAYLOAD_DIR)/installer/jobs.c \
		$(PAYLOAD_DIR)/installer/log_rotate.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-installer-selftest
	@echo "✓ installer request parse, replies, path safety and admission are sound"
	@echo "Running installer HTTP/coverage self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/installer \
		-o $(SELFTEST_DIR)/ps5upload-installer-http-selftest \
		$(PAYLOAD_DIR)/tests/installer_http_selftest.c \
		$(PAYLOAD_DIR)/installer/http_range.c \
		$(PAYLOAD_DIR)/installer/jobs.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-installer-http-selftest
	@echo "✓ installer range parse, headers, coverage and job ring are sound"
	@echo "Running installer loopback server self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/installer \
		-o $(SELFTEST_DIR)/ps5upload-installer-loopback-selftest \
		$(PAYLOAD_DIR)/tests/installer_loopback_selftest.c \
		$(PAYLOAD_DIR)/installer/loopback.c \
		$(PAYLOAD_DIR)/installer/listen_guard.c \
		$(PAYLOAD_DIR)/installer/http_range.c \
		$(PAYLOAD_DIR)/installer/pathsafe.c \
		$(PAYLOAD_DIR)/installer/jobs.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-installer-loopback-selftest
	@echo "✓ loopback server ranges, 404s foreign paths and .crc, serves a real sidecar, holds no package open between requests (#979)"
	@echo "Running installer hint-table self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/installer \
		-o $(SELFTEST_DIR)/ps5upload-installer-hints-selftest \
		$(PAYLOAD_DIR)/tests/installer_hints_selftest.c \
		$(PAYLOAD_DIR)/installer/hints.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-installer-hints-selftest
	@echo "✓ installer hint table maps known Sony codes without third-party names"
	@echo "Running installer listener/stop/init-bound self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/installer \
		-o $(SELFTEST_DIR)/ps5upload-installer-guard-selftest \
		$(PAYLOAD_DIR)/tests/installer_guard_selftest.c \
		$(PAYLOAD_DIR)/installer/listen_guard.c \
		$(PAYLOAD_DIR)/installer/jobs.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-installer-guard-selftest
	@echo "✓ installer accept loops back off, stop waits for installs, init bound is monotonic"
	@echo "Running installer peer gate self-test (host build)..."
	@$(SELFTEST_CC) -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=all -Wall -Wextra -Werror -pthread \
		-I$(PAYLOAD_DIR)/installer -I$(PAYLOAD_DIR)/include -I$(AVA1_C) -I$(AVA1_C)/gen -I$(PAYLOAD_DIR)/gen \
		-o $(SELFTEST_DIR)/ps5upload-installer-peer-selftest \
		$(PAYLOAD_DIR)/tests/installer_peer_selftest.c \
		$(PAYLOAD_DIR)/installer/peer_gate.c \
		$(PAYLOAD_DIR)/src/mesh.c \
		$(PAYLOAD_DIR)/src/webui_codec.c \
		$(AVA1_C)/gen/ava1_gen.c $(PAYLOAD_DIR)/gen/ava1_app_gen.c $(AVA1_C)/ava1_wire.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-installer-peer-selftest
	@echo "✓ the installer's port follows the owner's block and ask-first choices (#1440)"
	@echo "Running param.json SDK-rewrite self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -o $(SELFTEST_DIR)/ps5upload-sdk-param-selftest \
		$(PAYLOAD_DIR)/tests/sdk_param_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-sdk-param-selftest
	@echo "✓ SDK version rewrite reports what it actually changed"
	@echo "Running ELF param-segment self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -o $(SELFTEST_DIR)/ps5upload-elf-param-selftest \
		$(PAYLOAD_DIR)/tests/elf_param_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-elf-param-selftest
	@echo "✓ SDK patcher targets param segments, not stray magic bytes"
	@echo "Running sandbox library-overlay unmount self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -o $(SELFTEST_DIR)/ps5upload-sandbox-unmount-selftest \
		$(PAYLOAD_DIR)/tests/sandbox_unmount_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-sandbox-unmount-selftest
	@echo "✓ only a game sandbox's unionfs lib overlay may be force-unmounted"
	@echo "Running SDK version-pair self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -o $(SELFTEST_DIR)/ps5upload-sdk-pairs-selftest \
		$(PAYLOAD_DIR)/tests/sdk_pairs_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-sdk-pairs-selftest
	@echo "✓ an SDK downgrade writes both halves of the version pair"
	@echo "Running libc.prx backport-patch self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -o $(SELFTEST_DIR)/ps5upload-libc-backport-selftest \
		$(PAYLOAD_DIR)/tests/libc_backport_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-libc-backport-selftest
	@echo "✓ the libc.prx symbol swap is same-length and idempotent"
	@echo "Running fakelib overlay path/refusal self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -o $(SELFTEST_DIR)/ps5upload-fakelib-overlay-selftest \
		$(PAYLOAD_DIR)/tests/fakelib_overlay_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-fakelib-overlay-selftest
	@echo "✓ fakelib overlay accepts only game sandbox library targets"
	@echo "Running sys_time settimeofday-fallback self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -pthread -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-sys-time-fallback-selftest \
		$(PAYLOAD_DIR)/src/sys_time.c \
		$(PAYLOAD_DIR)/tests/sys_time_fallback_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-sys-time-fallback-selftest
	@echo "✓ clock set falls back to settimeofday only when the SCE path did not take"
	@echo "Running cross-device rename-guard self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -o $(SELFTEST_DIR)/ps5upload-cross-device-selftest \
		$(PAYLOAD_DIR)/tests/cross_device_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-cross-device-selftest
	@echo "✓ cross-mount renames are refused before they can panic the kernel"
	@echo "Running game temp folder path self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -o $(SELFTEST_DIR)/ps5upload-app-temp-path-selftest \
		$(PAYLOAD_DIR)/tests/app_temp_path_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-app-temp-path-selftest
	@echo "✓ a running game's temp folder (/app_temp<N>) is a place files may go"
	@echo "Running Remote Play registry-key self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -o $(SELFTEST_DIR)/ps5upload-rp-keys-selftest \
		$(PAYLOAD_DIR)/tests/rp_keys_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-rp-keys-selftest
	@echo "✓ Remote Play keys match Sony's entry-number formula"
	@echo "Running SDK Changer filesystem-safety self-test (host build)..."
	@$(SELFTEST_CC) -O2 -Wall -Wextra -Werror -I$(PAYLOAD_DIR)/include \
		-o $(SELFTEST_DIR)/ps5upload-sdk-changer-file-selftest \
		$(PAYLOAD_DIR)/tests/sdk_changer_file_selftest.c
	@$(RUN_LIMITED) $(SELFTEST_DIR)/ps5upload-sdk-changer-file-selftest
	@echo "✓ SDK Changer patches only tracked sources and restores durable backups"

test-client: setup-client
	@echo "Testing client build..."
	@cd $(CLIENT_DIR) && npm run typecheck
	@cd $(CLIENT_DIR) && npm run lint
	@cd $(CLIENT_DIR) && npm test
	@cd $(CLIENT_DIR) && npm run build:vite
	@if [ ! -d "$(CLIENT_DIR)/dist" ]; then \
		echo "ERROR: client build failed - dist directory not found."; \
		exit 1; \
	fi
	@echo "✓ Client checks passed"

test-client-coverage:
	@$(MAKE) coverage-client

verify: test
	@echo "Running client packaging validation (Tauri)..."
	@cd $(CLIENT_DIR) && npm run build
	@echo "✓ Client packaging validation passed"

#──────────────────────────────────────────────────────────────────────────────
# Auto-launch (engine starts on OS login)
#──────────────────────────────────────────────────────────────────────────────

install-engine: setup-engine
	@echo "Installing engine auto-launch for this platform..."
	@case "$$(uname -s)" in \
		Linux)  bash scripts/autolaunch/install-linux.sh ;; \
		Darwin) bash scripts/autolaunch/install-macos.sh ;; \
		*)      echo "Use scripts/autolaunch/install-windows.ps1 on Windows" ;; \
	esac

uninstall-engine:
	@case "$$(uname -s)" in \
		Linux)  bash scripts/autolaunch/uninstall-linux.sh ;; \
		Darwin) bash scripts/autolaunch/uninstall-macos.sh ;; \
		*)      echo "Use scripts/autolaunch/uninstall-windows.ps1 on Windows" ;; \
	esac

#──────────────────────────────────────────────────────────────────────────────
# Run
#──────────────────────────────────────────────────────────────────────────────

run-engine: setup-engine
	@echo "Starting ps5upload-engine (standalone; kept for diagnostics —"
	@echo "in normal use the Tauri client spawns the engine automatically)..."
	@# The RAR helper is found next to the engine binary.
	@cd $(ENGINE_DIR) && $(CARGO) build --release -p ps5upload-unrar && $(CARGO) run --release -p ps5upload-engine

# `run-client` is the one-command dev flow. `npm run dev` in client/ is wired
# to `tauri dev`, which starts Vite + the Rust main process. The Rust setup
# hook in client/src-tauri/src/engine.rs spawns ps5upload-engine as a child
# of the window process; killing the window tears the engine down cleanly.
run-client: setup-client _payload-if-ready _check-tauri-system-deps _engine-release _kill-stale-client
	@echo "Starting PS5 Upload client (Tauri + Rust + Vite)..."
	@if [ -z "$$DISPLAY" ] && [ -z "$$WAYLAND_DISPLAY" ] && [ "$$(uname -s)" = "Linux" ]; then \
		if command -v xvfb-run >/dev/null 2>&1; then \
			echo "No display detected, using xvfb-run..."; \
			cd $(CLIENT_DIR) && xvfb-run --auto-servernum npm run dev; \
		else \
			echo "ERROR: No display server found ($$DISPLAY / $$WAYLAND_DISPLAY not set)."; \
			echo "  Install xvfb to run headless: sudo apt-get install -y xvfb"; \
			exit 1; \
		fi; \
	else \
		cd $(CLIENT_DIR) && npm run dev; \
	fi

# Pre-flight system-library check for `tauri dev`. Tauri's Rust crates
# (gdk-sys, gio-sys, javascriptcore-rs-sys, soup3-sys, ...) link against
# native GTK/WebKit on Linux, system WebKit on macOS, and MSVC + WebView2
# on Windows. Without them, cargo gets ~30s into compilation before
# emitting a wall of pkg-config errors. This target fails fast with a
# copy-pasteable install command for the host OS.
_check-tauri-system-deps:
	@os="$$(uname -s)"; \
	case "$$os" in \
	  Linux) \
	    missing=""; \
	    command -v pkg-config >/dev/null 2>&1 || missing="$$missing pkg-config"; \
	    if command -v pkg-config >/dev/null 2>&1; then \
	      pkg-config --exists webkit2gtk-4.1 2>/dev/null || missing="$$missing libwebkit2gtk-4.1-dev"; \
	      pkg-config --exists gtk+-3.0    2>/dev/null || missing="$$missing libgtk-3-dev"; \
	      pkg-config --exists librsvg-2.0 2>/dev/null || missing="$$missing librsvg2-dev"; \
	      pkg-config --exists ayatana-appindicator3-0.1 2>/dev/null || missing="$$missing libayatana-appindicator3-dev"; \
	      pkg-config --exists alsa 2>/dev/null || missing="$$missing libasound2-dev"; \
	    fi; \
	    if [ -n "$$missing" ]; then \
	      echo "ERROR: Tauri requires Linux system libraries that are not installed."; \
	      echo "  Missing:$$missing"; \
	      echo ""; \
	      if command -v apt-get >/dev/null 2>&1; then \
	        echo "  Install (Debian / Ubuntu / WSL Ubuntu):"; \
	        echo "    sudo apt update && sudo apt install -y \\"; \
	        echo "      libwebkit2gtk-4.1-dev build-essential curl wget file \\"; \
	        echo "      libxdo-dev libssl-dev libayatana-appindicator3-dev \\"; \
	        echo "      librsvg2-dev libasound2-dev pkg-config"; \
	      elif command -v dnf >/dev/null 2>&1; then \
	        echo "  Install (Fedora / RHEL):"; \
	        echo "    sudo dnf install -y webkit2gtk4.1-devel openssl-devel \\"; \
	        echo "      curl wget file libappindicator-gtk3-devel librsvg2-devel alsa-lib-devel \\"; \
	        echo "      pkgconf-pkg-config @development-tools"; \
	      elif command -v pacman >/dev/null 2>&1; then \
	        echo "  Install (Arch / Manjaro):"; \
	        echo "    sudo pacman -S --needed webkit2gtk-4.1 base-devel curl wget \\"; \
	        echo "      file openssl libappindicator-gtk3 librsvg alsa-lib pkgconf"; \
	      else \
	        echo "  See https://tauri.app/start/prerequisites/ for your distro."; \
	      fi; \
	      exit 1; \
	    fi; \
	    ;; \
	  Darwin) \
	    if ! xcode-select -p >/dev/null 2>&1; then \
	      echo "ERROR: Xcode Command Line Tools are not installed (Tauri needs the system WebKit framework)."; \
	      echo "  Install with: xcode-select --install"; \
	      exit 1; \
	    fi; \
	    ;; \
	  MINGW*|MSYS*|CYGWIN*) \
	    if ! command -v cl >/dev/null 2>&1 && ! command -v link >/dev/null 2>&1; then \
	      echo "ERROR: MSVC build tools (cl.exe / link.exe) not on PATH."; \
	      echo "  Install 'Visual Studio Build Tools 2022' with the C++ workload:"; \
	      echo "    https://visualstudio.microsoft.com/visual-cpp-build-tools/"; \
	      echo "  Then run this from a 'Developer Command Prompt' or 'x64 Native Tools' shell."; \
	      echo "  WebView2 is pre-installed on Windows 11; on Windows 10 install via:"; \
	      echo "    https://developer.microsoft.com/microsoft-edge/webview2/"; \
	      exit 1; \
	    fi; \
	    ;; \
	esac

# Kill any stale ps5upload processes + Vite on :1420 that belongs to us.
# Narrow enough not to touch unrelated node servers. Invoked as a dep of
# run-client so repeated launches after a mis-terminated session don't
# fail with "Port 1420 already in use".
#
# Implementation lives in scripts/kill-stale-client.mjs because the native
# tooling differs across the three supported host OSes (pkill/lsof/ps on
# Linux+macOS vs. taskkill/netstat/PowerShell on Windows), and a pure-shell
# recipe doing both branches becomes unreadable. Node is already a hard
# dependency for run-client (via setup-client), so this adds no new tools.
.PHONY: _kill-stale-client
_kill-stale-client:
	@node scripts/kill-stale-client.mjs

#──────────────────────────────────────────────────────────────────────────────
# Clean
#──────────────────────────────────────────────────────────────────────────────

clean: clean-payload clean-engine clean-client
	@echo "✓ All clean"

clean-payload:
	@echo "Cleaning payload artifacts..."
	@if [ -d "$(PAYLOAD_DIR)" ]; then $(MAKE) -C $(PAYLOAD_DIR) clean; fi
	@echo "✓ Payload cleaned"

clean-engine:
	@echo "Cleaning Rust engine artifacts..."
	@if [ -d "$(ENGINE_DIR)" ]; then cd $(ENGINE_DIR) && $(CARGO) clean; fi
	@echo "✓ Engine cleaned"

clean-client:
	@echo "Cleaning client artifacts..."
	@rm -rf $(CLIENT_DIR)/dist
	@rm -rf $(CLIENT_DIR)/release
	@rm -rf $(CLIENT_DIR)/node_modules/.vite
	@rm -rf $(CLIENT_DIR)/src-tauri/target
	@echo "✓ Client cleaned"

#──────────────────────────────────────────────────────────────────────────────
# Development / Utility
#──────────────────────────────────────────────────────────────────────────────

info:
	@echo "PS5 Upload - Build Information"
	@echo ""
	@echo "Environment:"
	@echo "  Pinned PS5 SDK: $(PS5_SDK_TAG)"
	@echo "  PS5_PAYLOAD_SDK: $(PS5_PAYLOAD_SDK)"
ifeq ($(shell uname -s),Darwin)
	@echo "  LLVM_CONFIG: $(LLVM_CONFIG)"
endif
	@echo "  Rust: $$(rustc --version 2>/dev/null || echo 'Not found')"
	@echo "  Cargo: $$($(CARGO) --version 2>/dev/null || echo 'Not found')"
	@echo "  Node: $$(node --version 2>/dev/null || echo 'Not found')"
	@echo "  npm: $$(npm --version 2>/dev/null || echo 'Not found')"
	@echo "  Make: $$(make --version | head -1)"
	@echo ""
	@echo "Artifacts:"
	@echo "  Payload:"
	@[ -f "$(PAYLOAD_ELF)" ] && echo "    ✓ $(PAYLOAD_ELF)" || echo "    ✗ missing (run: make payload)"
	@echo "  Engine target dir:"
	@[ -d "$(ENGINE_DIR)/target" ] && echo "    ✓ $(ENGINE_DIR)/target" || echo "    ✗ missing (run: make engine)"
	@echo "  Client build:"
	@[ -d "$(CLIENT_DIR)/dist" ] && echo "    ✓ $(CLIENT_DIR)/dist" || echo "    ✗ missing (run: make client)"
	@echo "  Tauri bundles:"
	@[ -d "$(CLIENT_DIR)/src-tauri/target/release/bundle" ] && echo "    ✓ $(CLIENT_DIR)/src-tauri/target/release/bundle" || echo "    ✗ missing (run: make dist)"
	@echo ""

install-hooks:
	@echo "Installing git hooks..."
	@mkdir -p .git/hooks
	@echo '#!/bin/bash' > .git/hooks/pre-commit
	@echo 'echo "Checking documentation..."' >> .git/hooks/pre-commit
	@echo 'git diff --cached --name-only | grep -E "\.(c|rs|py|h|md)$$" > /dev/null' >> .git/hooks/pre-commit
	@echo 'if [ $$? -eq 0 ]; then' >> .git/hooks/pre-commit
	@echo '  echo "Code or docs changed. Update README.md / FAQ.md / CHANGELOG.md if user-visible."' >> .git/hooks/pre-commit
	@echo 'fi' >> .git/hooks/pre-commit
	@chmod +x .git/hooks/pre-commit
	@echo "✓ Git hooks installed"

# Convenience aliases
dev: run-client
start: run-client

release-post:
	@node scripts/release-posts.js $(ARGS)

promo-post:
	@node scripts/promo-posts.js $(ARGS)

# Fuzz targets for the engine's file readers (engine/fuzz, its own workspace; see its README):
# builds every target and runs each for FUZZ_SECONDS (20). Skips with a message when cargo-fuzz
# or a nightly toolchain is missing. `make fuzz-smoke FUZZ_TARGETS="exfat ufs2"` runs only those.
FUZZ_SECONDS ?= 20
fuzz-smoke:
	@FUZZ_SECONDS=$(FUZZ_SECONDS) bash scripts/fuzz-smoke.sh $(FUZZ_TARGETS)

# The AVA1 protocol library (github.com/phantomptr/ava1) is the third_party/ava1 submodule; its own
# tests, fuzzers and sanitizer runs live there (`make -C third_party/ava1 test`). Here: ps5upload's
# side of it (the helper's management methods over AVA1, the glue) against the library's C.
AVA1_C := third_party/ava1/c

test-ava1:
	# The C server and the data layer are process-wide singletons
	# (one CServer at a time, one ava1_data_start): serial, not two shells.
	cd engine && cargo test -p ps5upload-ctest -- --test-threads=1

# ps5upload-ctest with ASan + UBSan on every C unit, LSan included on Linux (see the library's
# `make sanitize` for why macOS is not used). lsan.supp lists the intentional leaks.
CLANG ?= clang
test-ava1-sanitize:
	cd engine && CC=$(CLANG) AVA1_CTEST_SANITIZE=1 RUSTFLAGS="-Clinker=$(CLANG) $$RUSTFLAGS" \
		ASAN_OPTIONS=$${ASAN_OPTIONS:-detect_leaks=$$([ "$$(uname)" = Linux ] && echo 1 || echo 0)} \
		LSAN_OPTIONS=suppressions=$(CURDIR)/engine/crates/ps5upload-ctest/lsan.supp \
		cargo test -p ps5upload-ctest -- --test-threads=1

# The Rust side takes the `ava1` crate from crates.io, the payload builds the C side from the
# submodule: both must be the same release. Fails when engine/Cargo.toml or
# client/src-tauri/Cargo.toml pins another version than the submodule's, or when the submodule is
# not exactly at that release's tag (scripts/check-ava1-version.sh).
ava1-version-check:
	@sh scripts/check-ava1-version.sh

# rust-toolchain.toml pins Rust; CI's toolchain steps and the Docker images must agree with it.
rust-toolchain-check:
	@node scripts/check-rust-toolchain.mjs

# Regenerates client/src/api/generated/ from the engine's typed API bodies (api_types.rs).
# `make api-types ARGS=--check` only checks (the engine's tests check it too, in CI).
.PHONY: api-types
api-types:
	@if [ "$(ARGS)" = "--check" ]; then \
		cd engine && cargo test -q -p ps5upload-engine --lib api_types::ts_tests; \
	else \
		cd engine && PS5UPLOAD_WRITE_API_TYPES=1 cargo test -q -p ps5upload-engine --lib api_types::ts_tests \
			&& echo "wrote client/src/api/generated/engine.ts"; \
	fi

# Regenerates ps5upload's AVA1 application codecs from protocol/ps5upload-ava1/app.toml.
ava1-app-gen:
	cargo run -q --manifest-path third_party/ava1/Cargo.toml -p ava1-gen -- --ext app \
		--schema protocol/ps5upload-ava1/app.toml --rust engine/crates/ps5upload-ava1/src/app_gen.rs \
		--c-dir payload/gen --source protocol/ps5upload-ava1/app.toml --regenerate 'run `make ava1-app-gen`' $(ARGS)
