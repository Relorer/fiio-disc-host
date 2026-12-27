#include "stock_db.h"

#include "app.h"

#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32

void stock_db_json_free(stock_db_json_t *json)
{
    if (!json)
        return;
    free(json->data);
    json->data = NULL;
    json->length = 0;
}

static bool set_json(stock_db_json_t *out, const char *s)
{
    if (!out)
        return false;
    size_t len = strlen(s);
    out->data = malloc(len + 1);
    if (!out->data)
        return false;
    memcpy(out->data, s, len + 1);
    out->length = len;
    return true;
}

bool stock_db_status_json(stock_db_json_t *out)
{
    return set_json(out, "{\"available\":false,\"path\":\"\",\"error\":\"unsupported on Windows\"}");
}

bool stock_db_favorites_json(stock_db_json_t *out)
{
    return set_json(out, "{\"favorites\":[]}");
}

bool stock_db_toggle_favorite(const char *vpath, stock_db_json_t *out)
{
    (void)vpath;
    return set_json(out, "{\"ok\":false,\"error\":\"unsupported on Windows\"}");
}

bool stock_db_playlists_json(stock_db_json_t *out)
{
    return set_json(out, "{\"playlists\":[]}");
}

bool stock_db_upsert_playlist(const char *name, const char *const *paths,
                              size_t count, stock_db_json_t *out)
{
    (void)name;
    (void)paths;
    (void)count;
    return set_json(out, "{\"ok\":false,\"error\":\"unsupported on Windows\"}");
}

bool stock_db_delete_playlist(const char *name, stock_db_json_t *out)
{
    (void)name;
    return set_json(out, "{\"ok\":false,\"error\":\"unsupported on Windows\"}");
}

#else /* !_WIN32 */

#include <dlfcn.h>
#include <pthread.h>
#include <unistd.h>

#define SQLITE_OK 0
#define SQLITE_ROW 100
#define SQLITE_DONE 101
#define SQLITE_OPEN_READONLY 0x00000001
#define SQLITE_OPEN_READWRITE 0x00000002

typedef struct sqlite3 sqlite3;
typedef struct sqlite3_stmt sqlite3_stmt;

typedef int (*fn_open_v2)(const char *, sqlite3 **, int, const char *);
typedef int (*fn_close)(sqlite3 *);
typedef int (*fn_busy_timeout)(sqlite3 *, int);
typedef int (*fn_prepare_v2)(sqlite3 *, const char *, int, sqlite3_stmt **, const char **);
typedef int (*fn_step)(sqlite3_stmt *);
typedef int (*fn_finalize)(sqlite3_stmt *);
typedef int (*fn_bind_text)(sqlite3_stmt *, int, const char *, int, void (*)(void *));
typedef int (*fn_bind_int64)(sqlite3_stmt *, int, long long);
typedef const unsigned char *(*fn_column_text)(sqlite3_stmt *, int);
typedef long long (*fn_column_int64)(sqlite3_stmt *, int);
typedef int (*fn_column_type)(sqlite3_stmt *, int);
typedef const char *(*fn_errmsg)(sqlite3 *);

#define SQLITE_STATIC ((void (*)(void *))0)
#define SQLITE_NULL 5

static struct {
    bool tried;
    bool loaded;
    void *handle;
    fn_open_v2 open_v2;
    fn_close close;
    fn_busy_timeout busy_timeout;
    fn_prepare_v2 prepare_v2;
    fn_step step;
    fn_finalize finalize;
    fn_bind_text bind_text;
    fn_bind_int64 bind_int64;
    fn_column_text column_text;
    fn_column_int64 column_int64;
    fn_column_type column_type;
    fn_errmsg errmsg;
} sq;

static pthread_mutex_t db_lock = PTHREAD_MUTEX_INITIALIZER;

