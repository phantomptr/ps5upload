/* Minimal declarations used by the standalone GPU helper. Its output is the payload socket. */
#pragma once

extern int g_enable_logging;
extern char g_log_path[512];
int write_log(const char *path, const char *fmt, ...);
