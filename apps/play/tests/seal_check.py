#!/usr/bin/env python3
# PS5Upload Play - opens the app's sealed knock (src/net/seal.hpp) with standard libraries, the way
# the host engine does (ECDH P-256, HKDF-SHA256, AES-128-GCM): the vector test_rooms writes.
# Usage: seal_check.py VECTOR_FILE [HANDOFF_VECTOR_FILE]  (lines: room private key, challenge, blob;
# base64url), and the sealed hand-off's (handoff())
# SPDX-License-Identifier: GPL-3.0-or-later
import base64
import json
import os
import sys


def b64(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def main():
    try:
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import ec
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        from cryptography.hazmat.primitives.kdf.hkdf import HKDF
    except ImportError:
        # CI sets PLAY_SEAL_REQUIRED: there a skip would be a check that passes without running.
        if os.environ.get("PLAY_SEAL_REQUIRED"):
            print("seal: python cryptography is missing and PLAY_SEAL_REQUIRED is set", file=sys.stderr)
            return 1
        print("seal: skipped (no python cryptography here)")
        return 0
    sk_b, challenge, blob = open(sys.argv[1]).read().split()
    box = b64(blob)
    assert box[0] == 1, "version byte"
    epk, nonce, ct = box[1:66], box[66:78], box[78:]
    sk = ec.derive_private_key(int.from_bytes(b64(sk_b), "big"), ec.SECP256R1())
    shared = sk.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), epk))
    key = HKDF(algorithm=hashes.SHA256(), length=16, salt=b64(challenge), info=b"ps5upload room knock v1").derive(shared)
    plain = json.loads(AESGCM(key).decrypt(nonce, ct, None))
    assert plain == {"secret": "pw", "gid": "g7", "challenge": challenge}, plain
    print("seal: the sealed knock opens with standard libraries")
    if len(sys.argv) > 2:
        handoff(sys.argv[2], ec, hashes, AESGCM, HKDF)
    return 0


def handoff(path, ec, hashes, AESGCM, HKDF):
    """The sealed hand-off (seal.hpp, 13.1.13) test_rooms wrote: console private key, room id, blob,
    console public key. Opened as Play does, and sealed again here the way the phone page does
    (the same ephemeral key and nonce give the same blob)."""
    from cryptography.hazmat.primitives import serialization
    sk_b, room, blob, pk = open(path).read().split()
    sk = ec.derive_private_key(int.from_bytes(b64(sk_b), "big"), ec.SECP256R1())
    point = sk.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    assert base64.urlsafe_b64encode(point).decode().rstrip("=") == pk, "the console key"
    box = b64(blob)
    assert box[0] == 1, "version byte"
    epk, nonce, ct = box[1:66], box[66:78], box[78:]
    info = b"ps5upload play handoff v1"
    shared = sk.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), epk))
    key = HKDF(algorithm=hashes.SHA256(), length=16, salt=room.encode("ascii"), info=info).derive(shared)
    raw = AESGCM(key).decrypt(nonce, ct, None)
    assert json.loads(raw) == {"code": {"code": "K7M2QX", "password": "sesame"}, "cc": "7KM29P"}, raw
    # the phone's side: ephemeral key 01..20, the same nonce
    eph = ec.derive_private_key(int.from_bytes(bytes(range(1, 33)), "big"), ec.SECP256R1())
    epub = eph.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    assert epub == epk, "the ephemeral key"
    key2 = HKDF(algorithm=hashes.SHA256(), length=16, salt=room.encode("ascii"), info=info).derive(
        eph.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), b64(pk))))
    again = b"\x01" + epub + nonce + AESGCM(key2).encrypt(nonce, raw, None)
    assert base64.urlsafe_b64encode(again).decode().rstrip("=") == blob, "sealed the same way"
    print("seal: the sealed hand-off opens and seals the same with standard libraries")


if __name__ == "__main__":
    sys.exit(main())
