// PS5Upload Play - the app's own WebRTC data channel (rtc.hpp, docs/ROUTES.md).
// SPDX-License-Identifier: GPL-3.0-or-later
#include "rtc.hpp"

#include "../core/thread.hpp"
#include "hub.hpp"
#include "net.hpp"
#include "tls.hpp"

#include <ps5rtc.h>

#include <arpa/inet.h>
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <strings.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

// Every random byte the WebRTC library uses (its DTLS key and certificate, ICE credentials, DTLS
// randoms) comes from here: the console's generator (secure_random, tls.cpp). On a computer the
// library uses the system's own and never calls this.
extern "C" int prtc_platform_random(std::uint8_t *buf, std::size_t len)
{
    return play::net::secure_random(buf, len) ? 0 : -1;
}

namespace play::net
{
namespace
{
constexpr std::uint32_t kMagic = 0x2112A442;
// A STUN request again after these while unanswered (the engine's bridge: 0.5, 1, 2 s).
constexpr std::uint64_t kStunRetryUs[3] = {500000, 1000000, 2000000};
constexpr int kRcvBuf = 1024 * 1024;

std::uint16_t be16(const std::uint8_t *p) noexcept
{
    return static_cast<std::uint16_t>(p[0] << 8 | p[1]);
}

prtc_addr to_addr(std::uint32_t ip_be, std::uint16_t port) noexcept
{
    prtc_addr a{};
    std::memcpy(a.ip, &ip_be, 4);
    a.port = port;
    return a;
}

std::uint32_t ip_of(const prtc_addr &a) noexcept
{
    std::uint32_t ip;
    std::memcpy(&ip, a.ip, 4);
    return ip;
}

// RFC 1918, loopback, CGNAT's shared range: an address only a home network (or the provider's)
// reaches.
bool private_ip(std::uint32_t ip_be) noexcept
{
    const std::uint32_t ip = ntohl(ip_be);
    return (ip >> 24) == 10 || (ip >> 24) == 127 || (ip >> 20) == (172u << 4 | 1) || (ip >> 16) == (192u << 8 | 168) ||
           (ip >> 22) == (100u << 2 | 1);
}

std::uint64_t realtime_us() noexcept
{
    timespec ts{};
    clock_gettime(CLOCK_REALTIME, &ts);
    return static_cast<std::uint64_t>(ts.tv_sec) * 1000000ull + static_cast<std::uint64_t>(ts.tv_nsec) / 1000;
}

bool hex(char c) noexcept
{
    return (c >= '0' && c <= '9') || (c >= 'A' && c <= 'F') || (c >= 'a' && c <= 'f');
}
} // namespace

// ---- STUN -------------------------------------------------------------------------------------
namespace stun
{
void request(std::uint8_t out[20], const std::uint8_t tx[12]) noexcept
{
    out[0] = 0x00, out[1] = 0x01; // binding request
    out[2] = out[3] = 0;          // no attributes
    out[4] = 0x21, out[5] = 0x12, out[6] = 0xA4, out[7] = 0x42;
    std::memcpy(out + 8, tx, 12);
}

bool response_tx(const std::uint8_t *b, std::size_t n, std::uint8_t tx[12]) noexcept
{
    if (n < 20 || be16(b) != 0x0101 || (static_cast<std::uint32_t>(be16(b + 4)) << 16 | be16(b + 6)) != kMagic)
        return false;
    std::memcpy(tx, b + 8, 12);
    return true;
}

bool mapped(const std::uint8_t *b, std::size_t n, std::uint32_t *ip_be, std::uint16_t *port) noexcept
{
    std::uint8_t tx[12];
    if (!response_tx(b, n, tx))
        return false;
    const std::size_t len = be16(b + 2);
    if (20 + len > n)
        return false;
    const std::uint8_t *body = b + 20;
    bool plain = false;
    std::uint32_t plain_ip = 0;
    std::uint16_t plain_port = 0;
    for (std::size_t i = 0; i + 4 <= len;)
    {
        const std::uint16_t t = be16(body + i), l = be16(body + i + 2);
        if (i + 4 + l > len)
            return false;
        const std::uint8_t *v = body + i + 4;
        if ((t == 0x0020 || t == 0x0001) && l >= 8 && v[1] == 0x01) // IPv4
        {
            std::uint16_t p = be16(v + 2);
            std::uint8_t a[4] = {v[4], v[5], v[6], v[7]};
            if (t == 0x0020)
            {
                p ^= static_cast<std::uint16_t>(kMagic >> 16);
                const std::uint8_t c[4] = {0x21, 0x12, 0xA4, 0x42};
                for (int k = 0; k < 4; ++k)
                    a[k] ^= c[k];
                std::memcpy(ip_be, a, 4);
                *port = p;
                return true;
            }
            plain = true;
            std::memcpy(&plain_ip, a, 4);
            plain_port = p;
        }
        i += 4 + ((l + 3u) & ~3u);
    }
    if (plain)
        *ip_be = plain_ip, *port = plain_port;
    return plain;
}
} // namespace stun

// ---- SDP --------------------------------------------------------------------------------------
namespace sdp
{
bool fingerprint_norm(const char *in, char *out, std::size_t cap) noexcept
{
    while (*in == ' ' || *in == '\t')
        ++in;
    // 32 pairs, 31 colons
    if (cap < 96)
        return false;
    std::size_t k = 0;
    for (int part = 0; part < 32; ++part)
    {
        if (!hex(in[0]) || !hex(in[1]))
            return false;
        out[k++] = static_cast<char>(in[0] >= 'a' ? in[0] - 32 : in[0]);
        out[k++] = static_cast<char>(in[1] >= 'a' ? in[1] - 32 : in[1]);
        in += 2;
        if (part < 31)
        {
            if (*in != ':')
                return false;
            out[k++] = ':';
            ++in;
        }
    }
    while (*in == ' ' || *in == '\t')
        ++in;
    out[k] = 0;
    return *in == 0;
}

bool fingerprint(const char *sdp, char *out, std::size_t cap) noexcept
{
    bool found = false;
    char one[100];
    for (const char *l = sdp; l && *l;)
    {
        const char *end = std::strpbrk(l, "\r\n");
        const std::size_t len = end ? static_cast<std::size_t>(end - l) : std::strlen(l);
        const char *s = l;
        while (s < l + len && (*s == ' ' || *s == '\t'))
            ++s;
        constexpr char kKey[] = "a=fingerprint:";
        if (static_cast<std::size_t>(l + len - s) > sizeof kKey - 1 && !std::strncmp(s, kKey, sizeof kKey - 1))
        {
            char line[200];
            const std::size_t n = static_cast<std::size_t>(l + len - s) - (sizeof kKey - 1);
            if (n >= sizeof line)
                return false;
            std::memcpy(line, s + sizeof kKey - 1, n);
            line[n] = 0;
            char *sp = std::strpbrk(line, " \t");
            if (!sp)
                return false;
            *sp = 0;
            if (strcasecmp(line, "sha-256") != 0)
                return false;
            if (!fingerprint_norm(sp + 1, one, sizeof one))
                return false;
            if (found && std::strcmp(out, one) != 0)
                return false;
            if (std::strlen(one) >= cap)
                return false;
            std::snprintf(out, cap, "%s", one);
            found = true;
        }
        l = end ? end + 1 : nullptr;
    }
    return found;
}

void first_mid(const char *sdp, char *out, std::size_t cap) noexcept
{
    const char *m = std::strstr(sdp, "a=mid:");
    if (!m)
    {
        std::snprintf(out, cap, "0");
        return;
    }
    m += 6;
    std::size_t n = std::strcspn(m, "\r\n \t");
    if (n >= cap)
        n = cap - 1;
    std::memcpy(out, m, n);
    out[n] = 0;
}

bool candidate_ok(const char *line) noexcept
{
    if (!line)
        return false;
    while (*line == ' ')
        ++line;
    if (!std::strncmp(line, "a=", 2))
        line += 2;
    if (std::strncmp(line, "candidate:", 10) != 0)
        return false;
    // candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> …
    char tok[6][64];
    int n = 0;
    for (const char *s = line + 10; *s && n < 6;)
    {
        while (*s == ' ')
            ++s;
        std::size_t len = std::strcspn(s, " \r\n");
        if (!len)
            break;
        if (len >= sizeof tok[0])
            return false;
        std::memcpy(tok[n], s, len);
        tok[n++][len] = 0;
        s += len;
    }
    if (n < 6 || strcasecmp(tok[2], "udp") != 0)
        return false;
    in_addr a{};
    return inet_pton(AF_INET, tok[4], &a) == 1; // an IPv4 address (not a .local name, not IPv6)
}
} // namespace sdp

int stun_servers(const char *hub_url, char (*out)[80], int cap) noexcept
{
    bool tls = false;
    char host[64], path[64];
    std::uint16_t port = 0;
    int n = 0;
    if (hub_url && split_ws_url(hub_url, &tls, host, sizeof host, &port, path, sizeof path) && n < cap)
        std::snprintf(out[n++], 80, "%s:3478", host);
    if (tls)
    {
        // The engine's defaults (join_net DEFAULT_STUN).
        static const char *const kPublic[] = {"stun.cloudflare.com:3478", "stun.l.google.com:19302"};
        for (const char *s : kPublic)
            if (n < cap)
                std::snprintf(out[n++], 80, "%s", s);
    }
    return n;
}

// ---- the channel ------------------------------------------------------------------------------
struct RtcChannel::Msg
{
    Msg *next;
    bool binary;
    std::size_t len;
    std::uint8_t data[1];
};

RtcChannel::RtcChannel(std::size_t msg_cap) noexcept : cap_{msg_cap}
{
    pthread_mutex_init(&mu_, nullptr);
    pthread_cond_init(&cv_, nullptr);
}

RtcChannel::~RtcChannel()
{
    close();
    free_queues();
    std::free(reasm_);
    pthread_cond_destroy(&cv_);
    pthread_mutex_destroy(&mu_);
}

bool RtcChannel::start(const char *const *stun_names, int n_stun) noexcept
{
    p_ = prtc_new(now_us(), "join");
    if (!p_)
    {
        err_ = "peer";
        return false;
    }
    // A socket on each IPv4 address (the engine's bridge does the same): each one's own address
    // is its host candidate, and STUN from it finds what the internet sees.
    std::uint32_t ips[kMaxSockets];
    int n_ips = 0;
#ifdef PLAY_TEST_LOOPBACK
    // play-cli's end-to-end tests: the engine under test offers loopback only (rtc.rs local_ips),
    // unless PLAY_RTC_REAL_IPS=1 (a computer standing in for the console across a real network).
    const bool loopback_only = !std::getenv("PLAY_RTC_REAL_IPS");
    if (loopback_only)
        ips[n_ips++] = htonl(INADDR_LOOPBACK);
#else
    constexpr bool loopback_only = false;
#endif
    // This console's address toward the internet: the one the system picks for a UDP socket
    // "connected" to a public address (nothing is sent). Not getifaddrs: the app's libc.prx does
    // not list it (tools/preflight.py), and the console has one network at a time anyway.
    if (!loopback_only)
    {
        const int fd = socket(AF_INET, SOCK_DGRAM, 0);
        if (fd >= 0)
        {
            sockaddr_in to{};
            to.sin_family = AF_INET;
            to.sin_port = htons(53);
            to.sin_addr.s_addr = htonl(0x01010101); // 1.1.1.1: any public address does
            sockaddr_in me{};
            socklen_t ml = sizeof me;
            if (connect(fd, reinterpret_cast<sockaddr *>(&to), sizeof to) == 0 &&
                getsockname(fd, reinterpret_cast<sockaddr *>(&me), &ml) == 0 && me.sin_addr.s_addr &&
                (ntohl(me.sin_addr.s_addr) >> 16) != (169u << 8 | 254))
                ips[n_ips++] = me.sin_addr.s_addr;
            ::close(fd);
        }
    }
    for (int k = 0; k < n_ips && n_socks_ < kMaxSockets; ++k)
    {
        const int fd = socket(AF_INET, SOCK_DGRAM, 0);
        if (fd < 0)
            continue;
        int rcv = kRcvBuf;
        setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &rcv, sizeof rcv);
        sockaddr_in a{};
        a.sin_family = AF_INET;
        a.sin_addr.s_addr = ips[k];
        socklen_t al = sizeof a;
        if (bind(fd, reinterpret_cast<sockaddr *>(&a), sizeof a) != 0 ||
            getsockname(fd, reinterpret_cast<sockaddr *>(&a), &al) != 0)
        {
            ::close(fd);
            continue;
        }
        Sock &s = socks_[n_socks_];
        s.fd = fd;
        s.ip_be = ips[k];
        s.port = ntohs(a.sin_port);
        if (prtc_add_local(p_, to_addr(s.ip_be, s.port), 0, to_addr(s.ip_be, s.port), nullptr, 0) < 0)
        {
            ::close(fd);
            s.fd = -1;
            continue;
        }
        ++n_socks_;
    }
    if (!n_socks_)
    {
        err_ = "no_socket";
        return false;
    }
    for (int k = 0; k < n_stun && n_stun_names_ < kMaxStun; ++k)
        if (stun_names && stun_names[k] && stun_names[k][0])
            std::snprintf(stun_names_[n_stun_names_++], sizeof stun_names_[0], "%s", stun_names[k]);
    run_ = true;
    if (start_thread(&thread_, entry, this) != 0)
    {
        run_ = false;
        err_ = "thread";
        return false;
    }
    thread_on_ = true;
    return true;
}

