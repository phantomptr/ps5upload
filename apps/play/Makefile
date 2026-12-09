# PS5Upload Play - native PS5 app.
#   make -C apps/play           build dist/FAKE99261/ (Docker on macOS/Linux)
#   make -C apps/play release   also dist/PS5Upload-Play-FAKE99261-<version>.zip
#   make -C apps/play pkg       dist/PS5Upload-Play-PS5-FAKE99261-<version>.pkg from dist/FAKE99261/ (after a
#                               build): a PS5 package for consoles that install fake packages; needs cargo
#   make -C apps/play test      host unit tests + the app's network code against a stand-in
#                               engine (host compiler, cargo and python3, no Docker)
#   make -C apps/play shots     every screen as a picture in build/host-tests/shots (after a build)
#   make -C apps/play e2e-engine  the app's network code against the REAL engine (Play Rooms:
#                               knocks, chat, voice, many controllers, the companion); needs cargo
#   make -C apps/play ps4-spike OO_PS4_TOOLCHAIN=/path/PS4Toolchain [PS4_OUT=build/ps4]
#                               the PS4 feasibility spike (docs/PS4_SPIKE.md): an ELF and an fPKG
#   make -C apps/play ps4-pkg OO_PS4_TOOLCHAIN=... [PS4_OUT=...]
#                               only the PS4 package from an already compiled play.elf (no Docker)
# SPDX-License-Identifier: GPL-3.0-or-later

HOST_CXX ?= clang++
HOST_CC ?= clang
PYTHON ?= python3
HOST_FLAGS ?= -std=c++20 -O1 -g -Wall -Wextra -Werror
SAN ?= -fsanitize=address,undefined
T := build/host-tests

CORE := src/core/json.cpp src/core/ws.cpp src/core/proto.cpp src/core/jitter.cpp src/core/settings.cpp \
        src/core/invite.cpp src/core/friends.cpp src/core/hdr.cpp \
        src/core/rooms.cpp src/core/chat.cpp src/core/voice.cpp src/core/textkb.cpp src/core/resume.cpp \
        src/core/files.cpp src/core/padmap.cpp src/core/hubs.cpp
NET := src/net/net.cpp src/net/hub.cpp src/net/tls.cpp src/net/seal.cpp src/net/route.cpp src/net/route_probe.cpp \
       src/net/rtc.cpp src/app/guest.cpp src/app/guest_route.cpp src/app/guest_rtc.cpp src/app/route_pick.cpp src/app/companion.cpp src/app/helper.cpp \
       src/app/log.cpp src/app/waiting_room.cpp src/app/rooms_net.cpp
UI := src/app/app.cpp src/app/easy.cpp src/app/route_ui.cpp src/app/rooms_ui.cpp src/app/room_host.cpp \
      src/app/room_overlay.cpp src/app/chat_panel.cpp src/app/seats_app.cpp src/ui/canvas.cpp src/ui/strings.cpp src/ui/i18n.cpp
