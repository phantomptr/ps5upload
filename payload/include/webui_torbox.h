#ifndef PS5UPLOAD_WEBUI_TORBOX_H
#define PS5UPLOAD_WEBUI_TORBOX_H

#include <stddef.h>
#include <stdint.h>

/* The console web UI's TorBox routes (webui_torbox.c). They are API routes: the token gate in
 * webui_auth.c covers them like every other /api/ route. */
void webui_torbox_status(const char *b, size_t n, uint8_t *out, int fd);
void webui_torbox_signin_start(const char *b, size_t n, uint8_t *out, int fd);
void webui_torbox_signin_poll(const char *b, size_t n, uint8_t *out, int fd);
void webui_torbox_signout(const char *b, size_t n, uint8_t *out, int fd);
void webui_torbox_library(const char *b, size_t n, uint8_t *out, int fd);
void webui_torbox_download(const char *b, size_t n, uint8_t *out, int fd);

#endif
