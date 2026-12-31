#include <sqlite3.h>
#include <stdint.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>

// Keep out-pointers and SQLite-owned buffers on the C side of the boundary.
sqlite3 *brain_open(const char *path, int writable) {
    sqlite3 *db = NULL;
    int mode = writable ? SQLITE_OPEN_READWRITE : SQLITE_OPEN_READONLY;
    if (sqlite3_open_v2(path, &db, mode, NULL) != SQLITE_OK ||
        (writable && sqlite3_db_readonly(db, "main") != 0) ||
        sqlite3_exec(db, "PRAGMA foreign_keys=ON", NULL, NULL, NULL) != SQLITE_OK) {
        sqlite3_close(db);
        return NULL;
    }
    sqlite3_busy_timeout(db, 5000);
    return db;
}

int brain_exec(sqlite3 *db, const char *sql) {
    return sqlite3_exec(db, sql, NULL, NULL, NULL);
}

// A private sibling file allows atomic, no-replace publication after validation.
typedef struct {
    sqlite3 *db;
    char *path;
} Stage;

void brain_discard(Stage *stage) {
    if (stage->db) sqlite3_close_v2(stage->db);
    unlink(stage->path);
    sqlite3_free(stage->path);
    free(stage);
}

Stage *brain_stage(sqlite3 *src, const char *dest) {
    Stage *stage = calloc(1, sizeof(*stage));
    if (!stage) return NULL;
    stage->path = sqlite3_mprintf("%s.stage-XXXXXX", dest);
    int fd = stage->path ? mkstemp(stage->path) : -1;
    if (fd < 0) {
        sqlite3_free(stage->path);
        free(stage);
        return NULL;
    }
    close(fd);
    stage->db = brain_open(stage->path, 1);
    if (!stage->db) goto fail;
    sqlite3_backup *copy = sqlite3_backup_init(stage->db, "main", src, "main");
    if (!copy) goto fail;
    int rc = sqlite3_backup_step(copy, -1);
    int done = sqlite3_backup_finish(copy);
    if (rc != SQLITE_DONE || done != SQLITE_OK ||
        brain_exec(stage->db, "PRAGMA journal_mode=DELETE") != SQLITE_OK) goto fail;
    return stage;
fail:
    brain_discard(stage);
    return NULL;
}

sqlite3 *brain_stage_db(Stage *stage) { return stage->db; }

int brain_publish(Stage *stage, const char *dest) {
    if (sqlite3_close(stage->db) != SQLITE_OK) return -1;
    stage->db = NULL;
    const char *suffix[] = {"-wal", "-shm", "-journal"};
    for (size_t i = 0; i < sizeof(suffix)/sizeof(*suffix); i++) {
        char *path = sqlite3_mprintf("%s%s", dest, suffix[i]);
        if (!path) return -1;
        int absent = access(path, F_OK) == -1 && errno == ENOENT;
        sqlite3_free(path);
        if (!absent) return -1;
    }
    return link(stage->path, dest);
}

sqlite3_stmt *brain_prepare(sqlite3 *db, const char *sql) {
    sqlite3_stmt *stmt = NULL;
    if (sqlite3_prepare_v2(db, sql, -1, &stmt, NULL) != SQLITE_OK)
        return NULL;
    return stmt;
}

int brain_bind(sqlite3_stmt *stmt, int index, const char *value) {
    return sqlite3_bind_text(stmt, index, value, -1, SQLITE_TRANSIENT);
}

int brain_copy(sqlite3_stmt *stmt, int column, uint8_t *out, size_t size) {
    const unsigned char *s = sqlite3_column_text(stmt, column);
    if (!s || size != (size_t)sqlite3_column_bytes(stmt, column))
        return SQLITE_ERROR;
    if (size) memcpy(out, s, size);
    return SQLITE_OK;
}