bool RtcChannel::offer(char *out, std::size_t cap) noexcept
{
    pthread_mutex_lock(&mu_);
    const int n = p_ && cap <= 0x7fffffff ? prtc_offer(p_, out, cap) : PRTC_ERR;
    pthread_mutex_unlock(&mu_);
    if (n < 0)
        err_ = "offer";
    return n >= 0;
}

bool RtcChannel::accept_answer(const char *sdp_text) noexcept
{
    pthread_mutex_lock(&mu_);
    const bool ok = p_ && prtc_accept_answer(p_, sdp_text) == PRTC_OK;
    next_timeout_us_ = 0; // checks start at once
    pthread_mutex_unlock(&mu_);
    if (!ok)
        err_ = "answer";
    return ok;
}

bool RtcChannel::add_remote(const char *line) noexcept
{
    pthread_mutex_lock(&mu_);
    const bool ok = p_ && prtc_add_remote(p_, line) == PRTC_OK;
    next_timeout_us_ = 0;
    pthread_mutex_unlock(&mu_);
    return ok;
}

bool RtcChannel::next_local(char *line, std::size_t cap) noexcept
{
    pthread_mutex_lock(&mu_);
    const bool have = local_read_ < n_local_;
    if (have)
        std::snprintf(line, cap, "%s", local_[local_read_++]);
    pthread_mutex_unlock(&mu_);
    return have;
}

