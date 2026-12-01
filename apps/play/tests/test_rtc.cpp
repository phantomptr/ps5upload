// PS5Upload Play - host tests of the app's own WebRTC data channel (src/net/rtc.cpp): STUN, the
// SDP checks, the framing, and the channel itself against a host peer made with the library's C
// interface (as the engine answers: one "join" channel, pieces with a header byte, its pings) over
// real UDP on loopback, clean and with loss and delay in both directions.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "../src/core/thread.hpp"
#include "../src/net/net.hpp"
#include "../src/net/rtc.hpp"

#include <ps5rtc.h>

#include <arpa/inet.h>
#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <sys/socket.h>
#include <unistd.h>

using namespace play;

namespace
{
int g_checks = 0, g_failed = 0;
#define CHECK(c)                                                                                                       \
    do                                                                                                                 \
    {                                                                                                                  \
        ++g_checks;                                                                                                    \
        if (!(c))                                                                                                      \
        {                                                                                                              \
            ++g_failed;                                                                                                \
            std::printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #c);                                                   \
        }                                                                                                              \
    } while (0)

const char *kFp = "00:07:0E:15:1C:23:2A:31:38:3F:46:4D:54:5B:62:69:70:77:7E:85:8C:93:9A:A1:A8:AF:B6:BD:C4:CB:D2:D9";

void test_stun()
{
    std::uint8_t tx[12];
    for (int i = 0; i < 12; ++i)
        tx[i] = static_cast<std::uint8_t>(i * 17 + 3);
    std::uint8_t req[20];
    net::stun::request(req, tx);
    CHECK(req[0] == 0 && req[1] == 1 && req[2] == 0 && req[3] == 0);
    CHECK(req[4] == 0x21 && req[5] == 0x12 && req[6] == 0xA4 && req[7] == 0x42);
    CHECK(!std::memcmp(req + 8, tx, 12));
    // A success answer with XOR-MAPPED-ADDRESS 203.0.113.5:40000 (the hub's stun.rs writes this).
    std::uint8_t ans[32] = {0x01, 0x01, 0x00, 0x0C, 0x21, 0x12, 0xA4, 0x42};
    std::memcpy(ans + 8, tx, 12);
    std::uint8_t *a = ans + 20;
    a[0] = 0x00, a[1] = 0x20, a[2] = 0x00, a[3] = 0x08, a[4] = 0x00, a[5] = 0x01;
    const std::uint16_t xport = 40000 ^ 0x2112;
    a[6] = static_cast<std::uint8_t>(xport >> 8), a[7] = static_cast<std::uint8_t>(xport);
    const std::uint8_t ip[4] = {203, 0, 113, 5}, cookie[4] = {0x21, 0x12, 0xA4, 0x42};
    for (int i = 0; i < 4; ++i)
        a[8 + i] = ip[i] ^ cookie[i];
    std::uint8_t got_tx[12];
    CHECK(net::stun::response_tx(ans, sizeof ans, got_tx) && !std::memcmp(got_tx, tx, 12));
    std::uint32_t ip_be = 0;
    std::uint16_t port = 0;
    CHECK(net::stun::mapped(ans, sizeof ans, &ip_be, &port));
    char t[16];
    net::ip_text(ip_be, t);
    CHECK(!std::strcmp(t, "203.0.113.5") && port == 40000);
    // A request, a short one, a broken length: not an answer.
    CHECK(!net::stun::response_tx(req, sizeof req, got_tx));
    CHECK(!net::stun::mapped(ans, 19, &ip_be, &port));
    ans[3] = 0x40;
    CHECK(!net::stun::mapped(ans, sizeof ans, &ip_be, &port));
}

void test_sdp()
{
    char fp[100];
    // as the engine's bridge.rs: the link's form, lower case, spaces around
    char lower[100];
    std::snprintf(lower, sizeof lower, " %s ", kFp);
    for (char *p = lower; *p; ++p)
        if (*p >= 'A' && *p <= 'F')
            *p = static_cast<char>(*p + 32);
    CHECK(net::sdp::fingerprint_norm(lower, fp, sizeof fp) && !std::strcmp(fp, kFp));
    CHECK(!net::sdp::fingerprint_norm(kFp + 3, fp, sizeof fp)); // short
    char bad[100];
    std::snprintf(bad, sizeof bad, "%s", kFp);
    bad[1] = 'G';
    CHECK(!net::sdp::fingerprint_norm(bad, fp, sizeof fp));
    std::snprintf(bad, sizeof bad, "%s:00", kFp);
    CHECK(!net::sdp::fingerprint_norm(bad, fp, sizeof fp)); // long
    char sdp[600];
    std::snprintf(sdp, sizeof sdp, "v=0\r\na=fingerprint:sha-256 %s\r\nm=application 9\r\na=mid:0\r\n", kFp);
    CHECK(net::sdp::fingerprint(sdp, fp, sizeof fp) && !std::strcmp(fp, kFp));
    char twice[900];
    std::snprintf(twice, sizeof twice, "%sa=fingerprint:SHA-256 %s\r\n", sdp, lower + 1);
    CHECK(net::sdp::fingerprint(twice, fp, sizeof fp)); // the same one twice
    char other[100];
    std::snprintf(other, sizeof other, "%s", kFp);
    other[1] = '1';
    std::snprintf(twice, sizeof twice, "%sa=fingerprint:sha-256 %s\r\n", sdp, other);
    CHECK(!net::sdp::fingerprint(twice, fp, sizeof fp)); // two certificates
    std::snprintf(twice, sizeof twice, "%sa=fingerprint:sha-1 AA:BB\r\n", sdp);
    CHECK(!net::sdp::fingerprint(twice, fp, sizeof fp)); // another hash
    CHECK(!net::sdp::fingerprint("v=0\r\n", fp, sizeof fp));
    char mid[16];
    net::sdp::first_mid(sdp, mid, sizeof mid);
    CHECK(!std::strcmp(mid, "0"));
    net::sdp::first_mid("v=0\r\n", mid, sizeof mid);
    CHECK(!std::strcmp(mid, "0"));
    net::sdp::first_mid("m=application 9\r\na=mid:data\r\n", mid, sizeof mid);
    CHECK(!std::strcmp(mid, "data"));
    // candidates: UDP over IPv4 only
    CHECK(net::sdp::candidate_ok("candidate:1 1 udp 2130706431 192.168.1.7 50000 typ host"));
    CHECK(net::sdp::candidate_ok("a=candidate:2 1 UDP 1694498815 203.0.113.9 61000 typ srflx raddr 0.0.0.0 rport 0"));
    CHECK(!net::sdp::candidate_ok("candidate:1 1 udp 2130706431 0b1e2f.local 50000 typ host"));
    CHECK(!net::sdp::candidate_ok("candidate:1 1 tcp 2130706431 192.168.1.7 9 typ host tcptype active"));
    CHECK(!net::sdp::candidate_ok("candidate:1 1 udp 2130706431 2001:db8::1 50000 typ host"));
    CHECK(!net::sdp::candidate_ok(""));
    CHECK(!net::sdp::candidate_ok("not a candidate"));
    // framing: pieces per size (chunk.rs's own test sizes)
    CHECK(net::chunk::pieces(0) == 1 && net::chunk::pieces(1) == 1);
    CHECK(net::chunk::pieces(net::chunk::kMax - 1) == 1 && net::chunk::pieces(net::chunk::kMax) == 2);
    CHECK(net::chunk::pieces(3 * (net::chunk::kMax - 1) + 1) == 4);
    // STUN servers for a hub: its own on :3478, and the public two for the real (wss) one
    char names[4][80];
    int n = net::stun_servers("wss://hub.example.com/ws", names, 4);
    CHECK(n == 3 && !std::strcmp(names[0], "hub.example.com:3478") && !std::strcmp(names[1], "stun.cloudflare.com:3478"));
    n = net::stun_servers("ws://127.0.0.1:9000/ws", names, 4);
    CHECK(n == 1 && !std::strcmp(names[0], "127.0.0.1:3478"));
}

// ---- the host side: a peer made with the C interface on its own UDP socket ----------------------
struct Held
{
    std::uint64_t at;
    std::uint8_t d[1600];
    std::size_t n;
    sockaddr_in to;
};

struct Host
{
    prtc *p = nullptr;
    int fd = -1;
    prtc_addr me{};
    pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
    pthread_t th{};
    std::atomic<bool> run{true};
    int loss_pct = 0;       // each way
    std::uint64_t delay_us = 0; // each way
    std::uint32_t rng = 12345;
    // datagrams held for the delay (both ways go through here: what this side sends, what it got)
    Held out_q[4096];
    int out_n = 0;
    Held in_q[4096];
    int in_n = 0;
    // what the host's channel received
    bool open = false, closed = false;
    int texts = 0;
    char last_text[256] = {};
    std::uint8_t *msg = nullptr;
    std::size_t msg_len = 0, msg_cap = 0;
    int binaries = 0;
    std::size_t last_bin_len = 0;
    std::uint32_t last_bin_sum = 0;
    int pongs = 0;
    std::uint64_t next_us = 0;