static bool load_sqlite_locked(void)
{
    if (sq.tried)
        return sq.loaded;
    sq.tried = true;
    static const char *const libs[] = {
        "libsqlite3.so.0",
        "libsqlite3.so",
        "/usr/lib/libsqlite3.so.0",
        "/lib/libsqlite3.so.0",
        NULL
    };
    for (int i = 0; libs[i] && !sq.handle; ++i)
        sq.handle = dlopen(libs[i], RTLD_LAZY);
    if (!sq.handle)
        return false;

    /* Avoid ISO C object-to-function-pointer warning via memcpy. */
#define LOAD_SYM(field, name) do { \
    void *sym = dlsym(sq.handle, name); \
    if (!sym) { dlclose(sq.handle); sq.handle = NULL; return false; } \
    memcpy(&sq.field, &sym, sizeof(sym)); \
} while (0)

    LOAD_SYM(open_v2, "sqlite3_open_v2");
    LOAD_SYM(close, "sqlite3_close");
    LOAD_SYM(busy_timeout, "sqlite3_busy_timeout");
    LOAD_SYM(prepare_v2, "sqlite3_prepare_v2");
    LOAD_SYM(step, "sqlite3_step");
    LOAD_SYM(finalize, "sqlite3_finalize");
    LOAD_SYM(bind_text, "sqlite3_bind_text");
    LOAD_SYM(bind_int64, "sqlite3_bind_int64");
    LOAD_SYM(column_text, "sqlite3_column_text");
    LOAD_SYM(column_int64, "sqlite3_column_int64");
    LOAD_SYM(column_type, "sqlite3_column_type");
    LOAD_SYM(errmsg, "sqlite3_errmsg");
#undef LOAD_SYM

    sq.loaded = true;
    return true;
}

static const char *find_db_path(void)
{
    const char *env = getenv("HOST_SONG_DB");
    if (env && env[0] && access(env, R_OK) == 0)
        return env;
    static const char *const candidates[] = {
        "/usr/data/fiio/db/song.db",
        "/usr/data/fiio/song.db",
        NULL
    };
    for (int i = 0; candidates[i]; ++i) {
        if (access(candidates[i], R_OK) == 0)
            return candidates[i];
    }
    return NULL;
}

/* Growing JSON text buffer. */
typedef struct {
    char *data;
    size_t length;
    size_t capacity;
    bool failed;
} jbuf;

static void jb_reserve(jbuf *b, size_t extra)
{
    if (b->failed || b->length + extra <= b->capacity)
        return;
    size_t cap = b->capacity ? b->capacity : 1024;
    while (cap < b->length + extra) {
        if (cap > 16 * 1024 * 1024) {
            b->failed = true;
            return;
        }
        cap *= 2;
    }
    char *grown = realloc(b->data, cap);
    if (!grown) {
        b->failed = true;
        return;
    }
    b->data = grown;
    b->capacity = cap;
}

static void jb_append(jbuf *b, const char *s, size_t len)
{
    jb_reserve(b, len + 1);
    if (b->failed)
        return;
    memcpy(b->data + b->length, s, len);
    b->length += len;
    b->data[b->length] = '\0';
}

static void jb_str(jbuf *b, const char *s)
{
    jb_append(b, s, strlen(s));
}

static void jb_printf(jbuf *b, const char *fmt, ...)
{
    char tmp[1024];
    va_list args;
    va_start(args, fmt);
    int n = vsnprintf(tmp, sizeof(tmp), fmt, args);
    va_end(args);
    if (n <= 0)
        return;
    size_t len = (size_t)n >= sizeof(tmp) ? sizeof(tmp) - 1 : (size_t)n;
    jb_append(b, tmp, len);
}

static void jb_json_str(jbuf *b, const char *s)
{
    jb_str(b, "\"");
    const unsigned char *p = (const unsigned char *)s;
    while (*p) {
        const unsigned char *start = p;
        while (*p && *p != '"' && *p != '\\' && *p >= 0x20)
            ++p;
        if (p > start)
            jb_append(b, (const char *)start, (size_t)(p - start));
        if (!*p)
            break;
        if (*p == '"' || *p == '\\')
            jb_printf(b, "\\%c", *p);
        else
            jb_printf(b, "\\u%04X", *p);
        ++p;
    }
    jb_str(b, "\"");
}

static const char *strip_tf_root(const char *path)
{
    static const char prefix[] = APP_TF_ROOT;
    size_t plen = sizeof(prefix) - 1;
    if (strncmp(path, prefix, plen) == 0 && path[plen] == '/')
        return path + plen;
    return path;
}

