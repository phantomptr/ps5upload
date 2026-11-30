// PS5Upload Play - the app's own WebRTC data channel (docs/ROUTES.md "Internet, from this PS5"):
// how it joins a Play Room over the internet with no PS5Upload at its home. The peer is str0m
// (the engine's WebRTC library) built into the app as a static library (rtc/, ps5rtc.h); this side
// owns its UDP sockets, its clock and its thread, finds its outside address with STUN, and gives
// the guest the same messages the guest socket (/api/join/ws) would: text whole, binary put back
// together from the channel's pieces (the engine's join_net/chunk.rs framing), the host's pings
// answered at once. No relay: what can't be crossed directly fails, and the join falls back.
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include "../core/ws.hpp"

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <pthread.h>

struct prtc;

namespace play::net
{
// The data channel's framing for binary messages (engine join_net/chunk.rs; the guest page too).
namespace chunk
{
constexpr std::size_t kMax = 16 * 1024; // the largest data-channel message, header included
constexpr std::uint8_t kLast = 0x00, kMore = 0x01, kPing = 0x02, kPong = 0x03;
// How many pieces `len` bytes take (at least one).
inline std::size_t pieces(std::size_t len) noexcept
{
    const std::size_t room = kMax - 1;
    return len ? (len + room - 1) / room : 1;
}
} // namespace chunk

// A STUN binding request (RFC 8489) and the address its answer carries: this socket as the
// internet sees it (engine join_net/stun.rs). Only what a server-reflexive candidate needs.
namespace stun
{
void request(std::uint8_t out[20], const std::uint8_t tx[12]) noexcept;
// A binding success answer: its transaction id.
bool response_tx(const std::uint8_t *b, std::size_t n, std::uint8_t tx[12]) noexcept;
// Its mapped IPv4 address (XOR-MAPPED-ADDRESS, else MAPPED-ADDRESS); ip in network order.
bool mapped(const std::uint8_t *b, std::size_t n, std::uint32_t *ip_be, std::uint16_t *port) noexcept;
} // namespace stun

// SDP and candidate helpers (the engine's bridge.rs does the same checks).
namespace sdp
{
// A SHA-256 fingerprint ("AB:CD:…", 32 bytes in hex) in upper case; false when it is not one.
bool fingerprint_norm(const char *in, char *out, std::size_t cap) noexcept;
// The one SHA-256 fingerprint an SDP carries; false when it has none, two that differ, or
// another hash's.
bool fingerprint(const char *sdp, char *out, std::size_t cap) noexcept;
// The `a=mid:` of its first section ("0" when none).
void first_mid(const char *sdp, char *out, std::size_t cap) noexcept;
// A remote candidate the app takes: UDP, IPv4, no mDNS name. `a=` is allowed in front.
bool candidate_ok(const char *line) noexcept;
} // namespace sdp

class RtcChannel
{
  public:
    // msg_cap: the largest whole message taken from the host (a keyframe fits; the guest socket's
    // buffer). Larger ones are skipped, as the guest socket does.
    explicit RtcChannel(std::size_t msg_cap) noexcept;
    ~RtcChannel();
    RtcChannel(const RtcChannel &) = delete;
    RtcChannel &operator=(const RtcChannel &) = delete;

    // A socket on each of this console's IPv4 addresses, the peer, and the thread that moves its
    // datagrams. stun: "host:port" servers asked for the outside address (looked up on the
    // thread). False: no socket or no peer (error()).
    bool start(const char *const *stun, int n_stun) noexcept;
    // The offer (one reliable, ordered channel labelled "join"): its SDP into out (terminated).
    bool offer(char *out, std::size_t cap) noexcept;
    // The host's answer, after the caller checked its certificate (sdp::fingerprint).
    bool accept_answer(const char *sdp) noexcept;
    // A candidate the host trickled (checked with sdp::candidate_ok first).
    bool add_remote(const char *line) noexcept;
    // An address found since the last call (STUN): its candidate line, to trickle. False: none.
    bool next_local(char *line, std::size_t cap) noexcept;

    enum class State
    {
        connecting,
        open,   // the channel is open: messages go both ways
        failed, // ICE or DTLS gave up, or an error (error())
        closed, // the host closed it, the path was lost, or close()
    };
    State state() noexcept;
    // The round trip measured right after the open (-1: no answer within a second).
    int rtt_ms() const noexcept
    {
        return rtt_ms_.load();
    }
    // The way the pair goes: "lan" (both ends on private addresses) or "internet".
    const char *path() noexcept;

