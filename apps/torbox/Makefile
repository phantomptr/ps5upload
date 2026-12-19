# PS5Upload TorBox - the console app's protocol core (in progress).
#   make -C apps/torbox test   host tests for the TorBox protocol core (host compiler, no SDK)
# The JSON reader is apps/play's (src/core/json.cpp), built from its folder.
# SPDX-License-Identifier: GPL-3.0-or-later

HOST_CXX ?= $(if $(shell command -v clang++),clang++,g++)
HOST_FLAGS ?= -std=c++20 -O1 -g -Wall -Wextra -Werror
SAN ?= -fsanitize=address,undefined
T := build/host-tests
PLAY := ../play/src

CORE := src/core/torbox.cpp $(PLAY)/core/json.cpp

test: $(T)/test_torbox
	$(T)/test_torbox

$(T)/test_torbox: tests/test_torbox.cpp $(CORE) src/core/torbox.hpp
	@mkdir -p $(T)
	$(HOST_CXX) $(HOST_FLAGS) $(SAN) -I$(PLAY) -o $@ tests/test_torbox.cpp $(CORE)

clean:
	rm -rf $(T)

.PHONY: test clean