static bool table_exists(sqlite3 *db, const char *name)
{
    sqlite3_stmt *stmt = NULL;
    if (sq.prepare_v2(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1",
                      -1, &stmt, NULL) != SQLITE_OK)
        return false;
    sq.bind_text(stmt, 1, name, -1, SQLITE_STATIC);
    bool exists = sq.step(stmt) == SQLITE_ROW;
    sq.finalize(stmt);
    return exists;
}

static bool find_list_members_table(sqlite3 *db, long long list_id, char *out, size_t out_size)
{
    char candidate[128];
    snprintf(candidate, sizeof(candidate), "CUSTOM_PLAYLIST_%lld", list_id);
    if (table_exists(db, candidate)) {
        snprintf(out, out_size, "%s", candidate);
        return true;
    }
    snprintf(candidate, sizeof(candidate), "CUSTOM_PLAYLIST%lld", list_id);
    if (table_exists(db, candidate)) {
        snprintf(out, out_size, "%s", candidate);
        return true;
    }
    return false;
}

static void jb_finish(jbuf *b, stock_db_json_t *out)
{
    if (!b->failed && b->data) {
        out->data = b->data;
        out->length = b->length;
    } else {
        free(b->data);
        out->data = NULL;
        out->length = 0;
    }
}

void stock_db_json_free(stock_db_json_t *json)
{
    if (!json)
        return;
    free(json->data);
    json->data = NULL;
    json->length = 0;
}

bool stock_db_status_json(stock_db_json_t *out)
{
    if (!out)
        return false;
    pthread_mutex_lock(&db_lock);
    bool has_lib = load_sqlite_locked();
    const char *path = has_lib ? find_db_path() : NULL;
    jbuf b = {0};
    jb_str(&b, "{\"available\":");
    jb_str(&b, (has_lib && path) ? "true" : "false");
    jb_str(&b, ",\"path\":");
    jb_json_str(&b, path ? path : "");
    jb_str(&b, ",\"error\":");
    if (!has_lib)
        jb_json_str(&b, "libsqlite3 not found");
    else if (!path)
        jb_json_str(&b, "song.db not found");
    else
        jb_json_str(&b, "");
    jb_str(&b, "}");
    pthread_mutex_unlock(&db_lock);
    jb_finish(&b, out);
    return out->data != NULL;
}

bool stock_db_favorites_json(stock_db_json_t *out)
{
    if (!out)
        return false;
    jbuf b = {0};
    pthread_mutex_lock(&db_lock);
    if (!load_sqlite_locked()) {
        pthread_mutex_unlock(&db_lock);
        jb_str(&b, "{\"favorites\":[]}");
        jb_finish(&b, out);
        return out->data != NULL;
    }
    const char *path = find_db_path();
    sqlite3 *db = NULL;
    if (!path || sq.open_v2(path, &db, SQLITE_OPEN_READONLY, NULL) != SQLITE_OK) {
        if (db)
            sq.close(db);
        pthread_mutex_unlock(&db_lock);
        jb_str(&b, "{\"favorites\":[]}");
        jb_finish(&b, out);
        return out->data != NULL;
    }
    sq.busy_timeout(db, 1500);
    jb_str(&b, "{\"favorites\":[");
    sqlite3_stmt *stmt = NULL;
    size_t count = 0;
    if (table_exists(db, "MY_LOVE") &&
        sq.prepare_v2(db, "SELECT PATH FROM MY_LOVE WHERE PATH IS NOT NULL",
                      -1, &stmt, NULL) == SQLITE_OK) {
        while (sq.step(stmt) == SQLITE_ROW) {
            const unsigned char *p = sq.column_text(stmt, 0);
            if (!p || !p[0])
                continue;
            if (count++)
                jb_str(&b, ",");
            jb_json_str(&b, strip_tf_root((const char *)p));
        }
        sq.finalize(stmt);
    }
    jb_str(&b, "]}");
    sq.close(db);
    pthread_mutex_unlock(&db_lock);
    jb_finish(&b, out);
    return out->data != NULL;
}

