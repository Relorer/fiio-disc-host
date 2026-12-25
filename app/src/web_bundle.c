/* Web bundle: unpack a release's web UI over the app's web/ folder.
 * See web_bundle.h for the contract; this file is the strict ustar reader.
 * The archive is network input, so nothing is trusted: a header must carry a
 * matching checksum, entry names are checked against the app-bundle rules,
 * and the live folder is replaced only once the whole archive extracted. */
#include "web_bundle.h"

#include <dirent.h>
#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

enum {
    block = 512, /* one tar record */
    name_room = 320, /* ustar prefix (155) + '/' + name (100) + NUL fits */
    path_room = 768, /* root + validated entry name, with room to spare */
    max_parts = 6, /* the app-bundle depth rule */
    max_entries = 512,
    max_file = 4u * 1024u * 1024u,
    max_total = 32u * 1024u * 1024u,
    copy_chunk = 4096,
};

static void say(char *why, size_t len, const char *format, ...)
{
    if (!why || !len)
        return;
    va_list args;
    va_start(args, format);
    vsnprintf(why, len, format, args);
    va_end(args);
}

/* An octal tar field: digits, then spaces or NULs (writers differ). Values
 * above the bundle limit are rejected so the callers cannot overflow. */
static bool octal(const unsigned char *field, size_t width, unsigned long *out)
{
    unsigned long value = 0;
    size_t seen = 0;
    for (; seen < width && field[seen] >= '0' && field[seen] <= '9'; ++seen) {
        value = value * 8u + (unsigned long)(field[seen] - '0');
        if (value > max_total)
            return false;
    }
    while (seen < width && (field[seen] == ' ' || field[seen] == '\0'))
        ++seen;
    if (seen != width)
        return false;
    *out = value;
    return true;
}

/* Only ustar headers, and only those whose checksum adds up. */
static bool header_is_valid(const unsigned char *head)
{
    if (memcmp(head + 257, "ustar", 5) != 0)
        return false;
    unsigned long stored = 0;
    if (!octal(head + 148, 8, &stored))
        return false;
    unsigned long sum = 0;
    for (size_t i = 0; i < (size_t)block; ++i)
        sum += (i >= 148u && i < 156u) ? (unsigned char)' ' : head[i];
    return sum == stored;
}

/* Names are checked the way the release itself is (the app-bundle rules):
 * relative parts of allowed characters, no dot parts, a limited depth. */
static bool name_is_valid(const char *name, char *why, size_t why_len)
{
    if (!*name) {
        say(why, why_len, "an entry has no name");
        return false;
    }
    int parts = 1;
    const char *part = name;
    for (const char *p = name;; ++p) {
        if (*p == '/' || *p == '\0') {
            size_t length = (size_t)(p - part);
            if (length == 0) {
                say(why, why_len, "entry name '%s' has an empty part", name);
                return false;
            }
            if (part[0] == '.') {
                say(why, why_len, "entry name '%s' has a part starting with a dot", name);
                return false;
            }
            if (*p == '/' && ++parts > max_parts) {
                say(why, why_len, "entry name '%s' is nested too deep", name);
                return false;
            }
            part = p + 1;
        } else if (!((*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') || (*p >= '0' && *p <= '9') ||
                     *p == '_' || *p == '.' || *p == '-')) {
            say(why, why_len, "entry name '%s' has a character the card does not allow", name);
            return false;
        }
        if (!*p)
            break;
    }
    return true;
}

/* tar written from a folder starts its names with "./" and writes a folder with
 * a trailing slash: both are archive shape, not part of the name. */
static char *normalize(char *raw)
{
    while (raw[0] == '.' && raw[1] == '/')
        raw += 2;
    size_t length = strlen(raw);
    while (length && raw[length - 1] == '/')
        raw[--length] = '\0';
    return raw;
}

/* The zero padding that fills out a member's last record. */
static unsigned long pad_of(unsigned long size)
{
    return size % (unsigned long)block ? (unsigned long)block - size % (unsigned long)block : 0u;
}

/* Folder + entry name, refused rather than cut short: a truncated path would
 * silently install a file under the wrong name. */
static bool join(char *dst, size_t size, const char *folder, const char *name)
{
    int written = snprintf(dst, size, "%s/%s", folder, name);
    return written > 0 && (size_t)written < size;
}

/* Every folder leading to path. The leaf is the caller's business: mkdir on a
 * file's own path would put a folder where a file belongs. */
static bool make_parents(const char *path)
{
    char copy[path_room];
    snprintf(copy, sizeof(copy), "%s", path);
    for (char *p = copy + 1; *p; ++p) {
        if (*p != '/')
            continue;
        *p = '\0';
        if (mkdir(copy, 0755) && errno != EEXIST)
            return false;
        *p = '/';
    }
    return true;
}

static bool remove_tree(const char *path, int depth)
{
    struct stat info;
    if (lstat(path, &info) != 0)
        return true; /* nothing there, nothing to remove */
    bool ok = true;
    if (S_ISDIR(info.st_mode)) {
        if (depth < max_parts + 2) {
            DIR *folder = opendir(path);
            if (folder) {
                struct dirent *entry;
                while ((entry = readdir(folder))) {
                    if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, ".."))
                        continue;
                    char child[path_room];
                    snprintf(child, sizeof(child), "%s/%s", path, entry->d_name);
                    if (!remove_tree(child, depth + 1))
                        ok = false;
                }
                closedir(folder);
            }
        }
        if (rmdir(path)) /* unlink never removes a directory */
            ok = false;
    } else if (unlink(path)) {
        ok = false;
    }
    return ok;
}