RtcChannel::State RtcChannel::state() noexcept
{
    pthread_mutex_lock(&mu_);
    const State s = state_;
    pthread_mutex_unlock(&mu_);
    return s;
}

const char *RtcChannel::path() noexcept
{
    pthread_mutex_lock(&mu_);
    const std::uint32_t l = pair_remote_ ? pair_local_ : last_local_, r = pair_remote_ ? pair_remote_ : last_remote_;
    const bool lan = r && private_ip(l) && private_ip(r);
    pthread_mutex_unlock(&mu_);
    return lan ? "lan" : "internet";
}

const std::uint8_t *RtcChannel::data() const noexcept
{
    return cur_ ? cur_->data : nullptr;
}

void RtcChannel::fail(const char *why) noexcept
{
    if (state_ == State::connecting || state_ == State::open)
    {
        err_ = why;
        state_ = state_ == State::open ? State::closed : State::failed;
    }
    pthread_cond_broadcast(&cv_);
}

RtcChannel::Msg *RtcChannel::new_msg(bool binary, const std::uint8_t *d, std::size_t n) noexcept
{
    auto *m = static_cast<Msg *>(std::malloc(sizeof(Msg) + n));
    if (!m)
        return nullptr;
    m->next = nullptr;
    m->binary = binary;
    m->len = n;
    if (n)
        std::memcpy(m->data, d, n);
    return m;
}