    // The guest socket's interface (net::WsClient takes one over: WsClient::attach).
    bool send(ws::Op op, const void *data, std::size_t len) noexcept; // any thread
    enum class Got
    {
        message,
        timeout,
        closed,
    };
    Got next(unsigned timeout_ms) noexcept; // one reader thread
    ws::Op op() const noexcept
    {
        return cur_op_;
    }
    const std::uint8_t *data() const noexcept;
    std::size_t size() const noexcept
    {
        return cur_len_;
    }
    std::uint64_t bytes_in() const noexcept
    {
        return bytes_in_.load();
    }
    const char *error() const noexcept
    {
        return err_;
    }
    // Ends the connection (SCTP shutdown and DTLS close sent) and stops the thread. Idempotent.
    void close() noexcept;

    // Limits (bytes): whole messages waiting for the reader past which the sockets are not read
    // (the host's channel then fills, and its session skips this guest to the next keyframe, as it
    // does for a slow guest socket); messages for the host the channel has not taken yet, past
    // which a send fails.
    static constexpr std::size_t kInHighWater = 8u << 20;
    static constexpr std::size_t kOutMax = 256u << 10;
    // ICE disconnected this long: the path is lost.
    static constexpr std::uint64_t kDisconnectedUs = 10000000;
    static constexpr int kMaxSockets = 4;
    static constexpr int kMaxStun = 4;

  private:
    struct Msg;
    static Msg *new_msg(bool binary, const std::uint8_t *d, std::size_t n) noexcept;
    static void *entry(void *self) noexcept;
    void run() noexcept;
    void drain() noexcept; // under mu_: the peer's output until it waits
    void on_data(bool binary, const std::uint8_t *d, std::size_t n) noexcept;
    void push_in(bool binary, const std::uint8_t *d, std::size_t n) noexcept;
    bool queue_out(bool binary, const std::uint8_t *d, std::size_t n, bool front) noexcept;
    void flush_out() noexcept;
    void on_datagram(int sock, std::uint32_t from_ip, std::uint16_t from_port, const std::uint8_t *d,
                     std::size_t n) noexcept;
    void stun_tick(std::uint64_t now) noexcept;
    void fail(const char *why) noexcept;
    void free_queues() noexcept;

    ::prtc *p_ = nullptr;
    pthread_mutex_t mu_;
    pthread_cond_t cv_;
    pthread_t thread_{};
    bool thread_on_ = false;
    std::atomic<bool> run_{false};
    std::size_t cap_;
    struct Sock
    {
        int fd = -1;
        std::uint32_t ip_be = 0;
        std::uint16_t port = 0;
    } socks_[kMaxSockets];
    int n_socks_ = 0;
    // STUN: the servers (looked up on the thread), a request per socket and server
    char stun_names_[kMaxStun][80] = {};
    int n_stun_names_ = 0;
    struct StunAsk
    {
        std::uint8_t tx[12];
        int sock;
        std::uint32_t ip_be;
        std::uint16_t port;
        int sent;
        std::uint64_t next_us;
        bool done;
    } stun_[kMaxSockets * kMaxStun];
    int n_stun_ = 0;
    // local candidates found after the offer, for the trickle
    char local_[8][160] = {};
    int n_local_ = 0, local_read_ = 0;
    // whole messages from the host, oldest first; the one handed out last
    Msg *in_head_ = nullptr, *in_tail_ = nullptr;
    std::size_t in_bytes_ = 0;
    Msg *cur_ = nullptr;
    ws::Op cur_op_ = ws::kText;
    std::size_t cur_len_ = 0;
    // a binary message being put together
    std::uint8_t *reasm_ = nullptr;
    std::size_t reasm_len_ = 0;
    bool reasm_skip_ = false;
    // pieces for the host the channel has not taken
    Msg *out_head_ = nullptr, *out_tail_ = nullptr;
    std::size_t out_bytes_ = 0;
    State state_ = State::connecting;
    const char *err_ = "";
    std::uint64_t next_timeout_us_ = 0;
    std::uint64_t disconnected_at_ = 0;
    std::atomic<std::uint64_t> bytes_in_{0};
    std::atomic<int> rtt_ms_{-1};
    std::uint8_t ping_[8] = {};
    std::uint64_t ping_at_ = 0;
    std::uint32_t pair_local_ = 0, pair_remote_ = 0, last_local_ = 0, last_remote_ = 0;
    std::uint8_t pbuf_[20 * 1024];
};

// The hub's STUN and two public ones, for `hub_url` (its host on :3478; ws:// test hubs get none of
// the public ones). Writes up to `cap` "host:port" names; returns how many.
int stun_servers(const char *hub_url, char (*out)[80], int cap) noexcept;
} // namespace play::net
