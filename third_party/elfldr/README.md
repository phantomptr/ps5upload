# elfldr — vendored, with one fix

Upstream: <https://github.com/ps5-payload-dev/elfldr> (GPLv3+, John Törnblom),
at commit `02cfe91` ("uri_get_filename: sanity check uri"). The sources here
are upstream's plus `ps5upload.patch`; `elfldr-ps5.elf` is built from them.

ps5upload sends `elfldr-ps5.elf` to a console's loader port (:9021) to replace
the standard `elfldr.elf` running there, once per elfldr instance, so the
console keeps a loader that cannot get stuck (see below).

## The change

elfldr serves one connection at a time, and its reads had no deadline. A
client that connected and then went silent without closing — a dropped
Wi-Fi link, a computer that went to sleep mid-send, a console entering rest
mode while a payload was being sent — blocked every later connection for
good: `elfldr.elf` stayed in the process list but never answered on :9021
again, and users had to load elfldr again before ps5upload.

`ps5upload.patch` gives each accepted connection a 15-second receive deadline
(`SO_RCVTIMEO`) and clears it before a payload inherits the connection as its
stdio. Measured on a PS5 (FW 5.10): with a silent connection held open, the
original answered nothing until it closed; the patched build dropped it after
15.0 s and answered the next request at once. A payload sent in three parts
with 10-second pauses still loads.

## Rebuilding

With the ps5-payload-sdk installed (and `xxd` on the path):

```console
make elfldr        # from the repo root
```

A rebuild is not byte for byte the checked-in ELF, which is from October 2026
(PS5 Payload SDK v0.43). Two things differ:

- the build's date and time, in elfldr's startup log (`__DATE__`/`__TIME__`);
- the machine code: it follows the compiler, the SDK and our build of the SDK's
  startup code (`payload/third_party/sdk-crt`), which have all moved on since.

`make check-elfldr` (part of `make test-payload`, and of CI) builds the sources in a
temporary folder and fails unless the result has the same programs inside, strings,
libraries, symbols and entry points as the checked-in ELF. It does not see a changed
number in the sources. After changing them: `make elfldr`, try the new ELF on a PS5,
then commit both.
