# ps5u-usbnet: USB Ethernet adapters on the PS5 (experimental)

The PS5's own port is gigabit (about 110–120 MB/s). A USB 2.5G/5G/10G adapter can be faster, but
the console's kernel has no driver for one: the adapter only works if a program drives it from user
space and brings its own TCP/IP stack. This daemon does that for PS5Upload, so AVA1 transfers (and
Minion, when its LAN access is on) also answer on the adapter's own address. The console's network
is never touched: everything keeps working on it, whether the adapter works or not.

Credits: the driver is adapted from tom-ps5-usbnet (GPL-3.0-or-later); see [NOTICE.md](NOTICE.md).
Each adapted file says which file it came from.

## What the reference proves on hardware

Read from its source, README, commits and issues (v0.1.0 to 0.3.7, Nov 2026), not run here:

| Fact | Evidence |
|---|---|
| A payload can drive a USB NIC from user space on a PS5: `/dev/ugenB.A` nodes, the FreeBSD `USB_GET_DEVICE_DESC` / `USB_SET_CONFIG` / `USB_DO_REQUEST` / `USB_FS_*` ioctls, no kernel driver, no kernel write | its `adapter.c`, `vendor.c`; tested on a PS5 Slim CFI-2200, FW 12.40 |
| Chips: RTL8159 `0bda:815a` (10G), RTL8156B/BG `0bda:8156` (2.5G), RTL8157 `0bda:8157` (5G); the chip is told apart by PLA_TCR0's version (8156B 0x7400/0x7410/0x7420, 8157 0x1030, 8159 0x2020). The first RTL8156 (0x7020/0x7030) and OEM-ID adapters are not driven | `rtl.c` `rtl_identify_target`; issue 1 (an 8156B `REV_3104` was not found by 0.1.0, fixed in 0.2.0) |
| Bring-up is Linux `r8152`'s `r8156_init` / `rtl8156_up` / `rtl8156_enable` minus the PHY firmware, flash, power-saving and wake-on-LAN writes: the adapter's own flash brings the PHY up | `vendor_regs.c` tables |
| Every run on a console went through the ECM configuration's data interface once before the vendor configuration (not proven needed, never run without) | `adapter_pass_through_ecm` comment |
| Throughput: ~3.2 Gbit/s TCP up, ~3.0 down on the RTL8159 at 10G; 370–440 MB/s to an M.2 drive; 2.5G RTL8156B ~141 MB/s; 5G RTL8157 ~124 MB/s to extended storage. User-space USB (one bulk OUT in flight, 8 bulk IN pending) is the limit, not the link | README "实测速度"; `run_network` comment: two OUT transfers in flight were slower *and were in use when an early build powered the console off* |
| lwIP with a 2 MiB window, window scaling, SACK, 4096 pool buffers, 50 ms TCP timer | `lwipopts.h` |
| Link watch: PLA_PHYSTATUS once a second; a failed read counts as "no link" only after 3 in a row; a dropped link moves the page to the console's network after 3 s; it comes back as soon as link + address return | `main.c` `watch_link`, `watch_page` (0.3.2) |
| A bulk OUT that fails is retried with the endpoint reset; 8 failures in a row over 5 s = adapter lost | 0.3.1, from an RTL8157 log with `bulk OUT status: 18` |
| Rest mode: the monotonic clock stops; the reference reopens its own kernel listener after a clock jump. With the adapter, it did not survive (the run ends and asks for a replug) | `run_native`, README |
| After its exit, the README says to unplug and replug the adapter before the next run. Why is not written down | README "使用" step 5 |
| Known problems: "adapter lost" mid-transfer on an RTL8157 (issue 7, 0.3.2: some 100 GB copies fine, others failing after 1–30 GB); console power-offs during development, cause not found; "don't unplug while running"; no static address yet (issue 6: a switch with no DHCP server) | issues 6, 7; README "风险提醒" |
| Only TCP; the console's own services see every client as 127.0.0.1 | `forward.c` |

## How PS5Upload uses it

```
 PC ──LAN──▶ USB adapter ──USB bulk──▶ ps5u-usbnet (lwIP, its own address)
                                            │ joins each TCP connection to
                                            ▼
                                  127.0.0.1:9120 AVA1 / :9180 Minion / :9186 relay  (the helper)
```

