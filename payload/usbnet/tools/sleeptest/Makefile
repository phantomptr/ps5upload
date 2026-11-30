# Diagnostic payload for #986: the real duration of short sleeps on the console (sleeptest.c).
# Not part of the helper. Build by hand and send it to the console's :9021 loader; it writes
# /data/usbnet-sleep-test.txt and exits.
ifdef PS5_PAYLOAD_SDK
    include $(PS5_PAYLOAD_SDK)/toolchain/prospero.mk
else
    $(error PS5_PAYLOAD_SDK is undefined)
endif
include ../../../sdk-crt.mk

ELF := ps5u-sleeptest.elf
CFLAGS := -Wall -Wextra -Werror -O2

all: $(ELF)

$(ELF): sleeptest.c $(SDK_CRT1) Makefile
	$(CC) $(CFLAGS) -nostartfiles -o $@ sleeptest.c $(SDK_CRT1) -lpthread

clean:
	rm -f $(ELF)

.PHONY: all clean
