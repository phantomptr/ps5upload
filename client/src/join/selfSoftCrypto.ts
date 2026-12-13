// The self-play code's crypto without WebCrypto: the app's web UI opened over plain http on the
// home network (no `crypto.subtle` there). Audited pure JavaScript (@noble), loaded only then
// (selfCode.ts `setSoftCrypto`); the website's pages are https and never carry it.

import { gcm } from "@noble/ciphers/aes.js";
import { hmac } from "@noble/hashes/hmac.js";
import { pbkdf2Async } from "@noble/hashes/pbkdf2.js";
import { sha256 } from "@noble/hashes/sha2.js";

import type { SelfCrypto } from "./selfCode";

const own = (b: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(b);

export const softCrypto: SelfCrypto = {
  sha256: async (b) => own(sha256(b)),
  hmac: async (key, msg) => own(hmac(sha256, key, msg)),
  // In slices, so the page keeps drawing while it works (a second or so).
  pbkdf2: async (pw, salt, rounds) => own(await pbkdf2Async(sha256, pw, salt, { c: rounds, dkLen: 32, asyncTick: 16 })),
  open: async (key, nonce, aad, sealed) => own(gcm(key, nonce, aad).decrypt(sealed)),
};