void RtcChannel::push_in(bool binary, const std::uint8_t *d, std::size_t n) noexcept
{
    Msg *m = new_msg(binary, d, n);
    if (!m)
    {
        fail("memory");
        return;
    }
    (in_tail_ ? in_tail_->next : in_head_) = m;
    in_tail_ = m;
    in_bytes_ += n;
    pthread_cond_broadcast(&cv_);
}

bool RtcChannel::queue_out(bool binary, const std::uint8_t *d, std::size_t n, bool front) noexcept
{
    Msg *m = new_msg(binary, d, n);
    if (!m)
        return false;
    if (front)
    {
        m->next = out_head_;
        out_head_ = m;
        if (!out_tail_)
            out_tail_ = m;
    }
    else
    {
        (out_tail_ ? out_tail_->next : out_head_) = m;
        out_tail_ = m;
    }
    out_bytes_ += n;
    return true;
}

void RtcChannel::flush_out() noexcept
{
    while (out_head_ && state_ == State::open)
    {
        Msg *m = out_head_;
        const int r = prtc_send(p_, m->data, m->len, m->binary ? 1 : 0);
        if (r == PRTC_BUSY)
            break;
        if (r != PRTC_OK)
        {
            fail("send");
            break;
        }
        out_head_ = m->next;
        if (!out_head_)
            out_tail_ = nullptr;
        out_bytes_ -= m->len;
        std::free(m);
    }
}

