// PS5Upload Play - a knock's secret (a room's password or a friend pass) sealed to the room's
// key, so only the host engine can read it (the Play Rooms design's 9.3, item 6): ECDH P-256 with
// a fresh key, HKDF-SHA256, AES-128-GCM over {"secret", "gid", "challenge"}; the engine's fresh
// challenge per knock makes a sealed blob useless to replay. BearSSL.
//
// blob = base64url(0x01 || ephemeral public key (65 bytes, uncompressed) || nonce (12) ||
//                  ciphertext || tag (16))
// key  = HKDF-SHA256(ikm = the ECDH x coordinate (32), salt = the challenge's bytes,
//                    info = "ps5upload room knock v1", 16 bytes)
// The plaintext is the JSON {"secret":"…","gid":"…","challenge":"<the challenge as sent>"}; no
// associated data. docs/ROOMS.md has the same. A knock on a room found by its code adds the code:
// {"secret":"<password or \"\">","code":"<CODE>","gid":…,"challenge":…} (docs/ROOM_CODES.md).
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <cstddef>
#include <cstdint>

namespace play::seal
{
// room_pk: the room key as the ad / the challenge gives it (base64url, 65-byte uncompressed P-256
// point); challenge: base64url (the bytes are the HKDF salt). Returns the blob's length (0 on a
// bad key, no randomness, or too small an `out`).
// `code`: a room code to seal with the secret (null or "": none).
std::size_t seal(const char *room_pk, const char *challenge, const char *gid, const char *secret, char *out,
                 std::size_t cap, const char *code = nullptr) noexcept;
// For tests: the same with a given ephemeral private key (32 bytes) and nonce (12 bytes).
std::size_t seal_with(const char *room_pk, const char *challenge, const char *gid, const char *secret,
                      const std::uint8_t eph_sk[32], const std::uint8_t nonce[12], char *out, std::size_t cap,
                      const char *code = nullptr) noexcept;
// For tests (and the stand-in's checks): opens a blob with the room's private key; plain gets the
// JSON. False when it doesn't open.
bool open(const char *blob, const char *challenge, const std::uint8_t room_sk[32], char *plain,
          std::size_t cap) noexcept;
// base64url (no padding) decoding; returns the length or -1.
long b64url_decode(const char *in, std::uint8_t *out, std::size_t cap) noexcept;

// ---- the console key and the sealed hand-off (docs/EASY_JOIN.md, 13.1.13) ----------------------
// PS5Upload Play's console key: a P-256 key pair made at each launch (the private key only in
// memory). The phone that found this console by its console code (or scanned the QR's `k`) seals
// the hand-off to it, so the hub that carries it cannot read the invite or a room's password.
//
// blob = base64url(0x01 || ephemeral public key (65, uncompressed) || nonce (12) || ciphertext ||
//                  tag (16))   (the knock's layout)
// key  = HKDF-SHA256(ikm = the ECDH x coordinate (32), salt = the room id's 22 characters as ASCII
//                    (not decoded), info = "ps5upload play handoff v1", 16 bytes); AES-128-GCM, no
//                    associated data. The plaintext is the hand-off JSON (invite::parse_handoff).
constexpr std::size_t kHandoffMax = 2048; // the longest plaintext (parse_handoff's own limit)
// A new key pair: sk (32 bytes) and pk, base64url of the 65-byte point (87 characters; cap >= 88).
bool keygen(std::uint8_t sk[32], char *pk, std::size_t cap) noexcept;
bool public_key(const std::uint8_t sk[32], char *pk, std::size_t cap) noexcept;
// The phone's side (tests, and the reference for the web page): seals `plain` to console_pk for
// the room room_id. eph_sk (32) / nonce (12): null for fresh random ones. Returns the blob's length
// (0 on a bad key, too long a plaintext, no randomness or too small an `out`).
std::size_t seal_handoff(const char *console_pk, const char *room_id, const char *plain, char *out, std::size_t cap,
                         const std::uint8_t *eph_sk = nullptr, const std::uint8_t *nonce = nullptr) noexcept;
// The console's side: false when it doesn't open (another key, another room, a changed byte).
bool open_handoff(const char *blob, const char *room_id, const std::uint8_t console_sk[32], char *plain,
                  std::size_t cap) noexcept;
} // namespace play::seal
