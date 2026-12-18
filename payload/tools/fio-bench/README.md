# ps5u-fiobench: how fast a PS5 drive reads and writes

A standalone payload that times each way of reading and writing one large file: cached and
`O_DIRECT`, pieces of 1 to 16 MiB, 1 to 8 threads, a new file against one written over. Plain POSIX
calls only. It is never embedded in or linked into the helper.

## Use

1. Make `/mnt/ext1/ps5upload/tests/fio` and `/data/ps5upload/tests/fio` on the console.
2. `make` (needs `PS5_PAYLOAD_SDK`) and send `ps5u-fiobench.elf` to the console's loader through an
   engine (`POST /api/payload/send?host=<ip>`, after `/api/payload/send-check` with `helper:false`).
3. Read `/data/ps5upload/tests/fio/bench.log`; it ends with `DONE` after about two minutes.
4. Delete the two test folders.

That is the short list: how fast this process's threads run (a chain of dependent adds, one thread
and eight at once), three writes, and two reads of the file it wrote. `make EXTRA=-DFIO_FULL`
builds the long list (about seven minutes); its reads need a file of at least 8 GiB at
`/mnt/ext1/ps5upload/tests/fio/base.bin` and at `/data/ps5upload/tests/fio/c2.bin` (an upload, then
a console copy).

It writes only `bench-w.tmp` in those two folders and removes it.

## Measured: PS5 Pro, FW 13.60, 2 TB M.2 (bfs) and the internal drive, 2026-12-17

MiB/s, 8 GiB read, 6 GiB written:

| | M.2 | internal |
|---|---|---|
| read, direct, 1 MiB x1 / x4 / x8 | 1099 / 1566 / 1637 | 929 / 1548 / 1587 |
| read, direct, 8 MiB x1 / x4 / x8 | 1478 / 1678 / 1619 | 1408 / 1672 / 1592 |
| read, direct, 4 MiB x4 | 1747 | 1753 |
| read, cached, 4 MiB x1 / x4 | 1485 / 2036 | 1246 / 1923 |
| write, cached, 4 MiB, fsync every 64 MiB, new file, x1 / x4 | 665 / 659 | 231 / 231 |
| write, cached, 8 MiB, one fsync at the end, new file | 733 | 250 |
| write, direct, new file, 1 / 8 / 16 MiB | 494 / 696 / 717 | 160 / 248 / 257 |
| write, direct, 8 MiB, new file, x2 / x4 | 694 / 690 | 249 / 250 |
| write over an existing file, direct 8 MiB / cached 4 MiB | 871 / 857 | 269 / 269 |

What it says:

- Reading is never the limit: every method reads 1.1 to 2 GiB/s, cached reads included. Direct
  1 MiB reads from one thread are the slowest.
- Direct writes gain nothing over cached writes, and more writers into one file gain nothing.
- Writing over blocks a file already has is about 30% faster on the M.2 (860 against 665 to 730):
  the cost is finding space as the file grows. `ftruncate` does not reserve it on bfs.
- The internal drive writes about 250 MiB/s whatever the method.

The same day, AVA1 1.0.18 console copies of a 12 GiB file ran at 520 MiB/s onto the M.2 and
235 MiB/s onto the internal drive, and an upload's read-back read the M.2 at 1.1 GiB/s a thread
(2 GiB/s with four at the commit).

## Measured: the same console with an app open, 2026-12-17

The short list, twice at the home screen and twice with PS5Upload Play open in the foreground
(closing it brought the first figures back). MiB/s; the threads' figure is the sum of eight threads'
steps a second, home screen = 100.

| | home screen | an app open |
|---|---|---|
| eight threads of this process | 100 | about 130 |
| M.2 write, cached 4 MiB, fsync every 64 MiB, new file | 670 to 676 | 742 to 750 |
| M.2 write, direct 8 MiB, new file | 689 | 820 to 838 |
| M.2 write, direct 8 MiB, over an existing file | 867 to 911 | 1073 |
| M.2 read, direct 8 MiB x4 | 1636 to 1671 | 2119 to 2168 |
| internal write, cached / direct new / direct over | 230 / 248 / 269 | 221 / 242 / 272 |
| internal read, direct 8 MiB x4 | 1639 to 1774 | 2202 to 2267 |

With an app in the foreground the console gives a payload's threads about 30% more processor time
and the M.2 writes 10 to 20% faster (direct writes more than cached ones: 830 against 745, where at
the home screen the two are level). The internal drive's writes do not change. Not tried: a package
install running, which is said to speed the M.2 up further.
