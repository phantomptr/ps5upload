PS5_HOST ?= 192.168.137.2
PS5_PORT ?= 9021

ifdef PS5_PAYLOAD_SDK
    include $(PS5_PAYLOAD_SDK)/toolchain/prospero.mk
else
    $(error PS5_PAYLOAD_SDK is undefined)
endif

# Our own build of the SDK's startup code; see ../sdk-crt.mk for why.
include ../sdk-crt.mk

# The PS5Upload SMB daemon: network shares for the console's Files page. The helper embeds this
# ELF and launches it through the console's :9021 loader on demand (include/smbd_proto.h); it is
# never sent on its own. Listens on 127.0.0.1:9183 only.
ELF := ps5upload-smb.elf

# libsmb2 (LGPL-2.1-or-later; ../third_party/libsmb2/README.md), compiled as its own objects:
# third-party code is not held to our -Werror policy. -Os and section GC keep the ELF small (the
# library's server half is never referenced and is dropped at link time).
SMB2_DIR := ../third_party/libsmb2
SMB2_SRCS := $(wildcard $(SMB2_DIR)/lib/*.c)
SMB2_OBJS := $(patsubst $(SMB2_DIR)/lib/%.c,build/libsmb2/%.o,$(SMB2_SRCS))
SMB2_CFLAGS := -Os -g0 -ffunction-sections -fdata-sections -DHAVE_CONFIG_H \
               -I$(SMB2_DIR) -I$(SMB2_DIR)/include -I$(SMB2_DIR)/include/smb2

# BearSSL (MIT; ../../third_party/bearssl): TLS 1.2 for FTPS and WebDAV over https (nio.c). Its own
# objects, like libsmb2's; section GC keeps only what the client side uses. The PS5 has no
# /dev/urandom for it: nio.c injects arc4random entropy into every engine.
BR_DIR := ../../third_party/bearssl
BR_SRCS := $(sort $(wildcard $(BR_DIR)/src/*/*.c))
BR_OBJS := $(patsubst $(BR_DIR)/src/%.c,build/bearssl/%.o,$(BR_SRCS))
BR_CFLAGS := -Os -g0 -w -ffunction-sections -fdata-sections -DBR_USE_URANDOM=0 -DBR_USE_GETENTROPY=0 \
             -I$(BR_DIR)/inc -I$(BR_DIR)/src
# yxml (MIT; ../third_party/yxml): the WebDAV PROPFIND parser underneath dav_xml.c.
YXML_DIR := ../third_party/yxml
YXML_OBJ := build/yxml.o

CFLAGS := -Wall -Wextra -Werror -g -Os -ffunction-sections -fdata-sections \
          -I. -I../include -I$(SMB2_DIR)/include -I$(BR_DIR)/inc -I$(YXML_DIR)
LDFLAGS := -Wl,--gc-sections
LIBS := -lpthread

# The network sources: rfs.c picks the backend (SMB, FTP/FTPS, WebDAV) for a connection.
NET_SRCS := rfs.c nio.c ftp_parse.c ftpfs.c davfs.c dav_xml.c http_auth.c ../src/http1.c
SRCS := smbd_main.c smbd_jobs.c smbd_copy.c smbd_path.c smbd_json.c smbd_smbfs.c smbd_localfs.c smbd_library.c smbd_image.c \
        ../src/pkg_info.c $(NET_SRCS)
HEADERS := smbd_copy.h smbd_fs.h smbd_jobs.h smbd_json.h smbd_library.h smbd_image.h smbd_log.h smbd_path.h \
           rfs.h nio.h ftp_parse.h ftpfs.h davfs.h dav_xml.h http_auth.h ../include/http1.h \
           ../include/smbd_proto.h ../include/config.h ../include/pkg_info.h

all: $(ELF)

build/libsmb2/%.o: $(SMB2_DIR)/lib/%.c $(SMB2_DIR)/config.h Makefile
	@mkdir -p $(dir $@)
	$(CC) $(SMB2_CFLAGS) -c -o $@ $<

build/bearssl/%.o: $(BR_DIR)/src/%.c Makefile
	@mkdir -p $(dir $@)
	@$(CC) $(BR_CFLAGS) -c -o $@ $<

$(YXML_OBJ): $(YXML_DIR)/yxml.c $(YXML_DIR)/yxml.h Makefile
	@mkdir -p $(dir $@)
	$(CC) -Os -g0 -w -ffunction-sections -fdata-sections -I$(YXML_DIR) -c -o $@ $<

# The Makefile is a prerequisite: LIBS/CFLAGS live here.
$(ELF): $(SRCS) $(HEADERS) $(SMB2_OBJS) $(BR_OBJS) $(YXML_OBJ) $(SDK_CRT1) Makefile
	$(CC) $(CFLAGS) $(LDFLAGS) -nostartfiles -o $@ $(SRCS) $(SMB2_OBJS) $(BR_OBJS) $(YXML_OBJ) $(SDK_CRT1) $(LIBS)

clean:
	rm -f $(ELF)
	rm -rf build

.PHONY: all clean