bool stock_db_toggle_favorite(const char *vpath, stock_db_json_t *out)
{
    if (!out || !vpath || !vpath[0])
        return false;
    jbuf b = {0};
    char full_path[1024];
    snprintf(full_path, sizeof(full_path), "%s%s", APP_TF_ROOT, vpath);

    pthread_mutex_lock(&db_lock);
    if (!load_sqlite_locked()) {
        pthread_mutex_unlock(&db_lock);
        jb_str(&b, "{\"ok\":false,\"error\":\"libsqlite3 unavailable\"}");
        jb_finish(&b, out);
        return out->data != NULL;
    }
    const char *db_path = find_db_path();
    sqlite3 *db = NULL;
    if (!db_path || sq.open_v2(db_path, &db, SQLITE_OPEN_READWRITE, NULL) != SQLITE_OK) {
        if (db)
            sq.close(db);
        pthread_mutex_unlock(&db_lock);
        jb_str(&b, "{\"ok\":false,\"error\":\"cannot open song.db read-write\"}");
        jb_finish(&b, out);
        return out->data != NULL;
    }
    sq.busy_timeout(db, 1500);

    if (!table_exists(db, "MY_LOVE")) {
        sq.close(db);
        pthread_mutex_unlock(&db_lock);
        jb_str(&b, "{\"ok\":false,\"error\":\"MY_LOVE table missing\"}");
        jb_finish(&b, out);
        return out->data != NULL;
    }

    /* Check if already in MY_LOVE (matching either full or relative path). */
    sqlite3_stmt *stmt = NULL;
    long long existing_id = -1;
    if (sq.prepare_v2(db, "SELECT ID FROM MY_LOVE WHERE PATH=? OR PATH=? LIMIT 1",
                      -1, &stmt, NULL) == SQLITE_OK) {
        sq.bind_text(stmt, 1, full_path, -1, SQLITE_STATIC);
        sq.bind_text(stmt, 2, vpath, -1, SQLITE_STATIC);
        if (sq.step(stmt) == SQLITE_ROW)
            existing_id = sq.column_int64(stmt, 0);
        sq.finalize(stmt);
    }

    if (existing_id >= 0) {
        bool ok = false;
        if (sq.prepare_v2(db, "DELETE FROM MY_LOVE WHERE ID=?", -1, &stmt, NULL) == SQLITE_OK) {
            sq.bind_int64(stmt, 1, existing_id);
            ok = sq.step(stmt) == SQLITE_DONE;
            sq.finalize(stmt);
        }
        sq.close(db);
        pthread_mutex_unlock(&db_lock);
        jb_printf(&b, "{\"ok\":%s,\"liked\":false}", ok ? "true" : "false");
        jb_finish(&b, out);
        return out->data != NULL;
    }

    /* Collect intersecting columns (excluding ID) between SONG and MY_LOVE. */
    char love_cols[64][64];
    int love_count = 0;
    if (sq.prepare_v2(db, "PRAGMA table_info(MY_LOVE)", -1, &stmt, NULL) == SQLITE_OK) {
        while (sq.step(stmt) == SQLITE_ROW && love_count < 64) {
            const unsigned char *name = sq.column_text(stmt, 1);
            if (!name || strcasecmp((const char *)name, "ID") == 0)
                continue;
            snprintf(love_cols[love_count++], 64, "%s", (const char *)name);
        }
        sq.finalize(stmt);
    }

    jbuf col_list = {0};
    int matched = 0;
    if (sq.prepare_v2(db, "PRAGMA table_info(SONG)", -1, &stmt, NULL) == SQLITE_OK) {
        while (sq.step(stmt) == SQLITE_ROW) {
            const unsigned char *name = sq.column_text(stmt, 1);
            if (!name)
                continue;
            for (int i = 0; i < love_count; ++i) {
                if (strcasecmp((const char *)name, love_cols[i]) == 0) {
                    if (matched++)
                        jb_str(&col_list, ",");
                    jb_printf(&col_list, "\"%s\"", love_cols[i]);
                    break;
                }
            }
        }
        sq.finalize(stmt);
    }

    bool inserted = false;
    if (matched > 0 && col_list.data && !col_list.failed) {
        jbuf sql = {0};
        jb_printf(&sql, "INSERT INTO MY_LOVE (%s) SELECT %s FROM SONG WHERE PATH=? OR PATH=? LIMIT 1",
                  col_list.data, col_list.data);
        if (!sql.failed && sq.prepare_v2(db, sql.data, -1, &stmt, NULL) == SQLITE_OK) {
            sq.bind_text(stmt, 1, full_path, -1, SQLITE_STATIC);
            sq.bind_text(stmt, 2, vpath, -1, SQLITE_STATIC);
            inserted = sq.step(stmt) == SQLITE_DONE;
            sq.finalize(stmt);
        }
        free(sql.data);
    }
    free(col_list.data);

    sq.close(db);
    pthread_mutex_unlock(&db_lock);
    jb_printf(&b, "{\"ok\":%s,\"liked\":%s}",
              inserted ? "true" : "false",
              inserted ? "true" : "false");
    jb_finish(&b, out);
    return out->data != NULL;
}

