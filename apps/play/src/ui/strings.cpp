// PS5Upload Play - the strings table.
// SPDX-License-Identifier: GPL-3.0-or-later
#include "strings.hpp"

#include "i18n.hpp"

#ifdef PLAY_PS4
#include <cstdlib>
#include <cstring>
#endif

namespace play::ui
{
namespace
{
const char *const kEnglish[] = {
#define PLAY_STR_TEXT(id, text) text,
    PLAY_STRINGS(PLAY_STR_TEXT)
#undef PLAY_STR_TEXT
};
static_assert(sizeof kEnglish / sizeof kEnglish[0] == static_cast<int>(S::count_));

#ifdef PLAY_PS4
// The strings that name the console the app runs on say PS4 there, in every language: "PS5" becomes
// "PS4" (never "PS5Upload"). The friend's console stays a PS5. Kept per source text, so a language
// change rebuilds them.
bool names_this_console(S id) noexcept
{
    switch (id)
    {
    case S::home_host:
    // not phone_text: it names the phone page's "Play on my PS5" button, which stays as it is
    case S::phone_offline:
    case S::inv_unreachable:
    case S::pick_title_host:
    case S::fail_unreachable:
    case S::fail_rtc_direct:
    case S::fail_rtc_hub:
    case S::fail_rtc_other:
    case S::play_codec_hevc:
    case S::host_pair_title:
    case S::host_auth_dropped:
    case S::host_grant_failed:
    case S::host_address_hidden:
    case S::host_helper_on:
    case S::host_rp_on_here:
    case S::host_rp_off_here:
    case S::host_rp_user_here:
    case S::host_rp_account:
    case S::host_rp_pin_paired:
    case S::host_asks_ps5:
    case S::host_sw_awake:
    case S::host_wake_note:
    case S::lang_auto:
    case S::forget_all_q:
    case S::home_host_auto:
    case S::home_pair_sub:
    case S::card_no_ps5:
    case S::rooms_no_ps5:
    case S::flt_close_sub:
    case S::released_note:
    case S::tab_ps5:
    case S::src_group:
    case S::terms_3:
    case S::wel_1:
    case S::seats_title:
    case S::hs_same_user:
    case S::hs_same_user_none:
    case S::hs_err_not_paired:
    case S::hs_err_busy_user:
    case S::hs_err_in_use:
    case S::hs_err_rp_off:
    case S::hs_err_anywhere:
    case S::why_friend:
        return true;
    default:
        return false;
    }
}
const char *as_ps4(int i, const char *src) noexcept
{
    static const char *from[static_cast<int>(S::count_)];
    static char *made[static_cast<int>(S::count_)];
    if (from[i] == src && made[i])
        return made[i];
    const std::size_t n = std::strlen(src);
    char *t = static_cast<char *>(std::malloc(n + 1));
    if (!t)
        return src;
    std::memcpy(t, src, n + 1);
    for (char *p = t; (p = std::strstr(p, "PS5")) != nullptr; p += 3)
        if (std::strncmp(p + 3, "Upload", 6) != 0)
            p[2] = '4';
    std::free(made[i]);
    made[i] = t;
    from[i] = src;
    return t;
}
#endif
} // namespace

const char *tr(S id) noexcept
{
    const int i = static_cast<int>(id);
    if (i < 0 || i >= static_cast<int>(S::count_))
        return "";
    const char *t = i18n::text(i);
    if (!t)
        t = kEnglish[i];
#ifdef PLAY_PS4
    if (names_this_console(id))
        return as_ps4(i, t);
#endif
    return t;
}
} // namespace play::ui