static bool skip_bytes(FILE *archive, unsigned long count)
{
    unsigned char scratch[copy_chunk];
    while (count) {
        size_t chunk = count < sizeof(scratch) ? (size_t)count : sizeof(scratch);
        if (fread(scratch, 1, chunk, archive) != chunk)
            return false;
        count -= chunk;
    }
    return true;
}

static bool copy_entry(FILE *archive, FILE *out, unsigned long size)
{
    unsigned char buffer[copy_chunk];
    unsigned long left = size;
    while (left) {
        size_t chunk = left < sizeof(buffer) ? (size_t)left : sizeof(buffer);
        if (fread(buffer, 1, chunk, archive) != chunk)
            return false;
        if (fwrite(buffer, 1, chunk, out) != chunk)
            return false;
        left -= chunk;
    }
    return true;
}

bool web_bundle_install(FILE *archive, const char *root, char *why, size_t why_len)
{
    char staging[path_room], backup[path_room];
    struct stat info;
    snprintf(staging, sizeof(staging), "%s.new", root);
    snprintf(backup, sizeof(backup), "%s.old", root);

    remove_tree(staging, 0); /* a leftover of an interrupted update */
    if (mkdir(staging, 0755) && errno != EEXIST) {
        say(why, why_len, "cannot create %s (%s)", staging, strerror(errno));
        return false;
    }

    unsigned char head[block];
    int entries = 0;
    unsigned long total = 0;
    bool saw_index = false;
    bool ok = true;
    for (;;) {
        if (fread(head, 1, (size_t)block, archive) != (size_t)block) {
            say(why, why_len, "the archive ended without an end marker");
            ok = false;
            break;
        }
        if (!head[0]) { /* the end marker is a second zero record */
            if (fread(head, 1, (size_t)block, archive) != (size_t)block) {
                say(why, why_len, "the archive is cut inside its end marker");
                ok = false;
                break;
            }
            for (size_t i = 0; i < (size_t)block; ++i)
                if (head[i]) {
                    say(why, why_len, "the archive has data after its end marker");
                    ok = false;
                    break;
                }
            break;
        }
        if (!header_is_valid(head)) {
            say(why, why_len, "an archive header is corrupt");
            ok = false;
            break;
        }

        char base[101], prefix[156], combined[name_room];
        memcpy(base, head, 100);
        base[100] = '\0';
        memcpy(prefix, head + 345, 155);
        prefix[155] = '\0';
        if (prefix[0])
            snprintf(combined, sizeof(combined), "%s/%s", prefix, base);
        else
            snprintf(combined, sizeof(combined), "%s", base);

        unsigned long size = 0;
        if (!octal(head + 124, 12, &size)) {
            say(why, why_len, "entry '%s' has an unreadable size", combined);
            ok = false;
            break;
        }
        char type = (char)head[156];
        const char *name = normalize(combined);
        if (!*name) { /* the folder the archive was made from */
            if (!skip_bytes(archive, size) || !skip_bytes(archive, pad_of(size))) {
                say(why, why_len, "the archive is cut inside entry '%s'", combined);
                ok = false;
                break;
            }
            continue;
        }
        if (type == 'g' || type == 'x') { /* extended headers describe the next
                                           * entry; they never name a file */
            if (!skip_bytes(archive, size) || !skip_bytes(archive, pad_of(size))) {
                say(why, why_len, "the archive is cut inside entry '%s'", combined);
                ok = false;
                break;
            }
            continue;
        }
        if (++entries > max_entries) {
            say(why, why_len, "the archive has more than %d entries", max_entries);
            ok = false;
            break;
        }
        if (!name_is_valid(name, why, why_len)) {
            ok = false;
            break;
        }
        if (size > max_file) {
            say(why, why_len, "entry '%s' is bigger than a card file may be", name);
            ok = false;
            break;
        }
        if (total + size > max_total) {
            say(why, why_len, "the archive is bigger than a card bundle may be");
            ok = false;
            break;
        }
        total += size;

        char path[path_room];
        if (!join(path, sizeof(path), staging, name)) {
            say(why, why_len, "entry '%s' does not fit the card's path limit", name);
            ok = false;
            break;
        }
        if (type == '5') {
            if (!make_parents(path) || (mkdir(path, 0755) && errno != EEXIST)) {
                say(why, why_len, "cannot create %s (%s)", path, strerror(errno));
                ok = false;
                break;
            }
        } else if (type == '0' || type == '\0') {
            if (!strcmp(name, "index.html"))
                saw_index = true;
            if (!make_parents(path)) {
                say(why, why_len, "cannot create %s (%s)", path, strerror(errno));
                ok = false;
                break;
            }
            FILE *out = fopen(path, "wb");
            if (!out) {
                say(why, why_len, "cannot write %s (%s)", path, strerror(errno));
                ok = false;
                break;
            }
            bool written = copy_entry(archive, out, size);
            if (fclose(out))
                written = false;
            if (!written) {
                say(why, why_len, "the archive is cut inside entry '%s'", name);
                ok = false;
                break;
            }
        } else {
            say(why, why_len, "entry '%s' is not a file or a folder", name);
            ok = false;
            break;
        }
        if (!skip_bytes(archive, pad_of(size))) {
            say(why, why_len, "the archive is cut after entry '%s'", name);
            ok = false;
            break;
        }
    }

    if (ok) {
        char index_path[path_room];
        if (!join(index_path, sizeof(index_path), staging, "index.html") ||
            !saw_index || stat(index_path, &info) || !S_ISREG(info.st_mode) ||
            !info.st_size) {
            say(why, why_len, "the archive has no index.html to serve");
            ok = false;
        }
    }
    if (ok) {
        remove_tree(backup, 0);
        if (access(root, F_OK) == 0 && rename(root, backup)) {
            say(why, why_len, "cannot set the current web folder aside (%s)", strerror(errno));
            ok = false;
        }
    }
    if (ok && rename(staging, root)) {
        say(why, why_len, "cannot move the new web folder into place (%s)", strerror(errno));
        if (access(backup, F_OK) == 0)
            rename(backup, root); /* the live folder goes back as it was */
        ok = false;
    }

    remove_tree(staging, 0);
    if (!ok)
        return false;
    sync();
    return true;
}

bool web_bundle_rollback(const char *root, char *why, size_t why_len)
{
    char staging[path_room], backup[path_room], broken[path_room];
    snprintf(staging, sizeof(staging), "%s.new", root);
    snprintf(backup, sizeof(backup), "%s.old", root);
    snprintf(broken, sizeof(broken), "%s.bad", root);

    if (access(backup, F_OK) != 0) {
        say(why, why_len, "there is no previous web folder to restore");
        return false;
    }
    remove_tree(broken, 0);
    if (rename(root, broken)) {
        say(why, why_len, "cannot set the new web folder aside (%s)", strerror(errno));
        return false;
    }
    if (rename(backup, root)) {
        say(why, why_len, "cannot put the previous web folder back (%s)", strerror(errno));
        rename(broken, root);
        return false;
    }
    remove_tree(broken, 0);
    remove_tree(staging, 0);
    sync();
    return true;
}

void web_bundle_prune(const char *root)
{
    char staging[path_room], backup[path_room];
    snprintf(staging, sizeof(staging), "%s.new", root);
    snprintf(backup, sizeof(backup), "%s.old", root);
    remove_tree(backup, 0);
    remove_tree(staging, 0);
}
