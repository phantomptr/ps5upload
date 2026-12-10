/* The console journal: one ordered feed of what happens on this PS5, for every surface (cross-surface
 * sync, R2). The engine holds one long-poll per console and fans it out to its clients (SSE kind
 * "console"); Minion long-polls it through /api/events. It replaces polling, it adds none.
 *
 * A ring of CEV_RING events, each with a sequence number that only rises. Sequence numbers start
 * from the wall clock at helper start (like the mesh's revisions), and every reply carries the
 * helper's `boot` id: a client whose `since` is from another boot, or older than the ring holds,
 * gets gap:true and must re-read its snapshots (console tasks, leases, library, installed titles).
 *
 * ---- the management method (events, AVA1 method 210, MgmtText JSON) ----
 *
 *   {"since":N,"wait_ms":0..20000,"kinds":["lease.","task."],"boot":B}
 *     -> {"ok":true,"boot":B,"seq":S,"gap":bool,"events":[E...]}
 *
 *   since 0: no events, only the current seq and boot (where to start).
 *   wait_ms: when nothing newer than `since` is there, wait up to that long for one. At most
 *   CEV_WAITERS_MAX calls wait at once (the RPC workers and the page's web workers are shared);
 *   past that the call answers at once, as with wait_ms 0.
 *   kinds: prefixes; an event matches when its kind starts with one. Absent: every kind.
 *   gap: events between `since` and the first one returned were dropped (the ring moved past them,
 *   or `boot` differs): re-read the snapshots, then go on from `seq`.
 *
 *   E = {"seq":N,"at":<wall ms>,"kind":"<kind>","data":{...}}
 *
 * ---- kinds and their data (snake_case; the engine's ConsoleEvent mirrors them) ----
 *
 *   task.started    {"id","kind","name","surface","device"}   id: AVA1 job hex, smb:<id>, queue:<n>
 *   task.progress   {"id","bytes_done","bytes_total","files_done","files_total"}  at most 1/s per task
 *   task.ended      {"id","state"}                state: done | failed | cancelled | gone
 *   queue.changed   {}                            Minion's queue: re-read /api/queue or console tasks
 *   lease.taken     {"id","key","mode","surface","device","label","implicit"}
 *   lease.released  {"id","key"}
 *   lease.expired   {"id","key"}
 *   library.changed {"source","paths":[...],"rev"}  source: "console" or a saved share's id
 *   titles.changed  {"title_id","what","rev"}     what: installed | uninstalled | registered |
 *                                                 unregistered | hidden; rev: titles_rev below
 *   install.started {"title_id","name","surface","device"}
 *   install.ended   {"title_id","ok"}
 *   helper.stopping {}
 *   power.woke      {"rest_s","sure","wakes"}    the console woke from rest (power_phase.h); sure:
 *                                                false when no sign of rest came first (the clock
 *                                                may only have been set forward)
 *
 * Progress events are coalesced: a task's newest progress replaces its older one still in the
 * ring, so a busy upload cannot push the other events out.
 *
 * Thread safety: one mutex (a leaf, like the lease table's); cev_emit never blocks on I/O. */
#ifndef PS5UPLOAD_CONSOLE_EVENTS_H
#define PS5UPLOAD_CONSOLE_EVENTS_H

#include <stddef.h>
#include <stdint.h>

#define CEV_RING 256
#define CEV_DATA_MAX 480        /* one event's data object */
#define CEV_KIND_MAX 24
#define CEV_WAIT_MAX_MS 20000u
#define CEV_WAITERS_MAX 4
#define CEV_REPLY_MAX (CEV_RING * (CEV_DATA_MAX + 96u) + 128u)

/* Starts the journal: seq from `seq_base` (the helper passes wall ms), `boot` the helper's id. */
void cev_reset(uint64_t seq_base, uint64_t boot);

/* Adds an event. `data` is a JSON object body without braces ("\"id\":\"..\",\"state\":\"done\""),
 * or "" / NULL. Wakes waiters. task.progress for an id already in the ring replaces it. */
void cev_emit(const char *kind, const char *data);

/* The newest sequence number (0: none yet since start). */
uint64_t cev_seq(void);
uint64_t cev_boot(void);

/* Called by a waiting cev_since about once a second while it waits (the helper refreshes the
 * implicit leases and observes its jobs there, so events about them appear). Runs with the
 * journal's mutex released. NULL: none. */
void cev_set_tick(void (*tick)(void));

/* The events after `since` matching `kinds` (prefixes, kn of them; kn 0: all), waiting up to
 * wait_ms for one. The reply JSON into out; its length, or -1 when even an empty reply does not
 * fit. `boot`: the client's (0: unknown). */
int cev_since(uint64_t since, uint64_t boot, uint32_t wait_ms, const char *const *kinds, int kn,
              char *out, size_t cap);

/* The management method's JSON body -> reply (parses since, boot, wait_ms, kinds). */
int cev_call(const char *body, size_t n, char *out, size_t cap);

/* Installed titles changed: rises with every titles.changed event (the apps re-read their
 * installed list only when it moves). */
uint64_t cev_titles_rev(void);
/* Emits titles.changed for title_id with `what`, and bumps titles_rev. */
void cev_titles_changed(const char *title_id, const char *what);
/* Called (outside the journal's mutex) by every cev_titles_changed: the page's own titles_rev
 * (console_tasks.h ctasks_titles_changed) moves with the journal's. Set once at start; NULL: none. */
void cev_set_titles_hook(void (*fn)(void));

#endif