    bool drop()
    {
        rng = rng * 1103515245u + 12345u;
        return loss_pct && static_cast<int>((rng >> 16) % 100) < loss_pct;
    }
};

std::uint32_t sum(const std::uint8_t *d, std::size_t n)
{
    std::uint32_t s = 2166136261u;
    for (std::size_t i = 0; i < n; ++i)
        s = (s ^ d[i]) * 16777619u;
    return s;
}

void host_drain(Host &h)
{
    static std::uint8_t buf[70000];
    for (;;)
    {
        prtc_event ev{};
        const int r = prtc_poll(h.p, &ev, buf, sizeof buf);
        if (r != PRTC_OK)
            return;
        switch (ev.kind)
        {
        case PRTC_EV_TIMEOUT: h.next_us = ev.at_us; return;
        case PRTC_EV_TRANSMIT:
        {
            sockaddr_in to{};
            to.sin_family = AF_INET;
            std::memcpy(&to.sin_addr.s_addr, ev.dst.ip, 4);
            to.sin_port = htons(ev.dst.port);
            if (h.drop())
                break;
            if (h.delay_us && h.out_n < 4096)
            {
                Held &x = h.out_q[h.out_n++];
                x.at = net::now_us() + h.delay_us;
                std::memcpy(x.d, buf, ev.len);
                x.n = ev.len;
                x.to = to;
            }
            else
                sendto(h.fd, buf, ev.len, 0, reinterpret_cast<sockaddr *>(&to), sizeof to);
            break;
        }
        case PRTC_EV_OPEN: h.open = true; break;
        case PRTC_EV_CLOSED: h.closed = true; break;
        case PRTC_EV_DATA:
            if (!ev.binary)
            {
                ++h.texts;
                std::snprintf(h.last_text, sizeof h.last_text, "%.*s", static_cast<int>(ev.len), buf);
            }
            else if (ev.len == 9 && buf[0] == net::chunk::kPing)
            {
                // the engine answers a guest's ping at once (rtc.rs)
                std::uint8_t pong[9];
                pong[0] = net::chunk::kPong;
                std::memcpy(pong + 1, buf + 1, 8);
                prtc_send(h.p, pong, 9, 1);
            }
            else if (ev.len == 9 && buf[0] == net::chunk::kPong)
                ++h.pongs;
            else if (ev.len >= 1 && (buf[0] == net::chunk::kMore || buf[0] == net::chunk::kLast))
            {
                if (h.msg_len + ev.len > h.msg_cap)
                {
                    h.msg_cap = (h.msg_len + ev.len) * 2;
                    h.msg = static_cast<std::uint8_t *>(std::realloc(h.msg, h.msg_cap));
                }
                std::memcpy(h.msg + h.msg_len, buf + 1, ev.len - 1);
                h.msg_len += ev.len - 1;
                if (buf[0] == net::chunk::kLast)
                {
                    ++h.binaries;
                    h.last_bin_len = h.msg_len;
                    h.last_bin_sum = sum(h.msg, h.msg_len);
                    h.msg_len = 0;
                }
            }
            break;
        default: break;
        }
    }
}

void *host_main(void *arg)
{
    Host &h = *static_cast<Host *>(arg);
    std::uint8_t d[2048];
    while (h.run.load())
    {
        pollfd p{h.fd, POLLIN, 0};
        poll(&p, 1, 2);
        const std::uint64_t now = net::now_us();
        pthread_mutex_lock(&h.mu);
        while (p.revents & POLLIN)
        {
            sockaddr_in from{};
            socklen_t fl = sizeof from;
            const long n = recvfrom(h.fd, d, sizeof d, 0, reinterpret_cast<sockaddr *>(&from), &fl);
            if (n <= 0)
                break;
            if (!h.drop())
            {
                Held &x = h.in_q[h.in_n < 4096 ? h.in_n++ : 4095];
                x.at = now + h.delay_us;
                std::memcpy(x.d, d, static_cast<std::size_t>(n));
                x.n = static_cast<std::size_t>(n);
                x.to = from;
            }
            pollfd again{h.fd, POLLIN, 0};
            if (poll(&again, 1, 0) <= 0)
                break;
        }
        // what is due, both ways
        int keep = 0;
        for (int i = 0; i < h.in_n; ++i)
        {
            Held &x = h.in_q[i];
            if (x.at <= now)
            {
                prtc_addr src{};
                std::memcpy(src.ip, &x.to.sin_addr.s_addr, 4);
                src.port = ntohs(x.to.sin_port);
                prtc_input(h.p, now, src, h.me, x.d, x.n);
            }
            else
                h.in_q[keep++] = x;
        }
        h.in_n = keep;
        keep = 0;
        for (int i = 0; i < h.out_n; ++i)
        {
            Held &x = h.out_q[i];
            if (x.at <= now)
                sendto(h.fd, x.d, x.n, 0, reinterpret_cast<sockaddr *>(&x.to), sizeof x.to);
            else
                h.out_q[keep++] = x;
        }
        h.out_n = keep;
        if (now >= h.next_us)
            prtc_timeout(h.p, now);
        host_drain(h);
        pthread_mutex_unlock(&h.mu);
    }
    return nullptr;
}

template <class F> bool wait_for(F f, unsigned ms)
{
    const std::uint64_t until = net::now_us() + ms * 1000ull;
    while (net::now_us() < until)
    {
        if (f())
            return true;
        net::sleep_ms(5);
    }
    return f();
}

// One whole run: offer from the app's channel, the host's answer, the channel, messages both ways.
void run_channel(int loss_pct, unsigned delay_ms)
{
    std::printf("rtc: channel with %d %% loss and %u ms each way\n", loss_pct, delay_ms);
    auto *hp = new Host(); // large
    Host &h = *hp;
    h.loss_pct = loss_pct;
    h.delay_us = delay_ms * 1000ull;
    h.p = prtc_new(net::now_us(), "join");
    CHECK(h.p != nullptr);
    h.fd = socket(AF_INET, SOCK_DGRAM, 0);
    sockaddr_in a{};
    a.sin_family = AF_INET;
    a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    socklen_t al = sizeof a;
    CHECK(bind(h.fd, reinterpret_cast<sockaddr *>(&a), sizeof a) == 0);
    getsockname(h.fd, reinterpret_cast<sockaddr *>(&a), &al);
    std::memcpy(h.me.ip, &a.sin_addr.s_addr, 4);
    h.me.port = ntohs(a.sin_port);
    CHECK(prtc_add_local(h.p, h.me, 0, h.me, nullptr, 0) >= 0);

    // the app's side, as Guest uses it: WsClient over the channel
    static std::uint8_t buf[1 << 20];
    net::WsClient ws(buf, sizeof buf);
    auto *ch = new net::RtcChannel(sizeof buf);
    CHECK(ch->start(nullptr, 0));
    char offer[4096], answer[4096];
    CHECK(ch->offer(offer, sizeof offer));
    CHECK(std::strstr(offer, "a=candidate:") != nullptr);
    CHECK(std::strstr(offer, "m=application") != nullptr);
    pthread_mutex_lock(&h.mu);
    const int al2 = prtc_answer(h.p, offer, answer, sizeof answer);
    pthread_mutex_unlock(&h.mu);
    CHECK(al2 > 0);
    char fp[100];
    CHECK(net::sdp::fingerprint(answer, fp, sizeof fp)); // the host's certificate, as checked
    CHECK(ch->accept_answer(answer));
    pthread_create(&h.th, nullptr, host_main, &h);
    const std::uint64_t t0 = net::now_us();
    CHECK(wait_for([&] { return ch->state() == net::RtcChannel::State::open; }, 15000));
    std::printf("rtc: open after %llu ms, path %s\n", static_cast<unsigned long long>((net::now_us() - t0) / 1000),
                ch->path());
    CHECK(!std::strcmp(ch->path(), "lan"));
    CHECK(wait_for([&] { return ch->rtt_ms() >= 0; }, 3000)); // the open's ping
    std::printf("rtc: round trip at the open %d ms\n", ch->rtt_ms());
    CHECK(ch->rtt_ms() >= static_cast<int>(2 * delay_ms));
    ws.attach(ch);
    CHECK(ws.is_open() && ws.is_rtc());

    // the hello, as text
    CHECK(ws.send_text("{\"hello\":{\"name\":\"PS5\"}}"));
    CHECK(wait_for([&] {
        pthread_mutex_lock(&h.mu);
        const bool ok = h.texts == 1;
        pthread_mutex_unlock(&h.mu);
        return ok;
    }, 5000));
    CHECK(!std::strcmp(h.last_text, "{\"hello\":{\"name\":\"PS5\"}}"));
    // the host's stage and a 200 KiB picture in pieces, then its ping (answered here, never handed
    // out), then the status: in order
    static std::uint8_t pic[200 * 1024];
    for (std::size_t i = 0; i < sizeof pic; ++i)
        pic[i] = static_cast<std::uint8_t>(i % 251);
    pthread_mutex_lock(&h.mu);
    prtc_send(h.p, reinterpret_cast<const std::uint8_t *>("{\"stage\":\"asking\"}"), 18, 0);
    std::uint8_t piece[net::chunk::kMax];
    const std::size_t parts = net::chunk::pieces(sizeof pic);
    int queued = 0;
    for (std::size_t i = 0; i < parts; ++i)
    {
        const std::size_t at = i * (net::chunk::kMax - 1);
        const std::size_t n = sizeof pic - at < net::chunk::kMax - 1 ? sizeof pic - at : net::chunk::kMax - 1;
        piece[0] = i + 1 == parts ? net::chunk::kLast : net::chunk::kMore;
        std::memcpy(piece + 1, pic + at, n);
        queued += prtc_send(h.p, piece, n + 1, 1) == PRTC_OK;
    }
    const std::uint8_t ping[9] = {net::chunk::kPing, 1, 2, 3, 4, 5, 6, 7, 8};
    prtc_send(h.p, ping, 9, 1);
    prtc_send(h.p, reinterpret_cast<const std::uint8_t *>("{\"status\":1}"), 12, 0);
    host_drain(h);
    pthread_mutex_unlock(&h.mu);
    CHECK(queued == static_cast<int>(parts));
    int got = 0;
    for (int i = 0; i < 3 && got == i; ++i)
    {
        net::WsClient::Got g = net::WsClient::Got::timeout;
        for (int k = 0; k < 200 && g == net::WsClient::Got::timeout; ++k)
            g = ws.next(100);
        if (g != net::WsClient::Got::message)
            break;
        if (i == 0)
            got += ws.op() == ws::kText && ws.size() == 18 && !std::memcmp(ws.data(), "{\"stage\":\"asking\"}", 18);
        else if (i == 1)
            got += ws.op() == ws::kBinary && ws.size() == sizeof pic && !std::memcmp(ws.data(), pic, sizeof pic);
        else
            got += ws.op() == ws::kText && ws.size() == 12 && !std::memcmp(ws.data(), "{\"status\":1}", 12);
    }
    CHECK(got == 3);
    CHECK(wait_for([&] {
        pthread_mutex_lock(&h.mu);
        const bool ok = h.pongs >= 1;
        pthread_mutex_unlock(&h.mu);
        return ok;
    }, 5000)); // the host's ping answered by the app's side
    CHECK(ws.bytes_in() > sizeof pic);
    // the app's binary messages (pads, voice): one of several pieces, whole at the host
    static std::uint8_t pad[70000];
    for (std::size_t i = 0; i < sizeof pad; ++i)
        pad[i] = static_cast<std::uint8_t>(i % 7);
    CHECK(ws.send(ws::kBinary, pad, sizeof pad));
    CHECK(ws.send(ws::kBinary, pad, 0)); // empty: one [0x00]
    CHECK(wait_for([&] {
        pthread_mutex_lock(&h.mu);
        const bool ok = h.binaries == 2;
        pthread_mutex_unlock(&h.mu);
        return ok;
    }, 8000));
    pthread_mutex_lock(&h.mu);
    CHECK(h.binaries == 2 && h.last_bin_len == 0);
    pthread_mutex_unlock(&h.mu);
    // more than the send queue holds at once: refused, never half queued
    static std::uint8_t huge[net::RtcChannel::kOutMax + 1];
    CHECK(!ws.send(ws::kBinary, huge, sizeof huge));
    // a message larger than the app takes (the guest socket's buffer): skipped, the next arrives
    {
        static std::uint8_t big[(1 << 20) + 100];
        pthread_mutex_lock(&h.mu);
        const std::size_t bparts = net::chunk::pieces(sizeof big);
        for (std::size_t i = 0; i < bparts; ++i)
        {
            const std::size_t at = i * (net::chunk::kMax - 1);
            const std::size_t n = sizeof big - at < net::chunk::kMax - 1 ? sizeof big - at : net::chunk::kMax - 1;
            piece[0] = i + 1 == bparts ? net::chunk::kLast : net::chunk::kMore;
            std::memcpy(piece + 1, big + at, n);
            while (prtc_send(h.p, piece, n + 1, 1) == PRTC_BUSY)
            {
                host_drain(h);
                pthread_mutex_unlock(&h.mu);
                net::sleep_ms(2);
                pthread_mutex_lock(&h.mu);
            }
        }
        prtc_send(h.p, reinterpret_cast<const std::uint8_t *>("{\"after\":1}"), 11, 0);
        host_drain(h);
        pthread_mutex_unlock(&h.mu);
        net::WsClient::Got g = net::WsClient::Got::timeout;
        for (int k = 0; k < 300 && g == net::WsClient::Got::timeout; ++k)
            g = ws.next(100);
        CHECK(g == net::WsClient::Got::message && ws.op() == ws::kText && ws.size() == 11);
    }
    // the app leaves: the host's channel closes
    ws.close();
    CHECK(!ws.is_open());
    CHECK(ws.next(10) == net::WsClient::Got::closed);
    CHECK(wait_for([&] {
        pthread_mutex_lock(&h.mu);
        const bool ok = h.closed || !prtc_alive(h.p);
        pthread_mutex_unlock(&h.mu);
        return ok;
    }, 8000));
    h.run = false;
    pthread_join(h.th, nullptr);
    prtc_free(h.p);
    ::close(h.fd);
    std::free(h.msg);
    delete hp;
}

// A channel whose host never answers: it stays connecting, and close() ends it at once.
void test_no_answer()
{
    auto *ch = new net::RtcChannel(1024);
    CHECK(ch->start(nullptr, 0));
    char offer[4096];
    CHECK(ch->offer(offer, sizeof offer));
    net::sleep_ms(200);
    CHECK(ch->state() == net::RtcChannel::State::connecting);
    CHECK(!ch->send(ws::kText, "x", 1)); // not open: nothing is queued
    const std::uint64_t t0 = net::now_us();
    ch->close();
    CHECK(net::now_us() - t0 < 1000000);
    CHECK(ch->state() == net::RtcChannel::State::closed);
    char line[160];
    CHECK(!ch->next_local(line, sizeof line));
    delete ch;
}
// How deep the library's calls go on the thread that makes them. A thread made with no attributes
// has 64 KiB on the console (core/thread.hpp): making a peer alone went past that, and the app
// died the moment it took its own way across the internet. The guest's threads get kBigStack.
std::uint8_t *g_stack = nullptr;
bool g_stack_ok = false;

void *stack_work(void *) noexcept
{
    prtc *a = prtc_new(net::now_us(), "join");
    prtc *b = prtc_new(net::now_us(), "join");
    if (a && b)
    {
        const prtc_addr x{{127, 0, 0, 1}, 4000}, y{{127, 0, 0, 1}, 4001};
        prtc_add_local(a, x, 0, x, nullptr, 0);
        prtc_add_local(b, y, 0, y, nullptr, 0);
        static char offer[16384], answer[16384];
        g_stack_ok = prtc_offer(a, offer, sizeof offer) > 0 && prtc_answer(b, offer, answer, sizeof answer) > 0 &&
                     prtc_accept_answer(a, answer) == PRTC_OK;
    }
    prtc_free(a);
    prtc_free(b);
    return nullptr;
}

void test_stack()
{
    constexpr std::size_t kSize = 4 * kBigStack; // room to measure past kBigStack
    CHECK(posix_memalign(reinterpret_cast<void **>(&g_stack), 16384, kSize) == 0);
    if (!g_stack)
        return;
    std::memset(g_stack, 0xCD, kSize);
    pthread_attr_t a;
    pthread_attr_init(&a);
    pthread_attr_setstack(&a, g_stack, kSize);
    pthread_t t;
    CHECK(pthread_create(&t, &a, stack_work, nullptr) == 0);
    pthread_join(t, nullptr);
    pthread_attr_destroy(&a);
    std::size_t untouched = 0;
    while (untouched < kSize && g_stack[untouched] == 0xCD)
        ++untouched;
    const std::size_t used = kSize - untouched;
    std::printf("rtc: a peer, its offer and an answer take %zu KiB of stack (the guest's threads have %zu KiB, a "
                "thread made with no attributes 64 KiB on the console)\n",
                used / 1024, kBigStack / 1024);
    CHECK(g_stack_ok);
    CHECK(used * 2 < kBigStack); // at least twice what is measured
    std::free(g_stack);
}
} // namespace

int main()
{
    net::init();
    test_stun();
    test_sdp();
    test_no_answer();
    test_stack();
    run_channel(0, 0);
    run_channel(2, 20);
    std::printf("rtc: %d checks, %d failed\n", g_checks, g_failed);
    return g_failed ? 1 : 0;
}
