// PS5Upload Play - PS4 port (docs/PS4_SPIKE.md): direct memory, as src/ps5/mem.cpp.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "../app/log.hpp"
#include "sys4.hpp"

namespace play::ps4
{
bool mem_direct(Mem &m, std::size_t len, std::size_t align, int type, int prot) noexcept
{
    if (align < k16K)
        align = k16K;
    m.len = round_up(len, k16K);
    int rc = sceKernelAllocateDirectMemory(0, static_cast<std::int64_t>(sceKernelGetDirectMemorySize()), m.len,
                                           align, type, &m.phys);
    if (rc != 0)
    {
        log("memory: direct %zu KiB type %d: allocate %#x", m.len >> 10, type, rc);
        m = {};
        return false;
    }
    rc = sceKernelMapDirectMemory(&m.addr, m.len, prot, 0, m.phys, align);
    if (rc != 0)
    {
        log("memory: direct %zu KiB type %d: map %#x", m.len >> 10, type, rc);
        sceKernelReleaseDirectMemory(m.phys, m.len);
        m = {};
        return false;
    }
    return true;
}

void gpu_done() noexcept
{
    static unsigned said;
    const int rc = sceGnmSubmitDone();
    if (said < 3 && (said == 0 || rc != 0))
        ++said, log("gpu: submit done %#x", rc);
}

void mem_free(Mem &m) noexcept
{
    if (m.addr && m.phys >= 0)
    {
        const int u = sceKernelMunmap(m.addr, m.len);
        const int r = sceKernelReleaseDirectMemory(m.phys, m.len);
        if (u != 0 || r != 0)
            log("memory: free %zu KiB: unmap %#x, release %#x", m.len >> 10, u, r);
    }
    m = {};
}
} // namespace play::ps4