bool stock_db_playlists_json(stock_db_json_t *out)
{
    if (!out)
        return false;
    jbuf b = {0};
    pthread_mutex_lock(&db_lock);
    if (!load_sqlite_locked()) {
        pthread_mutex_unlock(&db_lock);
        jb_str(&b, "{\"playlists\":[]}");
        jb_finish(&b, out);
        return out->data != NULL;
    }
    const char *path = find_db_path();
    sqlite3 *db = NULL;
    if (!path || sq.open_v2(path, &db, SQLITE_OPEN_READONLY, NULL) != SQLITE_OK) {
        if (db)
            sq.close(db);
        pthread_mutex_unlock(&db_lock);
        jb_str(&b, "{\"playlists\":[]}");
        jb_finish(&b, out);
        return out->data != NULL;
    }
    sq.busy_timeout(db, 1500);
    jb_str(&b, "{\"playlists\":[");

    if (table_exists(db, "CUSTOM_PLAYLIST_INDEX")) {
        sqlite3_stmt *idx_stmt = NULL;
        if (sq.prepare_v2(db, "SELECT LIST_ID, LIST_NAME FROM CUSTOM_PLAYLIST_INDEX ORDER BY ID",
                          -1, &idx_stmt, NULL) == SQLITE_OK) {
            size_t pl_count = 0;
            while (sq.step(idx_stmt) == SQLITE_ROW) {
                long long list_id = sq.column_int64(idx_stmt, 0);
                const unsigned char *name = sq.column_text(idx_stmt, 1);
                if (!name)
                    continue;
                if (pl_count++)
                    jb_str(&b, ",");
                char id_buf[32];
                snprintf(id_buf, sizeof(id_buf), "stock-%lld", list_id);
                jb_str(&b, "{\"id\":");
                jb_json_str(&b, id_buf);
                jb_str(&b, ",\"name\":");
                jb_json_str(&b, (const char *)name);
                jb_str(&b, ",\"paths\":[");

                char member_table[128];
                if (find_list_members_table(db, list_id, member_table, sizeof(member_table))) {
                    char sql[256];
                    snprintf(sql, sizeof(sql), "SELECT PATH FROM \"%s\" WHERE PATH IS NOT NULL",
                             member_table);
                    sqlite3_stmt *m_stmt = NULL;
                    if (sq.prepare_v2(db, sql, -1, &m_stmt, NULL) == SQLITE_OK) {
                        size_t t_count = 0;
                        while (sq.step(m_stmt) == SQLITE_ROW) {
                            const unsigned char *tp = sq.column_text(m_stmt, 0);
                            if (!tp || !tp[0])
                                continue;
                            if (t_count++)
                                jb_str(&b, ",");
                            jb_json_str(&b, strip_tf_root((const char *)tp));
                        }
                        sq.finalize(m_stmt);
                    }
                }
                jb_str(&b, "]}");
            }
            sq.finalize(idx_stmt);
        }
    }

    jb_str(&b, "]}");
    sq.close(db);
    pthread_mutex_unlock(&db_lock);
    jb_finish(&b, out);
    return out->data != NULL;
}

static bool exec_simple(sqlite3 *db, const char *sql)
{
    sqlite3_stmt *stmt = NULL;
    if (sq.prepare_v2(db, sql, -1, &stmt, NULL) != SQLITE_OK)
        return false;
    bool ok = sq.step(stmt) == SQLITE_DONE;
    sq.finalize(stmt);
    return ok;
}

