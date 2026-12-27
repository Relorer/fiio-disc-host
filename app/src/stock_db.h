#ifndef FIO_DISC_HOST_STOCK_DB_H
#define FIO_DISC_HOST_STOCK_DB_H

#include <stdbool.h>
#include <stddef.h>

/* Lightweight bridge to the stock FiiO Snowsky Disc SQLite database
 * (/usr/data/fiio/db/song.db). Loads libsqlite3 via dlopen() at runtime so
 * the MIPS -nostdlib build gains no new link-time dependencies and degrades
 * cleanly when the library or database is absent. */

typedef struct {
    char *data;
    size_t length;
} stock_db_json_t;

void stock_db_json_free(stock_db_json_t *json);

/* Returns JSON: {"available":bool,"path":"...","error":"..."} */
bool stock_db_status_json(stock_db_json_t *out);

/* Returns JSON: {"favorites":["/Music/...", ...]} (paths relative to TF root). */
bool stock_db_favorites_json(stock_db_json_t *out);

/* Toggles a track in MY_LOVE by its virtual card path ("/Music/...").
 * Uses intersecting columns of SONG and MY_LOVE (same INSERT ... SELECT
 * pattern used by stock mq_ui). Returns {"ok":true,"liked":bool} on success. */
bool stock_db_toggle_favorite(const char *vpath, stock_db_json_t *out);

/* Returns JSON: {"playlists":[{"id":"stock-0","name":"...","paths":[...]}, ...]} */
bool stock_db_playlists_json(stock_db_json_t *out);

/* Creates or updates a playlist in CUSTOM_PLAYLIST_INDEX / CUSTOM_PLAYLIST_<id>
 * matching tracks from SONG by virtual card paths. */
bool stock_db_upsert_playlist(const char *name, const char *const *paths,
                              size_t count, stock_db_json_t *out);

/* Deletes a playlist by name from CUSTOM_PLAYLIST_INDEX and drops its table. */
bool stock_db_delete_playlist(const char *name, stock_db_json_t *out);

#endif
