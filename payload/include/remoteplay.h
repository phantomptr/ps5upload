#ifndef PS5UPLOAD_REMOTEPLAY_H
#define PS5UPLOAD_REMOTEPLAY_H

#include <stdint.h>
#include <stddef.h>

void remoteplay_init(void);

/* A new pairing PIN. 0 = made; -2 = refused because Remote Play is off on the
 * console (it is never switched on here: see remoteplay_enable); -1 = any
 * other failure (remoteplay_last_error_json says why). */
int remoteplay_request(const char *manual_account_id);

int remoteplay_get_status(char *buf, size_t cap);

/* The current PIN and account id, with NO pairing-completion probing.
 *
 * remoteplay_get_status() drives sceRemoteplayConfirmDeviceRegist as a
 * side effect, which finalises a pending registration on the console. A
 * client that is about to perform the registration itself must therefore
 * never poll status to learn the PIN — it would consume the very pairing
 * it is trying to complete. This is that read, and nothing else. */
int remoteplay_pin_snapshot(char *out, size_t out_size);

/* Why the last request failed (e.g. "sceRemoteplayGeneratePinCode failed:
 * 0x80XXXXXX"), JSON-escaped into out; "" when it did not. No Sony call and
 * no Sony lock, so it is safe right after a failed remoteplay_request. */
int remoteplay_last_error_json(char *out, size_t out_size);

int remoteplay_cancel(void);

/* Read-only readiness snapshot as JSON. Returns the snprintf length, or
 * negative on error. Performs no writes. */
int remoteplay_readiness_json(char *out, size_t out_size);

/* Paired devices from the 32-slot registration table, as JSON. Pairing
 * secrets are never included. Returns the length written. */
int remoteplay_devices_json(char *out, size_t out_size);

/* Enable Remote Play. user_scope=0 is the system service toggle,
 * user_scope=1 is per-user permission (FW 10.00+). Writes the re-read
 * readiness snapshot to `out`. Returns >=0 on success, -1 write failed,
 * -2 no per-user setting on this firmware, -3 no foreground user. */
int remoteplay_enable(int user_scope, char *out, size_t out_size);

#endif