static bool clone_playlist_table(sqlite3 *db, const char *target_name)
{
    /* Copy DDL from an existing CUSTOM_PLAYLIST_* table, falling back to MY_LOVE. */
    sqlite3_stmt *stmt = NULL;
    char template_name[128] = {0};
    char template_sql[4096] = {0};
    if (sq.prepare_v2(db,
                      "SELECT name, sql FROM sqlite_master WHERE type='table' "
                      "AND (name LIKE 'CUSTOM_PLAYLIST_%' OR name='MY_LOVE') "
                      "AND name != 'CUSTOM_PLAYLIST_INDEX' "
                      "ORDER BY CASE WHEN name='MY_LOVE' THEN 1 ELSE 0 END LIMIT 1",
                      -1, &stmt, NULL) == SQLITE_OK) {
        if (sq.step(stmt) == SQLITE_ROW) {
            const unsigned char *nm = sq.column_text(stmt, 0);
            const unsigned char *sql = sq.column_text(stmt, 1);
            if (nm && sql) {
                snprintf(template_name, sizeof(template_name), "%s", (const char *)nm);
                snprintf(template_sql, sizeof(template_sql), "%s", (const char *)sql);
            }
        }
        sq.finalize(stmt);
    }
    if (!template_name[0] || !template_sql[0])
        return false;

    const char *hit = strstr(template_sql, template_name);
    if (!hit)
        return false;
    jbuf create_sql = {0};
    size_t prefix = (size_t)(hit - template_sql);
    jb_append(&create_sql, template_sql, prefix);
    jb_str(&create_sql, target_name);
    jb_str(&create_sql, hit + strlen(template_name));
    if (create_sql.failed || !create_sql.data) {
        free(create_sql.data);
        return false;
    }
    bool ok = exec_simple(db, create_sql.data);
    free(create_sql.data);
    return ok;
}