- **A separate process**, like the SMB daemon and the keyboard & mouse companion: a USB driver and a
  TCP/IP stack never run inside the helper, so a fault ends this daemon, not the helper. It also
  keeps this lwIP (sockets, Ethernet, DHCP) apart from the tailnet core's (NO_SYS, no Ethernet).
- **The helper finds the adapter** (`src/usbnet.c`): every 5 s it lists `/dev/ugen*` and reads the
  device descriptor of a node it has not seen (a read-only ioctl). While a supported adapter is
  there, the setting is on and the console is not going to rest or settling after a wake, it
  launches this ELF through the console's loader (:9021) and polls it over 127.0.0.1:9185 (a
  key-checked JSON line, `include/usbnet_proto.h`).
- **The daemon** (`main.c`) follows the reference's `run()`: identify the chip, find the vendor
  configuration, read the MAC from the ECM string descriptor, the ECM pass-through, bring-up,
  USB transfers, lwIP, link wait, filter, DHCP. Then it serves only PS5Upload's ports (`fwd.c`):
  AVA1 9120 always, Stream & Install's relay lane 9186 always (the helper listens only while a relay
  runs: `src/stream_relay.c`), Minion 9180 only while Minion's LAN access is on, with a PROXY line so Minion
  sees the real client (and never takes it for the console's own browser).
- **Address**: DHCP, link-local (169.254.x.y) when no server answers, or a static one set in the
  app (Settings › This PS5) for a switch with no DHCP server.
- **Fallback is the engine's**: the console's address always works. The engine prefers the adapter's
  address only while a quick TCP probe from that computer reaches it, and goes back to the console's
  address silently when it does not (cable out, no address, rest). The daemon reports "ready" ->
  "no_link" only after 3 s, so a blinking cable does not bounce transfers between the two.
- **Rest mode**: the earliest signs the helper has (power_phase.h: our standby request, the network
  probe failing with errno 163, a clock jump) stop the daemon cleanly (MAC stopped, transfers closed,
  configuration put back); it is started again only once the console is awake and settled. The
  daemon also stops by itself on errno 163 from a loopback socket or a clock jump. Open sockets in a
  frozen process crashed consoles in rest before (tailnet), so nothing is left running into rest.
- **Helper exit**: the daemon is asked to quit and waited for; one that outlives its helper quits by
  itself after 120 s without a word.
- **Time boxes**: every USB step has its own timeout (configuration change 5 s, link 15 s, polls of
  50 × 2 ms); a daemon silent 45 s after its launch is killed by pid and not started again until the
  adapter is plugged in again or the feature is turned off and on. Three exits in a row: the same.
- **Status**: chip, revision, USB ID, link rate, address and how it was got, frames, bytes, USB
  error counts by kind, link changes, forwarded connections and bytes; its log is
  `/data/ps5upload/usbnet/usbnet.log` (never a MAC address). The helper shows it through the
  `usbnet` method (Settings › This PS5) and Minion's Settings.

## Large packets (experimental, off unless the user turns it on)

A tester with an RTL8159 and an RTL8157 on a PS5 Pro measured a steady 220 MB/s, far under the link
(#986). The likely cost is work per packet: at an MTU of 1500 that is about 150,000 frames a second
through one lwIP thread, each with a software checksum. "Large packets" (Settings › This PS5, and
Minion's Settings) is one switch for two things, and **with it off nothing differs from before**:

- **An MTU of 9000** (`LARGE_MTU`, `frame.h`). The chip gets the five values Linux's r8152 derives
  from the MTU (`rtl8156_change_mtu`, `r8156_fc_parameter`, `r8153_set_rx_early_size`): the receive
  size (PLA_RMS 9022), the two pause thresholds, the transmit FIFO's full threshold and the early
  size, written after the tables' own values and before the MAC is enabled (`packet_sizes` in
  `vendor_regs.c`). Linux allows these chips 16 KiB; 9000 is what a PC's "Jumbo Packet 9014" and
  ordinary switches agree on, and it is under this codec's 9216-byte limit.
- **The chip's receive checksums.** The receive descriptor says whether the chip checked the IPv4
  header and the TCP or UDP checksum and found them good (`rtl_rx_csum` in `rtl.c`; the bits are
  the ones Linux's `r8152_rx_csum` and `r8157_rx_csum` read). For such a frame, and only if the
  frame read here really is an unfragmented IPv4 TCP or UDP packet of that kind, lwIP's TCP/UDP
  check is skipped (`net.c`, `chip_vouches`). The IPv4 header is still verified in software, and
  every other frame is verified exactly as before.

What does not change: one bulk OUT transfer in flight, eight bulk IN pending, the transfer sizes,
the threads and their priorities, and every buffer. A large frame arrives in six of the same
1600-byte pool buffers a normal frame takes one of, so memory is what it was (`lwipopts.h`).

- **A computer or switch that is not set up for it.** TCP uses the smaller of the two ends' segment
  sizes, so a computer at 1500 gets 1460-byte segments and works as before (host-tested). The risk
  that remains is a switch between two large-packet ends that drops large frames: transfers through
  the adapter then stall, and the engine goes back to the console's own address when the session
  through the adapter fails. The setting's help text says so.
- **If the chip does not take the sizes** (a write fails, or the value does not read back), the
  sizes for 1500 are written back and the run goes on as without the setting; the same if the
  console's USB layer gives a bulk OUT transfer too small for one large frame. The status then says
  large packets are not in use and why (`large_error`), and the log has a line.
- **Changing the setting is a new run.** The sizes are set at bring-up, before a `config` op can
  arrive, so the helper passes the setting in the key file's third line, and when it changes it
  stops the daemon cleanly and starts it again (`usbnet.c`, the watcher). The link drops for a few
  seconds; a transfer through the adapter is cut and goes on over the console's network.
- **Status**: `mtu`, `large_packets` (the setting), `large_active`, `large_error`, `rx_too_large`
  (frames dropped as larger than the MTU allows), `rx_csum_chip` (frames taken on the chip's word),
  `rx_csum_soft` (frames verified in software). node.status's brief carries `mtu` and `large`, the
  engine keeps the rest for a bug report (`/api/diag/features`), and the helper's log has a
  `[usbnet] packets:` line per change.
- **Known cost**: on the RTL8156B and RTL8157 a bulk OUT transfer is 16 KiB (Linux's size, and
  nothing larger has been sent to them), which holds ten normal frames but one large one. Sending
  from the console may therefore not gain, or may lose, on those two chips; receiving (uploads to
  the PS5) is where the gain is expected. The RTL8159's 60 KiB transfer holds six large frames.

None of it has run on a console (see below).

## Where an upload's time goes (#986)

What the first hardware report (PS5 Pro, FW 13.20, 13.0.6 and 13.0.8) shows: uploads through the
adapter hold at 200–250 MB/s whatever changes. Large packets on (3.76 million frames taken on the
chip's checksum word, 1,033 verified here: the frames per byte fell sixfold and lwIP's checksum
work went away) or off; RTL8159 or RTL8157; link at 10G or 5G; through a switch or straight to
the PC (another NIC there); to the M.2 drive or the internal storage; 2 or 3 AVA1 lanes (3 were not
faster). AVA1's receiver said its apply queue was empty ("network") in most ticks, so the console's
drive and workers waited for data. Over the console's own gigabit port the same uploads ran at line
rate. So the limit is a step that all of these share and that does not scale with packets: this
daemon's one receive thread and its eight 48 KiB bulk IN transfers, lwIP's copies and pool
buffers (a large frame still takes six 1600-byte buffers), or the splice into the helper. Which one
the report could not say, so the daemon now times its steps (`perf.h`):

- **The receive thread** (`rx_*_pct`, shares of its own time): `rx_poll_pct` waiting in poll() for a
  USB transfer, `rx_nap_pct` the 50 µs nap after a drained batch (`naps_s`, and `nap_us`, how long
  one really took: the console's timer decides), `rx_lwip_pct` handing frames to lwIP (copy, TCP,
  the ACKs it sends), `rx_usb_pct` the rest (the ioctls that reap and re-arm transfers).
- **The USB transfers**: `xfers_s`, `xfer_kib` (how full the chip packed them), `frames_per_xfer`,
  `ring_empty_s` (every receive transfer had come back with none left waiting: the chip had nowhere
  to put what arrived), `batch_max`.
- **Sending**: `tx_wait_pct`, the share of time a frame waited for room in the one bulk OUT
  transfer, and `tx_xfers_s`.
- **The forward to the helper** (AVA1's port): `fwd_read_pct` waiting for data from lwIP,
  `fwd_write_pct` writing to the helper's socket, `fwd_read_kib`.

How to read them: a high `fwd_write_pct` puts the limit in the helper (AVA1's receive); a high
`fwd_read_pct` puts it before the forward. Then, in the receive thread: high `rx_poll_pct` with few
`ring_empty_s` means USB brings data no faster (the controller, the chip, or the eight transfers in
flight); a `nap_us` far above 50 or a high `ring_empty_s` means the loop's own pauses leave the chip
without buffers; a high `rx_lwip_pct` means lwIP's work per byte. Each stretch of at least 20 MB/s
in (2 s windows) is kept: the status's `perf` shows the last one, running or ended (`ago_s`), and
the log gets two `busy stretch:` lines when it ends. The helper passes `perf` on (numbers only), the
engine reads the full status every minute while the adapter serves and keeps it for a bug report
(`engine.features.usbnet`), and the report also carries this daemon's log. Each counter is one more
monotonic clock read around a step, the call this daemon already makes for every frame it sends;
nothing in the data path changed. Host-tested: `payload/tests/usbnet_perf_selftest.c`.

What the second report (13.0.10, RTL8159, large packets on, one 16.6 GB upload at 190 MB/s) said:
the receive thread was in poll() 60% of its time, in lwIP 23% and on the USB calls 17%, with no
naps; the forward waited for data 94% of its time and wrote to the helper 6%. So neither the thread
nor the hand-off to the helper was busy: data came in no faster. Transfers came back 4,670 times a
second, 39 KiB each (4.5 large frames: a 48 KiB transfer holds five, so they were as full as they
get), and 19 times a second every one of the eight was back with none waiting for the chip. Every
earlier run's chip counters show frames the chip had nowhere to put (`missed`, 1,571 to 59,793 a
run). The sender is a TCP stream whose rate falls each time frames are lost, and it sends in bursts
at the link's full rate (about 1.1 GB/s at 10G): eight transfers hold about 390 KB, a third of a
millisecond of such a burst, while the thread's lwIP work for those eight takes about 0.4 ms. The
other 24 of the 32 transfers vnd_open sets up were never used.

So serving now keeps all 32 pending (`main.c`): 1.5 MB, about 1.4 ms at 10G. vnd_open already opened
all 32 with the console's USB layer on the tester's console, so the buffers exist; if the console
still refuses one more (a failed USB_FS_START) the depth stays at what it took, and a bulk IN that
comes back failed takes it back to eight; each is said once in the log (`receive transfers: ...`).
Host-tested against a fake USB layer: `payload/tests/usbnet_vendor_selftest.c`. Not proven: that
the missed frames are what holds the speed down (the 13.0.10 report has no chip counters for the
run, since the daemon was still running), and that a deeper ring is faster on a console. Three
more figures say it next time: `rx_depth` (the depth in use), `ring_avg` (how many transfers were
still waiting when a batch came back: near zero means the ring ran dry) and `drops_s` (frames lwIP
dropped, a full buffer pool). Next suspects if it does not help: one bulk OUT at a time for the
ACKs (2,755 a second here, which delays them and makes the sender burstier) and lwIP's buffer pool
(4,096 buffers of 1,600 bytes, about 680 large frames, against three lanes' 2 MiB windows).

What the third report (13.0.12, same adapter and setup) said, and why serving is back at eight
(`VND_RX_SERVING`, 13.0.13): with 32 pending the ring never ran dry (29.5 to 29.9 of 32 still waiting
each time a batch came back, "none" 0 times a second), yet the speed stayed at 190 to 225 MB/s, the
chip still counted missed frames (3,500 to 27,063 a run), and lwIP now dropped 0.9 to 3.5 received
frames a second for want of a buffer. The USB side was clean in every run: no failed transfer, no
start or completion error, no fallback. What changed for the user: an upload through the adapter
ended part way (the helper closed the session's lanes: "write to the console failed, errno 32" in
this log, "the session ended" in the engine's, then the silent move to the console's own port) in
3 of the 7 uploads in the report's logs (2 more were cancelled by hand), against 3 of 29 with eight
in the same logs (7 cancelled by hand). The same ending happened
with eight, so eight is not the whole fix; what makes the helper close the session is not in these
logs (its AVA1 server does not say why a session ends). So the ring was not the cap, and missed
frames come from somewhere other than a ring with nothing waiting. Still open: what the chip's
missed counter stands for here, lwIP's buffer pool against three 2 MiB windows, and the single
bulk OUT for the ACKs.

## Receive tuning (#986, fourth round)

What the 13.0.15 to 13.0.18 reports (RTL8159, large packets on, 200 to 267 MB/s) said: the receive
thread was 41 to 58% in poll, 24 to 36% in lwIP and 18 to 24% on the USB calls; transfers came back
5,000 to 6,400 times a second at 40.6 KiB (4.6 large frames: the 48 KiB transfer's early size,
40,098 bytes, ends each aggregate after its fifth frame at most); the forward waited for data 83 to
93% of its time; the chip missed about 0.24% of frames (22,345 of 9.1 million in one run) with
eight or with 32 transfers pending; AVA1's job thread spent 0.5 to 6.4% in data fsyncs. So nothing
on the PS5 was saturated at 230 MB/s, but the receive thread would be near 100% at twice that
(about 89 µs of lwIP and USB work per 40 KiB transfer), and the chip's missed frames each cost the
PC's TCP sender a slow-down. What changed, each on its own word in the key file's third line
(`usbnet_proto.h`) and all of it off with `classic`:

- **Pipelined receive (the default).** The USB thread reaps, puts the filled buffer on a queue and
  starts the transfer again at once with a free buffer; an lwIP thread takes the queue in order.
  Before, a transfer waited for lwIP's work on it before it was started again, so while lwIP worked
  fewer than eight were pending (the "none N times/s" of the reports). Buffers come from the same
  1.5 MiB pool, eight pending, the rest for the queue; when lwIP falls behind the queue fills and
  an endpoint waits for a buffer (`starved_s`), bounded. The console's USB layer copies a transfer
  into the buffer named when it is reaped, so a buffer stays an endpoint's until then.
  `classic`: one thread, endpoint i always into buffer i, as before (host-tested to behave so).
- **Receive transfer size** (`rx_kib=64|96|128`; default the chip's own: 48 KiB, Linux's and
  Realtek's rx_buf_sz for the RTL8156B and RTL8159; the RTL8157's early size stays at its 32).
  The early size follows (`vnd_regs_early_size`, Linux's formula). Fewer transfers per byte: the
  per-transfer USB cost (reap, copy-out, restart) and the gaps between transfers, when the chip's
  FIFO fills at 10G, shrink with it. Not proven: that these chips aggregate beyond 48 KiB (if they
  do not, transfers just come back shorter). A console that gives less than asked: 48 KiB, said.
- **16K packets** (`mtu16k`, with large packets; RTL8157 and RTL8159, whose maximum MTU in Linux and
  Realtek's driver is size_to_mtu(16 KiB) = 16362). RMS 16384, MTPS 0xff (Realtek's
  `rtl8157_change_mtu`), the pause thresholds and early size for that size; 9000 if the chip does
  not take them. TCP takes the smaller segment size, so a PC at 9014 is unchanged. Frames out stay
  within one bulk OUT transfer (16314-byte segments on the RTL8157, whose transfers out stay at
  Linux's 16 KiB). Pairs with a larger transfer size: a 48 KiB transfer holds only two 16K frames.
- **One buffer per large frame**: a 4 MiB pool of custom pbufs one frame long (`net.c`), so a 9014
  byte frame is one allocation and one copy instead of six chained 1600-byte buffers; chained as
  before when the pool is empty. Memory: +4 MiB with large packets on.
- **Lanes**: the engine already sends every lane of a session to the adapter (2 at the start, up to
  8); `lanes` in the figures says how many carried data (engine test `usbnet_lanes.rs`).
- **Not changed**: eight pending (32 did not help, #986's third report), the 15 µs aggregation
  timer, one bulk OUT in flight, the threads' priorities and cores (nothing in the payload pins
  threads; the figures now say which core each receive thread ran on), lwIP's 2 MiB window with
  SACK, and AVA1's write path (fsync every 64 MiB, under 7% of the job thread in the reports).

Figures per busy stretch (status `perf` and a third `busy stretch: set-up:` log line): `rx_mode`,
`rx_kib`, `mtu`, `frame_avg` (bytes per frame lwIP took in), `chained_pct`, `lanes`,
`lw_wait_pct` (the lwIP thread waiting for USB), `q_avg`/`q_max`, `starved_s`, `rx_core`/`lw_core`
(+1), and `small_frames` (large packets on, frames under 3,000 bytes on average: the PC's Jumbo
Packet is off; the app shows the steps). Host-tested: `usbnet_vendor_selftest.c` (pipelined and
classic against a fake USB layer, order, a slow lwIP, larger transfers and their refusal),
`usbnet_regs_selftest.c` (16K and larger early sizes against a fake chip; 9000 and 1500 byte for
byte as before), `usbnet_tcp_selftest.c` (`pool`, `huge`, `huge16`), `usbnet_perf_selftest.c`,
`usbnet_selftest.c` (16K frames through the codec, the tuning words).

Left out of the reference on purpose: its web file manager, NAS client, PKG install, port forwarding
for other payloads' ports, FTP rewriting, and its own fallback page (PS5Upload has all of these
already, on the console's network).

## Not proven yet (no adapter here)

- Everything with an adapter on a console: bring-up through this daemon, the speed through the
  helper's AVA1 (the 127.0.0.1 splice costs one more copy than the reference's own server), and the
  "replug before the next run" question: the daemon is stopped at rest and helper exit, so a second
  bring-up without a replug is what users will hit. If it fails, the status says to replug.
- A cable pulled mid-transfer: AVA1 resumes on the console's address after the session drops; the
  time that takes was not measured.
- What the console does with the USB bus in rest mode.

- Large packets, all of it: that the chips accept the five sizes on a console (Linux writes the same
  values, but through its own bring-up, which this daemon only follows in part); that the receive
  descriptor's checksum bits are filled in as on Linux in this configuration (if the chip marked a
  damaged frame good, lwIP would no longer catch it; AVA1's own hashes would); that a second
  bring-up right after a stop, which a change of the setting causes, works without a replug; and
  whether it is faster at all. What a tester should look at first: the log line
  `large packets on, MTU 9000`, then `rx_csum_chip` growing during an upload while `errors`,
  `rx_too_large` and the chip's "errors/missed" counters in the log's last lines stay at zero, then
  a 20 GB upload compared with the same upload with the switch off.

Measured: with no adapter, the helper starts, the status says "none", transfers are unchanged.

## Build and test

`make` here (needs `PS5_PAYLOAD_SDK`), or the payload's own build, which embeds the stripped ELF.
Host tests (`make test-payload` at the root): `payload/tests/usbnet_selftest.c` (IDs, descriptors
from a real adapter, bulk aggregates, register requests, the link debounce, the PROXY line) and
`payload/tests/usbnet_dhcp_selftest.c` (this lwIP and `net.c` on the host, over a fake link, getting,
reading back and releasing a DHCP lease, and a static address),
`payload/tests/usbnet_regs_selftest.c` (`vendor_regs.c` against a fake chip: every register request
of a run, byte for byte as before large packets existed, then the five sizes large packets add and
what happens when the chip refuses them) and `payload/tests/usbnet_tcp_selftest.c` (TCP over the
fake link with large packets off and on: segment sizes against a 1500 and a 9000 computer, the
chip's checksum word taken or not, frames that are too large), and
`payload/tests/usbnet_perf_selftest.c` (the step timings: shares and rates from the counters, the
status's `perf` as the helper copies it, the busy stretches and their log lines).
