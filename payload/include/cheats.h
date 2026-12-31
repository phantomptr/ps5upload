#ifndef PS5UPLOAD_CHEATS_H
#define PS5UPLOAD_CHEATS_H

#include <stddef.h>
#include <stdint.h>

/*
 * Cheat engine — applies byte-stream memory patches to running games.
 *
 * Supports three file formats (JSON, SHN-XML, MC4-encrypted-XML) stored
 * under /data/ps5upload/cheats/{json,shn,mc4}/. Each file is named
 * <TITLEID>_* and contains one or more "mods" with memory entries
 * (offset + on/off hex byte patterns).
 *
 * The engine uses ptrace (PT_ATTACH + PT_IO) to write bytes into the
 * game process, with kernel mprotect to temporarily flip execute-only
 * pages to RWX for the write, then restore.
 *
 * A background watcher thread (3s poll) applies "patches" (always-on
 * cheats from /data/ps5upload/patches/) and the switched-on cheats to the
 * running game once its code is loaded, re-reads them and puts back what the
 * game undid (cheats_session.h, #627). cheats_list_mods reports what happened
 * to each one in the running game ("applied").
 */

/* Initialize the cheat engine: create directories, start watcher thread. */
void cheats_init(void);

/* ── Engine master flag ──────────────────────────────────────────── */

void cheats_engine_set_enabled(int on);
int cheats_engine_enabled(void);

/* Allow cheats that change the game's program code (firmware 14.00 and later, #1389): kept on the
 * console, off until the user turns it on. 0, or -1 with err: an older firmware has no such
 * setting, or it could not be saved (then it is off). */
int cheats_code_set(int on, char *err, size_t err_cap);

/* ── JSON builders (fill buf, return 0 on success) ───────────────── */

/* List all titles that have cheat files, plus running-game info. */
int cheats_list_titles(char *buf, size_t cap, size_t *written);

/* List all mods for a title (union across all format files). */
int cheats_list_mods(const char *title_id, char *buf, size_t cap,
                     size_t *written);

/* Toggle a mod by flat index. turn_on=1 to enable, 0 to disable.
 * Returns 0 on success, -1 on error (err_out gets a diagnostic). */
int cheats_toggle(const char *title_id, int mod_index, int turn_on,
                  char *err, size_t err_cap);

/* Delete all cheat files for a title. Returns 0 on success. */
int cheats_delete(const char *title_id, char *err, size_t err_cap);

/* Delete one of a title's cheat files (#1453): `name` is a file name from cheats_list_mods' "files",
 * looked up in the list the helper makes itself. The other files' switches keep their cheats; when
 * they could not be saved they are off and *switches_cleared is 1.
 * NULL when done, else why not (nothing changed): "bad_request", "no_such_file", "not_ours" (another
 * tool's folder), "cheats_on" (its cheats are on in the running game), "io_error". */
const char *cheats_delete_file(const char *title_id, const char *name, int *switches_cleared);

/* Force re-apply of patches + enabled cheats for the running game. */
int cheats_reload(char *err, size_t err_cap);

/* Engine status JSON: {"enabled":bool,"patches_last":N,"patches_total":N,
 *   "game_running":bool,"game_title_id":"...","game_pid":N,"held":bool}, and on firmware 14.00 and
 *   later also "code_cheats":bool (cheats_code_set). */
int cheats_status_json(char *buf, size_t cap, size_t *written);

#endif /* PS5UPLOAD_CHEATS_H */