void RtcChannel::on_data(bool binary, const std::uint8_t *d, std::size_t n) noexcept
{
    bytes_in_ += n;
    if (!binary)
    {
        push_in(false, d, n);
        return;
    }
    if (!n)
    {
        fail("framing");
        return;
    }
    switch (d[0])
    {
    case chunk::kLast:
    case chunk::kMore:
    {
        if (!reasm_skip_)
        {
            if (reasm_len_ + n - 1 > cap_)
            {
                // larger than the guest socket takes: skipped to its end, as the socket does
                reasm_skip_ = true;
                reasm_len_ = 0;
                err_ = "too_big";
            }
            else
            {
                auto *grown = static_cast<std::uint8_t *>(std::realloc(reasm_, reasm_len_ + n - 1 + 1));
                if (!grown)
                {
                    fail("memory");
                    return;
                }
                reasm_ = grown;
                std::memcpy(reasm_ + reasm_len_, d + 1, n - 1);
                reasm_len_ += n - 1;
            }
        }
        if (d[0] == chunk::kLast)
        {
            if (!reasm_skip_)
                push_in(true, reasm_, reasm_len_);
            reasm_skip_ = false;
            reasm_len_ = 0;
        }
        return;
    }
    case chunk::kPing:
    case chunk::kPong:
        if (n != 9)
        {
            fail("framing");
            return;
        }
        if (d[0] == chunk::kPing)
        {
            // at once, ahead of what waits: its round trip is the host's measure of this guest
            std::uint8_t pong[9];
            pong[0] = chunk::kPong;
            std::memcpy(pong + 1, d + 1, 8);
            queue_out(true, pong, sizeof pong, true);
            flush_out();
        }
        else if (ping_at_ && !std::memcmp(d + 1, ping_, 8))
        {
            const std::uint64_t ms = (now_us() - ping_at_) / 1000;
            rtt_ms_ = ms ? static_cast<int>(ms) : 1;
            ping_at_ = 0;
        }
        return;
    default:
        fail("framing");
    }
}

