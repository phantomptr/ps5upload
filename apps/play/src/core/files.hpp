// PS5Upload Play - writing the app's small files (settings, remembered hosts, the resume token).
// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <cstddef>

namespace play::files
{
// For a file with a pairing token, a friend pass, an invite key or a resume token: the app's
// user only. The app's folder itself stays open (the helper removes it on uninstall), so a
// secret is kept by its file's own mode.
constexpr unsigned kPrivate = 0600;
constexpr unsigned kShared = 0644;

// Writes the whole of `data` to `path`: into a temp file of this call's own (never one another
// thread or another program made, and never through a link left in its place), made with `mode`
// (never wider), then renamed over `path`. False: `path` is as it was.
bool write_atomic(const char *path, const void *data, std::size_t len, unsigned mode) noexcept;

// Gives a file that already exists `mode` (a file written by an older version). A missing file,
// or one that is not a plain file, is left alone.
void set_mode(const char *path, unsigned mode) noexcept;
} // namespace play::files
