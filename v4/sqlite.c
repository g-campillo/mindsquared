#include <sqlite3.h>
#include <stdint.h>
#include <string.h>

// Keep out-pointers and SQLite-owned buffers on the C side of the boundary.
sqlite3 *brain_open(const char *path) {
    sqlite3 *db = NULL;
    if (sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, NULL) != SQLITE_OK) {
        sqlite3_close(db);
        return NULL;
    }
    sqlite3_busy_timeout(db, 5000);
    return db;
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
