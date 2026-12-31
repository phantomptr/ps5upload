#ifndef PS5UPLOAD_INSTALLER_PEER_GATE_H
#define PS5UPLOAD_INSTALLER_PEER_GATE_H

#include <stdint.h>

/* Where the helper keeps its device list and settings (payload/src/mesh.c, MESH_DIR "/v1"). */
#define INST_PEER_DIR "/data/ps5upload/mesh/v1"

/* Whether a connection from `ip` (network byte order) may use this daemon, by the owner's choices
 * for the helper (#1440): this port has no handshake of its own, so a device the owner blocked, or
 * has not allowed yet, could otherwise still install through it.
 *
 *   - this console itself (127.0.0.0/8): always;
 *   - "Ask before a new device can connect" on: only the address of a listed device that is not
 *     blocked;
 *   - off (the default): everyone, but not an address known only from blocked devices.
 *
 * Read afresh on every connection, so a change counts at once. A list that was never written means
 * the defaults; settings that exist and cannot be read count as asking. An address is no proof of
 * identity: this keeps the port to the owner's choices, it does not replace AVA1's keys. */
int inst_peer_allowed(const char *dir, uint32_t ip);

#endif /* PS5UPLOAD_INSTALLER_PEER_GATE_H */
