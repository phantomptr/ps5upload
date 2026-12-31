#ifndef PS5UPLOAD_ACTIVITY_H
#define PS5UPLOAD_ACTIVITY_H

#include <stddef.h>
#include <stdint.h>

void activity_init(void);

/* Persist tracked play time now (called on orderly shutdown). */
void activity_flush(void);

/* Discard all recorded play time. Returns titles removed. */
int activity_reset(void);

int activity_get_json(char *buf, size_t cap, size_t *written);

/* What the console's own databases say, read-only, as JSON into `buf`: `query` is
 * "recently_played", "play_time", or "play_sessions" with its cursor ("play_sessions:<before>",
 * "play_sessions:<before>:<limit>"; see activity.c). Any other name answers
 * {"rows":[],"source":"none","error":"unknown query"}, which is how an engine tells an older
 * helper. Returns 0 with an answer (an error is one too), -1 when `buf` is too small for any. */
int activity_db_query_json(const char *query, char *buf, size_t cap,
                           size_t *written);

#endif
