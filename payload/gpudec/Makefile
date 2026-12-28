PS5_HOST ?= 192.168.137.2
PS5_PORT ?= 9021

ifdef PS5_PAYLOAD_SDK
    include $(PS5_PAYLOAD_SDK)/toolchain/prospero.mk
else
    $(error PS5_PAYLOAD_SDK is undefined)
endif

include ../sdk-crt.mk

ELF := ps5upload-gpudec.elf
CFLAGS := -O2 -Wall -Werror -Wno-unused-function -DDEC_QUIET -Iinclude -I../include -I../third_party/sdk-crt
SOURCES := tools/selfprobe/gpuall.c
HEADERS := include/selfpager.h include/utils.h include/sha256.h include/webhb.h ../include/gpudec.h \
           tools/selfprobe/gpufile.c tools/selfprobe/gpuself.c tools/selfprobe/probe.c \
           tools/selfprobe/gpucopy.c tools/selfprobe/gpucopy.h tools/selfprobe/gpucopy_layout.h \
           tools/selfprobe/gpuwalk.h tools/selfprobe/sha256.h

all: $(ELF)

$(ELF): $(SOURCES) $(HEADERS) $(SDK_CRT1) Makefile
	$(CC) $(CFLAGS) -nostartfiles -o $@ $(SOURCES) $(SDK_CRT1) -lkernel_sys
	$(STRIP) $@

send: $(ELF)
	nc -w 1 $(PS5_HOST) $(PS5_PORT) < $(ELF)

clean:
	rm -f $(ELF)

.PHONY: all send clean