bool stock_db_upsert_playlist(const char *name, const char *const *paths,
                              size_t count, stock_db_json_t *out)
{
    if (!out)
        return false;
    jbuf b = {0};
    if (!name || !name[0]) {
        jb_str(&b, "{\"ok\":false,\"error\":\"invalid name\"}");
        jb_finish(&b, out);
        return out->data != NULL;
    }

    pthread_mutex_lock(&db_lock);
    if (!load_sqlite_locked()) {
        pthread_mutex_unlock(&db_lock);
        jb_str(&b, "{\"ok\":false,\"error\":\"libsqlite3 unavailable\"}");
        jb_finish(&b, out);
        return out->data != NULL;
    }
    const char *db_path = find_db_path();
    sqlite3 *db = NULL;
    if (!db_path || sq.open_v2(db_path, &db, SQLITE_OPEN_READWRITE, NULL) != SQLITE_OK) {
        if (db)
            sq.close(db);
        pthread_mutex_unlock(&db_lock);
        jb_str(&b, "{\"ok\":false,\"error\":\"cannot open song.db read-write\"}");
        jb_finish(&b, out);
        return out->data != NULL;
    }
    sq.busy_timeout(db, 1500);

    if (!table_exists(db, "CUSTOM_PLAYLIST_INDEX")) {
        sq.close(db);
        pthread_mutex_unlock(&db_lock);
        jb_str(&b, "{\"ok\":false,\"error\":\"CUSTOM_PLAYLIST_INDEX table missing\"}");
        jb_finish(&b, out);
        return out->data != NULL;
    }

    long long list_id = -1;
    sqlite3_stmt *stmt = NULL;
    if (sq.prepare_v2(db, "SELECT LIST_ID FROM CUSTOM_PLAYLIST_INDEX WHERE LIST_NAME=? LIMIT 1",
                      -1, &stmt, NULL) == SQLITE_OK) {
        sq.bind_text(stmt, 1, name, -1, SQLITE_STATIC);
        if (sq.step(stmt) == SQLITE_ROW)
            list_id = sq.column_int64(stmt, 0);
        sq.finalize(stmt);
    }

    char member_table[128] = {0};
    if (list_id < 0) {
        long long next_id = 0;
        if (sq.prepare_v2(db, "SELECT COALESCE(MAX(LIST_ID) + 1, 0) FROM CUSTOM_PLAYLIST_INDEX",
                          -1, &stmt, NULL) == SQLITE_OK) {
            if (sq.step(stmt) == SQLITE_ROW)
                next_id = sq.column_int64(stmt, 0);
            sq.finalize(stmt);
        }
        snprintf(member_table, sizeof(member_table), "CUSTOM_PLAYLIST_%lld", next_id);
        if (!table_exists(db, member_table) && !clone_playlist_table(db, member_table)) {
            sq.close(db);
            pthread_mutex_unlock(&db_lock);
            jb_str(&b, "{\"ok\":false,\"error\":\"cannot create playlist table\"}");
            jb_finish(&b, out);
            return out->data != NULL;
        }
        bool added = false;
        if (sq.prepare_v2(db, "INSERT INTO CUSTOM_PLAYLIST_INDEX (LIST_ID, LIST_NAME) VALUES (?, ?)",
                          -1, &stmt, NULL) == SQLITE_OK) {
            sq.bind_int64(stmt, 1, next_id);
            sq.bind_text(stmt, 2, name, -1, SQLITE_STATIC);
            added = sq.step(stmt) == SQLITE_DONE;
            sq.finalize(stmt);
        }
        if (!added) {
            sq.close(db);
            pthread_mutex_unlock(&db_lock);
            jb_str(&b, "{\"ok\":false,\"error\":\"cannot insert playlist index\"}");
            jb_finish(&b, out);
            return out->data != NULL;
        }
        list_id = next_id;
    } else if (!find_list_members_table(db, list_id, member_table, sizeof(member_table))) {
        snprintf(member_table, sizeof(member_table), "CUSTOM_PLAYLIST_%lld", list_id);
        if (!clone_playlist_table(db, member_table)) {
            sq.close(db);
            pthread_mutex_unlock(&db_lock);
            jb_str(&b, "{\"ok\":false,\"error\":\"cannot create missing member table\"}");
            jb_finish(&b, out);
            return out->data != NULL;
        }
    }

    char clear_sql[256];
    snprintf(clear_sql, sizeof(clear_sql), "DELETE FROM \"%s\"", member_table);
    (void)exec_simple(db, clear_sql);

    /* Collect intersecting columns (excluding ID) between SONG and member_table. */
    char mem_cols[64][64];
    int mem_count = 0;
    char pragma_sql[256];
    snprintf(pragma_sql, sizeof(pragma_sql), "PRAGMA table_info(\"%s\")", member_table);
    if (sq.prepare_v2(db, pragma_sql, -1, &stmt, NULL) == SQLITE_OK) {
        while (sq.step(stmt) == SQLITE_ROW && mem_count < 64) {
            const unsigned char *cn = sq.column_text(stmt, 1);
            if (!cn || strcasecmp((const char *)cn, "ID") == 0)
                continue;
            snprintf(mem_cols[mem_count++], 64, "%s", (const char *)cn);
        }
        sq.finalize(stmt);
    }

    jbuf col_list = {0};
    int matched = 0;
    if (sq.prepare_v2(db, "PRAGMA table_info(SONG)", -1, &stmt, NULL) == SQLITE_OK) {
        while (sq.step(stmt) == SQLITE_ROW) {
            const unsigned char *cn = sq.column_text(stmt, 1);
            if (!cn)
                continue;
            for (int i = 0; i < mem_count; ++i) {
                if (strcasecmp((const char *)cn, mem_cols[i]) == 0) {
                    if (matched++)
                        jb_str(&col_list, ",");
                    jb_printf(&col_list, "\"%s\"", mem_cols[i]);
                    break;
                }
            }
        }
        sq.finalize(stmt);
    }

    size_t inserted = 0;
    if (matched > 0 && col_list.data && !col_list.failed) {
        jbuf ins_sql = {0};
        jb_printf(&ins_sql,
                  "INSERT INTO \"%s\" (%s) SELECT %s FROM SONG WHERE PATH=? OR PATH=? LIMIT 1",
                  member_table, col_list.data, col_list.data);
        if (!ins_sql.failed && ins_sql.data &&
            sq.prepare_v2(db, ins_sql.data, -1, &stmt, NULL) == SQLITE_OK) {
            (void)exec_simple(db, "BEGIN");
            for (size_t i = 0; i < count; ++i) {
                const char *vp = paths ? paths[i] : NULL;
                if (!vp || vp[0] != '/')
                    continue;
                char full_path[1536];
                snprintf(full_path, sizeof(full_path), "%s%s", APP_TF_ROOT, vp);
                sq.bind_text(stmt, 1, full_path, -1, SQLITE_STATIC);
                sq.bind_text(stmt, 2, vp, -1, SQLITE_STATIC);
                if (sq.step(stmt) == SQLITE_DONE)
                    inserted++;
                sq.finalize(stmt);
                if (sq.prepare_v2(db, ins_sql.data, -1, &stmt, NULL) != SQLITE_OK) {
                    stmt = NULL;
                    break;
                }
            }
            if (stmt)
                sq.finalize(stmt);
            (void)exec_simple(db, "COMMIT");
        }
        free(ins_sql.data);
    }
    free(col_list.data);
    sq.close(db);
    pthread_mutex_unlock(&db_lock);

    jb_printf(&b, "{\"ok\":true,\"id\":\"stock-%lld\",\"inserted\":%lu}",
              list_id, (unsigned long)inserted);
    jb_finish(&b, out);
    return out->data != NULL;
}