void RtcChannel::drain() noexcept
{
    if (!p_)
        return;
    for (int guard = 0; guard < 100000; ++guard)
    {
        prtc_event ev{};
        std::uint8_t *buf = pbuf_;
        std::uint8_t *big = nullptr;
        int r = prtc_poll(p_, &ev, pbuf_, sizeof pbuf_);
        if (r == PRTC_SMALL)
        {
            big = static_cast<std::uint8_t *>(std::malloc(ev.len));
            if (!big)
            {
                fail("memory");
                return;
            }
            buf = big;
            r = prtc_poll(p_, &ev, big, ev.len);
        }
        if (r != PRTC_OK)
        {
            std::free(big);
            fail("peer");
            next_timeout_us_ = now_us() + 100000;
            return;
        }
        switch (ev.kind)
        {
        case PRTC_EV_TIMEOUT:
            next_timeout_us_ = ev.at_us;
            std::free(big);
            return;
        case PRTC_EV_TRANSMIT:
            for (int k = 0; k < n_socks_; ++k)
                if (socks_[k].ip_be == ip_of(ev.src) && socks_[k].port == ev.src.port)
                {
                    sockaddr_in to{};
                    to.sin_family = AF_INET;
                    to.sin_addr.s_addr = ip_of(ev.dst);
                    to.sin_port = htons(ev.dst.port);
                    sendto(socks_[k].fd, buf, ev.len, 0, reinterpret_cast<sockaddr *>(&to), sizeof to);
                    break;
                }
            break;
        case PRTC_EV_OPEN:
            if (state_ == State::connecting)
            {
                state_ = State::open;
                // the open's ping: the round trip to the host's engine (it answers at once)
                std::uint8_t ping[9];
                ping[0] = chunk::kPing;
                random_bytes(ping_, sizeof ping_);
                std::memcpy(ping + 1, ping_, 8);
                ping_at_ = now_us();
                queue_out(true, ping, sizeof ping, true);
                flush_out();
                pthread_cond_broadcast(&cv_);
            }
            break;
        case PRTC_EV_DATA:
            on_data(ev.binary != 0, buf, ev.len);
            break;
        case PRTC_EV_CLOSED:
            fail("closed");
            break;
        case PRTC_EV_ICE:
            if (ev.ice == 4)
                disconnected_at_ = disconnected_at_ ? disconnected_at_ : now_us();
            else
                disconnected_at_ = 0;
            break;
        case PRTC_EV_PAIR:
            pair_local_ = ip_of(ev.src);
            pair_remote_ = ip_of(ev.dst);
            break;
        default:
            break;
        }
        std::free(big);
    }
}

void RtcChannel::on_datagram(int sock, std::uint32_t from_ip, std::uint16_t from_port, const std::uint8_t *d,
                             std::size_t n) noexcept
{
    std::uint8_t tx[12];
    if (stun::response_tx(d, n, tx))
    {
        for (int k = 0; k < n_stun_; ++k)
        {
            StunAsk &a = stun_[k];
            if (a.done || std::memcmp(a.tx, tx, 12) != 0)
                continue;
            a.done = true;
            std::uint32_t ip = 0;
            std::uint16_t port = 0;
            const Sock &s = socks_[a.sock];
            if (!stun::mapped(d, n, &ip, &port) || (ip == s.ip_be && port == s.port))
                return; // no NAT in between: the host candidate says it already
            for (int j = 0; j < n_stun_; ++j)
                if (j != k && stun_[j].done && stun_[j].sock == a.sock && stun_[j].ip_be == ip && stun_[j].port == port)
                    return; // another server saw the same
            char line[160];
            if (prtc_add_local(p_, to_addr(ip, port), 1, to_addr(s.ip_be, s.port), line, sizeof line) > 0 &&
                n_local_ < 8)
                std::snprintf(local_[n_local_++], sizeof local_[0], "%s", line);
            // the address seen, kept on the ask (another server's same answer is not added twice)
            a.ip_be = ip;
            a.port = port;
            return;
        }
    }
    // DTLS records (and SCTP in them) come over the pair in use only: the way until ICE names it
    if (n && d[0] >= 20 && d[0] <= 63 && !pair_remote_)
        last_local_ = socks_[sock].ip_be, last_remote_ = from_ip;
    if (p_)
        prtc_input(p_, now_us(), to_addr(from_ip, from_port), to_addr(socks_[sock].ip_be, socks_[sock].port), d, n);
}

