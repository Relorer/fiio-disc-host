#include "pathutil.h"

#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* Builds the normalized relative part of vpath: empty or starting with '/',
 * without ".", ".." or empty components. ".." above the share is clamped to
 * the share root instead of escaping it. */
static bool normalize(const char *vpath, char *out, size_t out_size)
{
    out[0] = '\0';
    size_t used = 0;
    const char *cursor = vpath && *vpath == '/' ? vpath + 1 : (vpath ? vpath : "");
    while (*cursor) {
        while (*cursor == '/')
            ++cursor;
        if (!*cursor)
            break;
        const char *slash = strchr(cursor, '/');
        size_t part = slash ? (size_t)(slash - cursor) : strlen(cursor);
        if (part == 1 && cursor[0] == '.') {
            cursor += part;
            continue;
        }
        if (part == 2 && cursor[0] == '.' && cursor[1] == '.') {
            char *last = used ? strrchr(out, '/') : NULL;
            if (last)
                used = (size_t)(last - out);
            out[used] = '\0';
            cursor += part;
            continue;
        }
        if (used + part + 2 > out_size)
            return false;
        out[used++] = '/';
        memcpy(out + used, cursor, part);
        used += part;
        out[used] = '\0';
        cursor += part;
    }
    return true;
}

/* True when resolved lies inside root_real (or is root_real itself). */
static bool inside(const char *root_real, const char *resolved)
{
    size_t length = strlen(root_real);
    return strncmp(resolved, root_real, length) == 0 &&
           (resolved[length] == '\0' || resolved[length] == '/');
}

static bool store(const char *path, char *out, size_t out_size)
{
    size_t length = strlen(path);
    if (length + 1 > out_size)
        return false;
    memcpy(out, path, length + 1);
    return true;
}

bool pathutil_resolve(const char *root, const char *vpath, char *out, size_t out_size)
{
    if (!root || !out || out_size == 0)
        return false;

    char relative[PATH_MAX];
    if (!normalize(vpath, relative, sizeof(relative)))
        return false;

    char root_real[PATH_MAX];
    if (!realpath(root, root_real))
        return false;

    char candidate[PATH_MAX];
    if (snprintf(candidate, sizeof(candidate), "%s%s", root_real, relative)
            >= (int)sizeof(candidate))
        return false;

    char resolved[PATH_MAX];
    if (realpath(candidate, resolved))
        return inside(root_real, resolved) && store(resolved, out, out_size);

    /* The target does not exist yet (HTTP PUT / FTP STOR of a new file).
     * Walk back to the nearest existing ancestor, make sure it is inside
     * the share and append the missing tail. normalize() already removed
     * every "..", so the tail only adds plain new names. TF cards are
     * vfat/exfat and cannot contain symlinks; the ancestor realpath check
     * covers the case of an ext4-backed share. */
    char ancestor[PATH_MAX];
    if (snprintf(ancestor, sizeof(ancestor), "%s", candidate) >= (int)sizeof(ancestor))
        return false;
    for (;;) {
        char *slash = strrchr(ancestor, '/');
        if (!slash)
            return false;
        *slash = '\0';
        if (realpath(ancestor, resolved))
            break;
    }
    if (!inside(root_real, resolved))
        return false;
    if (!store(resolved, out, out_size))
        return false;
    const char *tail = candidate + strlen(ancestor);
    size_t length = strlen(out);
    if (length + strlen(tail) + 1 > out_size)
        return false;
    memcpy(out + length, tail, strlen(tail) + 1);
    return true;
}