bool stock_db_delete_playlist(const char *name, stock_db_json_t *out)
{
    if (!out)
        return false;
    jbuf b = {0};
    if (!name || !name[0]) {
        jb_str(&b, "{\"ok\":false,\"error\":\"invalid name\"}");
        jb_finish(&b, out);
        return out->data != NULL;
    }
    pthread_mutex_lock(&db_lock);
    if (!load_sqlite_locked()) {
        pthread_mutex_unlock(&db_lock);
        jb_str(&b, "{\"ok\":false,\"error\":\"libsqlite3 unavailable\"}");
        jb_finish(&b, out);
        return out->data != NULL;
    }
    const char *db_path = find_db_path();
    sqlite3 *db = NULL;
    if (!db_path || sq.open_v2(db_path, &db, SQLITE_OPEN_READWRITE, NULL) != SQLITE_OK) {
        if (db)
            sq.close(db);
        pthread_mutex_unlock(&db_lock);
        jb_str(&b, "{\"ok\":false,\"error\":\"cannot open song.db read-write\"}");
        jb_finish(&b, out);
        return out->data != NULL;
    }
    sq.busy_timeout(db, 1500);

    if (!table_exists(db, "CUSTOM_PLAYLIST_INDEX")) {
        sq.close(db);
        pthread_mutex_unlock(&db_lock);
        jb_str(&b, "{\"ok\":true,\"deleted\":false}");
        jb_finish(&b, out);
        return out->data != NULL;
    }

    long long list_id = -1;
    sqlite3_stmt *stmt = NULL;
    if (sq.prepare_v2(db, "SELECT LIST_ID FROM CUSTOM_PLAYLIST_INDEX WHERE LIST_NAME=? LIMIT 1",
                      -1, &stmt, NULL) == SQLITE_OK) {
        sq.bind_text(stmt, 1, name, -1, SQLITE_STATIC);
        if (sq.step(stmt) == SQLITE_ROW)
            list_id = sq.column_int64(stmt, 0);
        sq.finalize(stmt);
    }

    bool deleted = false;
    if (list_id >= 0) {
        char member_table[128] = {0};
        if (find_list_members_table(db, list_id, member_table, sizeof(member_table))) {
            char drop_sql[256];
            snprintf(drop_sql, sizeof(drop_sql), "DROP TABLE IF EXISTS \"%s\"", member_table);
            (void)exec_simple(db, drop_sql);
        }
        if (sq.prepare_v2(db, "DELETE FROM CUSTOM_PLAYLIST_INDEX WHERE LIST_ID=?",
                          -1, &stmt, NULL) == SQLITE_OK) {
            sq.bind_int64(stmt, 1, list_id);
            deleted = sq.step(stmt) == SQLITE_DONE;
            sq.finalize(stmt);
        }
    }
    sq.close(db);
    pthread_mutex_unlock(&db_lock);
    jb_printf(&b, "{\"ok\":true,\"deleted\":%s}", deleted ? "true" : "false");
    jb_finish(&b, out);
    return out->data != NULL;
}

#endif /* !_WIN32 */