# TLS for the hub (docs/EASY_JOIN.md): BearSSL and the ISRG roots the helper's tailnet uses.
BEARSSL := ../../third_party/bearssl
TLS_INC := -I$(BEARSSL)/inc -I../../tailnet/src
BR_SRCS := $(sort $(wildcard $(BEARSSL)/src/*/*.c))
BR_LIB := $(T)/libbearssl.a
# The app's WebRTC library (rtc/, Rust; docs/ROUTES.md), built for this computer with the stable
# toolchain (the console's build is build-in-container.sh's). Its C header beside the TLS one.
RTC_SRCS := $(wildcard rtc/src/*.rs) rtc/Cargo.toml rtc/Cargo.lock
RTC_LIB := $(T)/rtc-target/host/libps5rtc.a
TLS_INC += -Irtc/include
ifeq ($(shell uname -s),Darwin)
RTC_SYS :=
else
RTC_SYS := -ldl -lm
endif
HOST_LIBS := $(BR_LIB) $(RTC_LIB) $(RTC_SYS)
# test_ps4 once more for the PS4's CPU (-march=btver2: the SSE4.1 picture rows); on an Apple
# Silicon Mac as x86_64 under Rosetta. Hosts that can run neither skip it.
HOST_M := $(shell uname -m)
ifeq ($(HOST_M),x86_64)
PS4_CPU := -march=btver2
else ifeq ($(shell uname -s)-$(HOST_M),Darwin-arm64)
PS4_CPU := -arch x86_64 -march=btver2
endif
PS4_CPU_TEST := $(if $(PS4_CPU),$(T)/test_ps4_btver2)

.PHONY: all app release pkg test unit e2e e2e-engine shots ps4-spike ps4-pkg clean

all: app

app:
	./build.sh

release:
	./build.sh release

# The app folder as a PS5 package, built by the engine's package builder (engine/crates/ps5upload-fpkg,
# bin app-pkg): blocks stored, not compressed, the folder's own content id and title id, and its
# param.json must say VERSION. The builder reads the package back and checks it before it is kept.
PLAY_VERSION = $(shell tr -d '[:space:]' < ../../VERSION)
PLAY_PKG = dist/PS5Upload-Play-PS5-FAKE99261-$(PLAY_VERSION).pkg
pkg:
	@test -f dist/FAKE99261/eboot.bin || { echo "pkg: no dist/FAKE99261/eboot.bin; build the app first (make -C apps/play)" >&2; exit 1; }
	rm -f $(PLAY_PKG) $(PLAY_PKG).partial
	cd ../../engine && cargo run -q --locked -p ps5upload-fpkg --bin app-pkg -- \
	    build --in $(abspath dist/FAKE99261) --out $(abspath $(PLAY_PKG)) --version $(PLAY_VERSION)

test: unit e2e

unit: $(T)/test_core $(T)/test_route $(T)/test_rooms $(T)/rtc-loop $(T)/test_rtc $(T)/test_ps4 $(PS4_CPU_TEST)
	$(T)/test_core
	$(T)/test_ps4
	$(if $(PS4_CPU_TEST),$(PS4_CPU_TEST),@echo "test_ps4_btver2: skipped on this host")
	$(T)/test_route
	$(T)/test_rooms
	$(T)/rtc-loop && $(T)/rtc-loop 2
	$(T)/test_rtc
	$(PYTHON) -I tests/seal_check.py build/host-tests/seal-vector.txt build/host-tests/handoff-vector.txt
	$(PYTHON) -I tools/i18n.py check

e2e: $(T)/play-cli
	$(PYTHON) -I tests/e2e_host.py $(T)/play-cli $(T)/e2e

# The engine's join.rs `play_cli` test: the real engine's routes in-process, this play-cli as the
# PS5 (engine/crates/ps5upload-engine/src/play_cli_e2e_tests.rs).
e2e-engine: $(T)/play-cli
	cd ../../engine && cargo build -q -p ps5upload-unrar && \
	    PS5UPLOAD_PLAY_CLI=$(abspath $(T)/play-cli) cargo test -q -p ps5upload-engine --lib join::tests::play_cli:: -- --ignored --nocapture --test-threads 1

$(T)/test_core: tests/test_core.cpp $(CORE) src/ui/i18n.cpp src/ui/strings.cpp $(wildcard src/core/*.hpp src/ui/*.hpp)
	@mkdir -p $(T)
	$(HOST_CXX) $(HOST_FLAGS) $(SAN) -o $@ tests/test_core.cpp $(CORE) src/ui/i18n.cpp src/ui/strings.cpp

$(BR_LIB): $(BR_SRCS) src/net/tls_roots.c
	@mkdir -p $(T)/bearssl
	@for s in $(BR_SRCS); do o=$(T)/bearssl/$$(echo $${s#$(BEARSSL)/src/} | tr / _).o; \
	    [ $$o -nt $$s ] || $(HOST_CC) -O2 -w -I$(BEARSSL)/inc -I$(BEARSSL)/src -c $$s -o $$o || exit 1; done
	$(HOST_CC) -O2 -w $(TLS_INC) -c src/net/tls_roots.c -o $(T)/bearssl/tls_roots.o
	rm -f $@ && ar rcs $@ $(T)/bearssl/*.o

$(RTC_LIB): $(RTC_SRCS)
	@mkdir -p $(T)
	cargo build -q --locked --profile host --lib --manifest-path rtc/Cargo.toml --target-dir $(T)/rtc-target

# The WebRTC library's C interface end to end: two peers on an in-memory network (2 % loss too).
$(T)/rtc-loop: rtc/tests/loop.c rtc/include/ps5rtc.h $(RTC_LIB)
	$(HOST_CC) -O2 -Irtc/include -o $@ rtc/tests/loop.c $(RTC_LIB) $(RTC_SYS) -lpthread

# The app's own data channel (src/net/rtc.cpp): STUN, the SDP checks, the framing, and the channel
# against a host peer over loopback UDP, clean and with loss and delay.
$(T)/test_rtc: tests/test_rtc.cpp src/net/rtc.cpp src/net/rtc.hpp src/net/net.cpp src/net/hub.cpp src/net/tls.cpp \
               $(CORE) $(BR_LIB) $(RTC_LIB)
	$(HOST_CXX) $(HOST_FLAGS) $(SAN) $(TLS_INC) -DPLAY_TEST_LOOPBACK -pthread -o $@ tests/test_rtc.cpp src/net/rtc.cpp \
	    src/net/net.cpp src/net/hub.cpp src/net/tls.cpp $(CORE) $(HOST_LIBS)

# Play Rooms (docs/ROOMS.md): lists, chat, voice, seats, the sealed knock (BearSSL).
$(T)/test_rooms: tests/test_rooms.cpp $(CORE) $(NET) src/ui/strings.cpp src/ui/i18n.cpp $(BR_LIB) $(RTC_LIB) $(wildcard src/*/*.hpp)
	@mkdir -p $(T)
	$(HOST_CXX) $(HOST_FLAGS) $(SAN) $(TLS_INC) -DPLAY_TEST_LOOPBACK -pthread -o $@ tests/test_rooms.cpp $(CORE) $(NET) \
	    src/ui/strings.cpp src/ui/i18n.cpp $(HOST_LIBS)

# The PS4 port (docs/PS4_SPIKE.md): the picture conversion, and the controller's mapping (shared
# with the PS5) from a DualShock 4 sample to the engine's pad frame. Plain C++, tested here.
$(T)/test_ps4: tests/test_ps4.cpp src/ps4/nv12.cpp src/ps4/nv12.hpp $(CORE) $(wildcard src/core/*.hpp)
	@mkdir -p $(T)
	$(HOST_CXX) $(HOST_FLAGS) $(SAN) -o $@ tests/test_ps4.cpp src/ps4/nv12.cpp $(CORE)

$(T)/test_ps4_btver2: tests/test_ps4.cpp src/ps4/nv12.cpp src/ps4/nv12.hpp $(CORE) $(wildcard src/core/*.hpp)
	@mkdir -p $(T)
	$(HOST_CXX) $(HOST_FLAGS) $(SAN) $(PS4_CPU) -o $@ tests/test_ps4.cpp src/ps4/nv12.cpp $(CORE)

# The way to the engine (src/net/route.cpp): tiers, meters, switch rules, the backups' budget.
$(T)/test_route: tests/test_route.cpp src/net/route.cpp src/net/route.hpp
	@mkdir -p $(T)
	$(HOST_CXX) $(HOST_FLAGS) $(SAN) -o $@ tests/test_route.cpp src/net/route.cpp

$(T)/play-cli: tests/play_cli.cpp $(CORE) $(NET) $(BR_LIB) $(RTC_LIB) $(wildcard src/*/*.hpp)
	@mkdir -p $(T)
	$(HOST_CXX) $(HOST_FLAGS) $(TLS_INC) -DPLAY_TEST_LOOPBACK -pthread -o $@ tests/play_cli.cpp $(CORE) $(NET) $(HOST_LIBS)

$(T)/qrcodegen.o: third_party/qrcodegen/qrcodegen.c
	@mkdir -p $(T)
	$(HOST_CC) -O2 -c -o $@ $<

$(T)/ui-shot: tests/ui_shot.cpp $(CORE) $(NET) $(UI) $(T)/qrcodegen.o $(BR_LIB) $(RTC_LIB) $(wildcard src/*/*.hpp)
	$(HOST_CXX) $(HOST_FLAGS) $(TLS_INC) -pthread -o $@ tests/ui_shot.cpp $(CORE) $(NET) $(UI) $(T)/qrcodegen.o $(HOST_LIBS)

# LANG_CODE=ja make shots: the screens in that language
shots: $(T)/ui-shot
	@mkdir -p $(T)/shots
	$(T)/ui-shot build/assets $(T)/shots $(LANG_CODE)

# PS4 spike (docs/PS4_SPIKE.md): compile and link in the play build image (clang-18/lld-18), then
# ps4-pkg on the host: the toolchain's create-fself for eboot.bin, our param.sfo and our PS4 package
# writer (engine/crates/ps5upload-fpkg, bin ps4-app-pkg), read back before it is kept. No container
# for the package. Never launch this package on a PS5 (docs/PS4_SPIKE.md: FW 13.60 powers off).
PS4_OUT ?= build/ps4
PS4_MOUNTS = -v "$(abspath ../..):/repo:ro" -v "$(abspath $(OO_PS4_TOOLCHAIN)):/oo:ro" -v "$(abspath $(PS4_OUT)):/out"
ps4-spike:
	@test -n "$(OO_PS4_TOOLCHAIN)" || { echo "set OO_PS4_TOOLCHAIN to the unpacked OpenOrbis release"; exit 2; }
	@mkdir -p $(PS4_OUT)
	docker image inspect ps5upload-play-build:3 >/dev/null 2>&1 || docker build -t ps5upload-play-build:3 docker
	docker run --rm -u "$$(id -u):$$(id -g)" -e HOME=/tmp -e OO_PS4_TOOLCHAIN=/oo -e PS4_OUT=/out $(PS4_MOUNTS) \
	    -w /repo/apps/play ps5upload-play-build:3 bash tools/ps4-spike.sh compile
	$(MAKE) ps4-pkg

ps4-pkg:
	@test -n "$(OO_PS4_TOOLCHAIN)" || { echo "set OO_PS4_TOOLCHAIN to the unpacked OpenOrbis release"; exit 2; }
	OO_PS4_TOOLCHAIN="$(abspath $(OO_PS4_TOOLCHAIN))" PS4_OUT="$(abspath $(PS4_OUT))" bash tools/ps4-spike.sh pkg

clean:
	rm -rf build dist
