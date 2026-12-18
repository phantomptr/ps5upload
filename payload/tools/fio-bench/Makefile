ifdef PS5_PAYLOAD_SDK
    include $(PS5_PAYLOAD_SDK)/toolchain/prospero.mk
else
    $(error PS5_PAYLOAD_SDK is undefined)
endif

# Our own build of the SDK's startup code; see ../../sdk-crt.mk for why.
include ../../sdk-crt.mk

# ps5u-fiobench: a standalone drive read/write benchmark (README.md). Never embedded in or linked
# into the helper; sent on its own to the console's loader.
ELF := ps5u-fiobench.elf

# make EXTRA=-DFIO_FULL builds the long list.
EXTRA ?=
CFLAGS := -Wall -Wextra -Werror -g -O2 $(EXTRA)
LIBS := -lpthread

all: $(ELF)

# The Makefile is a prerequisite: LIBS/CFLAGS live here.
$(ELF): main.c $(SDK_CRT1) Makefile
	$(CC) $(CFLAGS) -nostartfiles -o $@ main.c $(SDK_CRT1) $(LIBS)

clean:
	rm -f $(ELF)

.PHONY: all clean
