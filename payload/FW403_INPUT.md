# Play Room input on firmware 4.03

Play Rooms use the engine's Play Together controller path. On firmware 4.03,
secondary controllers could be created but their input-state INSERT requests
were refused. The inspected native libScePad uses ioctl `0x8010482c`, whose
encoded request size is 16 bytes; the helper uses `0x8018482c`, with a 24-byte
request. Both layouts place the handle at offset 0 and the state pointer at 8.

The helper chooses a zero-initialized 16-byte request at once only when its
existing kernel-version parser reports exactly `4.03`. On other 4.xx and 5.xx
firmware it sends the 24-byte request first, and the 16-byte one only when that
is refused (5.10 refuses it with EIO, #1177); the first one the console takes is
kept. This is not tested on those versions yet. Newer or unknown versions retain
the existing 24-byte request. Selection happens once during virtual-pad binder
initialization, before controller creation. Changing it while any controller
is open returns `-EBUSY`.

The fake-HID self-test covers firmware normalization, 4.03 neutral and button
states, refusal of an ABI change with a live controller, deletion, and the
modern/unknown fallback. Static assertions check sizes and pointer offsets.

## Hardware validation

A complete rebuilt helper reporting version 13.1.23 was tested on one 4.03
console with Castle Crashers Remastered (PS4). Game launch, independent P1/P2
controls, neutral input after disconnection, and guest reconnection passed.
Three-player gameplay was also confirmed. Running code and the selected
16-byte ioctl were independently verified.

P4, other firmware/devices, and extended stability remain untested. Firmware
selection uses the existing `kern.version` parser; spoofed firmware reports
and detection failures have not been tested on hardware.

## Separate profile-selection issue

Saved non-host profiles can receive false host-profile warnings, and selecting
the same profile after reconnect is unreliable. Guest play works. An engine
correction should preserve host protection and use reliable information about
selectable profiles. This change affects INSERT ABI selection only and does
not resolve profile selection or establish reliable user retention.