void RtcChannel::stun_tick(std::uint64_t now) noexcept
{
    for (int k = 0; k < n_stun_; ++k)
    {
        StunAsk &a = stun_[k];
        if (a.done || a.sent > 3 || now < a.next_us)
            continue;
        if (a.sent == 3)
        {
            a.sent = 4; // given up
            continue;
        }
        std::uint8_t req[20];
        stun::request(req, a.tx);
        sockaddr_in to{};
        to.sin_family = AF_INET;
        to.sin_addr.s_addr = a.ip_be;
        to.sin_port = htons(a.port);
        sendto(socks_[a.sock].fd, req, sizeof req, 0, reinterpret_cast<sockaddr *>(&to), sizeof to);
        a.next_us = now + kStunRetryUs[a.sent];
        ++a.sent;
    }
}

void *RtcChannel::entry(void *self) noexcept
{
    static_cast<RtcChannel *>(self)->run();
    return nullptr;
}

void RtcChannel::run() noexcept
{
    // The STUN servers, looked up here (a name can take seconds): one request per socket each.
    for (int k = 0; k < n_stun_names_ && run_.load(); ++k)
    {
        char host[80];
        std::snprintf(host, sizeof host, "%s", stun_names_[k]);
        char *colon = std::strrchr(host, ':');
        if (!colon)
            continue;
        *colon = 0;
        const int port = std::atoi(colon + 1);
        std::uint32_t ip = 0;
        if (port <= 0 || port > 65535 || !resolve_name(host, &ip))
            continue;
        pthread_mutex_lock(&mu_);
        for (int s = 0; s < n_socks_ && n_stun_ < kMaxSockets * kMaxStun; ++s)
        {
            // a loopback socket reaches no server on the internet, and the other way round
            if ((ntohl(socks_[s].ip_be) >> 24 == 127) != (ntohl(ip) >> 24 == 127))
                continue;
            StunAsk &a = stun_[n_stun_++];
            random_bytes(a.tx, sizeof a.tx);
            a.sock = s;
            a.ip_be = ip;
            a.port = static_cast<std::uint16_t>(port);
            a.sent = 0;
            a.next_us = 0;
            a.done = false;
        }
        pthread_mutex_unlock(&mu_);
    }
    std::uint8_t dg[2048];
    while (run_.load())
    {
        std::uint64_t now = now_us();
        pthread_mutex_lock(&mu_);
        std::uint64_t wait_us = next_timeout_us_ > now ? next_timeout_us_ - now : 0;
        if (wait_us > 20000)
            wait_us = 20000;
        // the reader is behind: the sockets wait (the host's channel fills, its session skips us)
        const bool paused = in_bytes_ > kInHighWater;
        const int n = n_socks_;
        pthread_mutex_unlock(&mu_);
        pollfd fds[kMaxSockets];
        for (int k = 0; k < n; ++k)
            fds[k] = pollfd{socks_[k].fd, static_cast<short>(paused ? 0 : POLLIN), 0};
        const int pr = poll(fds, static_cast<nfds_t>(n), static_cast<int>((wait_us + 999) / 1000));
        if (pr > 0)
        {
            for (int k = 0; k < n; ++k)
            {
                if (!(fds[k].revents & POLLIN))
                    continue;
                // everything waiting on this socket (a few hundred datagrams at most per round)
                for (int i = 0; i < 256; ++i)
                {
                    if (i)
                    {
                        pollfd one{socks_[k].fd, POLLIN, 0};
                        if (poll(&one, 1, 0) <= 0)
                            break;
                    }
                    sockaddr_in from{};
                    socklen_t fl = sizeof from;
                    const long got = recvfrom(socks_[k].fd, dg, sizeof dg, 0, reinterpret_cast<sockaddr *>(&from), &fl);
                    if (got <= 0)
                        break;
                    pthread_mutex_lock(&mu_);
                    on_datagram(k, from.sin_addr.s_addr, ntohs(from.sin_port), dg, static_cast<std::size_t>(got));
                    pthread_mutex_unlock(&mu_);
                }
            }
        }
        now = now_us();
        pthread_mutex_lock(&mu_);
        if (p_ && (state_ == State::connecting || state_ == State::open))
        {
            if (now >= next_timeout_us_ && prtc_timeout(p_, now) != PRTC_OK)
                fail("peer");
            stun_tick(now);
            flush_out();
            drain();
            if (!prtc_alive(p_))
                fail("ended");
            else if (disconnected_at_ && now - disconnected_at_ > kDisconnectedUs)
                fail("lost");
        }
        pthread_mutex_unlock(&mu_);
    }
}

bool RtcChannel::send(ws::Op op, const void *data, std::size_t len) noexcept
{
    if (op == ws::kPing || op == ws::kPong)
        return true; // the channel has its own (chunk::kPing), answered by the engine
    if (op == ws::kClose)
    {
        close();
        return true;
    }
    const auto *d = static_cast<const std::uint8_t *>(data);
    pthread_mutex_lock(&mu_);
    bool ok = state_ == State::open;
    if (ok && op == ws::kText)
        ok = out_bytes_ + len <= kOutMax && queue_out(false, d, len, false);
    else if (ok)
    {
        const std::size_t parts = chunk::pieces(len);
        ok = out_bytes_ + len + parts <= kOutMax;
        std::uint8_t piece[chunk::kMax];
        for (std::size_t i = 0; ok && i < parts; ++i)
        {
            const std::size_t at = i * (chunk::kMax - 1);
            const std::size_t n = len - at < chunk::kMax - 1 ? len - at : chunk::kMax - 1;
            piece[0] = i + 1 == parts ? chunk::kLast : chunk::kMore;
            if (n)
                std::memcpy(piece + 1, d + at, n);
            ok = queue_out(true, piece, n + 1, false);
        }
    }
    if (ok)
    {
        flush_out();
        drain();
    }
    pthread_mutex_unlock(&mu_);
    return ok;
}

RtcChannel::Got RtcChannel::next(unsigned timeout_ms) noexcept
{
    std::free(cur_);
    cur_ = nullptr;
    cur_len_ = 0;
    const std::uint64_t until = realtime_us() + timeout_ms * 1000ull;
    timespec ts{};
    ts.tv_sec = static_cast<time_t>(until / 1000000);
    ts.tv_nsec = static_cast<long>(until % 1000000) * 1000;
    pthread_mutex_lock(&mu_);
    while (!in_head_ && (state_ == State::connecting || state_ == State::open))
    {
        if (pthread_cond_timedwait(&cv_, &mu_, &ts) != 0 && realtime_us() >= until)
            break;
    }
    Msg *m = in_head_;
    if (m)
    {
        in_head_ = m->next;
        if (!in_head_)
            in_tail_ = nullptr;
        in_bytes_ -= m->len;
    }
    const bool gone = !m && state_ != State::connecting && state_ != State::open;
    pthread_mutex_unlock(&mu_);
    if (!m)
        return gone ? Got::closed : Got::timeout;
    cur_ = m;
    cur_len_ = m->len;
    cur_op_ = m->binary ? ws::kBinary : ws::kText;
    return Got::message;
}

void RtcChannel::close() noexcept
{
    if (thread_on_)
    {
        pthread_mutex_lock(&mu_);
        if (p_ && (state_ == State::connecting || state_ == State::open))
        {
            prtc_close(p_);
            drain(); // the shutdown goes out now
            state_ = State::closed;
            if (!err_[0])
                err_ = "closed";
        }
        pthread_cond_broadcast(&cv_);
        pthread_mutex_unlock(&mu_);
        run_ = false;
        pthread_join(thread_, nullptr);
        thread_on_ = false;
    }
    pthread_mutex_lock(&mu_);
    if (state_ == State::connecting || state_ == State::open)
        state_ = State::closed;
    for (int k = 0; k < n_socks_; ++k)
        if (socks_[k].fd >= 0)
            ::close(socks_[k].fd), socks_[k].fd = -1;
    n_socks_ = 0;
    if (p_)
        prtc_free(p_), p_ = nullptr;
    pthread_cond_broadcast(&cv_);
    pthread_mutex_unlock(&mu_);
}

void RtcChannel::free_queues() noexcept
{
    Msg *heads[2] = {in_head_, out_head_};
    for (Msg *q : heads)
        while (q)
        {
            Msg *n = q->next;
            std::free(q);
            q = n;
        }
    in_head_ = in_tail_ = out_head_ = out_tail_ = nullptr;
    in_bytes_ = out_bytes_ = 0;
    std::free(cur_);
    cur_ = nullptr;
}
} // namespace play::net
