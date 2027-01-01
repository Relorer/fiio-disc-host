/* Shared card-file helpers for the Host /files API.
 *
 * Included by http_server.c after the request/header helpers and before the
 * upload implementation. Keep this file free of large stack buffers: HTTP
 * workers run with a 192 KiB stack on the device. */

#define HTTP_FILE_VPATH_MAX 1024
#define HTTP_FILE_SEGMENT_MAX 255
#define HTTP_FILE_LIST_MAX_ENTRIES 20000
#define HTTP_FILE_TREE_MAX_DEPTH 32
#define HTTP_FILE_TREE_MAX_ENTRIES 20000

#define HTTP_FILE_THUMB_PREFIX "/.fiio-disc-host/thumbs/"

static bool file_name_is_hidden(const char *name)
{
    return name && (name[0] == '.' ||
                    strcasecmp(name, "System Volume Information") == 0 ||
                    strcasecmp(name, "$RECYCLE.BIN") == 0);
}

/* The Photos view keeps only its own JPEG cache in the hidden application
 * directory. These helpers define the narrow allowlist for that cache so the
 * rest of /files remains blind to hidden data. */
static bool file_name_is_thumbnail_file(const char *name)
{
    if (!name || name[0] == '.')
        return false;
    size_t length = strlen(name);
    if (length <= 4 || strcasecmp(name + length - 4, ".jpg") != 0)
        return false;
    for (size_t i = 0; i < length - 4; ++i) {
        unsigned char c = (unsigned char)name[i];
        if (!isalnum(c) && c != '_' && c != '-')
            return false;
    }
    return true;
}

static bool file_vpath_is_thumbnail_dir(const char *vpath)
{
    return strcmp(vpath, "/.fiio-disc-host") == 0 ||
           strcmp(vpath, "/.fiio-disc-host/thumbs") == 0;
}

static bool file_vpath_is_thumbnail_file(const char *vpath)
{
    size_t prefix = strlen(HTTP_FILE_THUMB_PREFIX);
    if (strncmp(vpath, HTTP_FILE_THUMB_PREFIX, prefix) != 0)
        return false;
    const char *name = vpath + prefix;
    return !strchr(name, '/') && file_name_is_thumbnail_file(name);
}

static bool file_vpath_is_internal(const char *vpath)
{
    return file_vpath_is_thumbnail_dir(vpath) ||
           file_vpath_is_thumbnail_file(vpath);
}

static bool file_route_allows_internal(const char *method, const char *vpath,
                                       bool trailing)
{
    if (strcmp(method, "MKCOL") == 0)
        return file_vpath_is_thumbnail_dir(vpath);
    if ((strcmp(method, "GET") == 0 || strcmp(method, "HEAD") == 0 ||
         strcmp(method, "PUT") == 0) && !trailing)
        return file_vpath_is_thumbnail_file(vpath);
    return false;
}

static bool file_vpath_is_valid(const char *vpath, bool allow_root)
{
    if (!vpath || vpath[0] != '/' || vpath[1] == '\0')
        return allow_root && vpath && strcmp(vpath, "/") == 0;
    if (strcmp(vpath, "/") == 0)
        return allow_root;
    bool allow_internal = file_vpath_is_internal(vpath);
    const char *p = vpath + 1;
    size_t index = 0;
    while (*p) {
        const char *slash = strchr(p, '/');
        size_t length = slash ? (size_t)(slash - p) : strlen(p);
        if (length == 0 || length > HTTP_FILE_SEGMENT_MAX)
            return false;
        if ((length == 1 && p[0] == '.') ||
            (length == 2 && p[0] == '.' && p[1] == '.'))
            return false;
        if (p[length - 1] == '.' || p[length - 1] == ' ')
            return false;
        char segment[HTTP_FILE_SEGMENT_MAX + 1];
        memcpy(segment, p, length);
        segment[length] = '\0';
        if (file_name_is_hidden(segment) &&
            !(allow_internal && index == 0 && strcmp(segment, ".fiio-disc-host") == 0))
            return false;
        for (size_t i = 0; i < length; ++i) {
            unsigned char c = (unsigned char)p[i];
            if (c < 0x20 || c == 0x7f || c == '\\')
                return false;
        }
        ++index;
        if (!slash || slash[1] == '\0')
            break;
        p = slash + 1;
    }
    return true;
}

/* Strictly decodes the card part of a URL path (starting with '/') into a
 * canonical card path without a trailing slash (except root). Malformed
 * escapes, encoded separators/NUL, dot segments, hidden/system components,
 * empty components and overlong names are refused instead of normalized. */
static bool file_decode_card_path_ex(const char *raw, char *out, size_t out_size,
                                     bool *trailing_slash, bool allow_internal_prefix)
{
    if (!raw || raw[0] != '/' || !out || out_size < 2)
        return false;
    if (trailing_slash)
        *trailing_slash = false;
    if (raw[1] == '\0') {
        snprintf(out, out_size, "/");
        if (trailing_slash)
            *trailing_slash = true;
        return true;
    }
    size_t used = 0;
    out[used++] = '/';
    out[used] = '\0';
    size_t i = 1;
    bool first = true;
    for (;;) {
        char segment[HTTP_FILE_SEGMENT_MAX + 1];
        size_t slen = 0;
        while (raw[i] && raw[i] != '/') {
            unsigned char c;
            if (raw[i] == '%') {
                if (!isxdigit((unsigned char)raw[i + 1]) ||
                    !isxdigit((unsigned char)raw[i + 2]))
                    return false;
                char hex[3] = {raw[i + 1], raw[i + 2], 0};
                c = (unsigned char)strtol(hex, NULL, 16);
                i += 3;
            } else {
                c = (unsigned char)raw[i++];
            }
            if (c == 0 || c == '/' || c == '\\' || c < 0x20 || c == 0x7f)
                return false;
            if (slen >= HTTP_FILE_SEGMENT_MAX)
                return false;
            segment[slen++] = (char)c;
        }
        if (slen == 0)
            return false;
        segment[slen] = '\0';
        if ((slen == 1 && segment[0] == '.') ||
            (slen == 2 && segment[0] == '.' && segment[1] == '.'))
            return false;
        if (segment[slen - 1] == '.' || segment[slen - 1] == ' ')
            return false;
        if (file_name_is_hidden(segment) &&
            !(allow_internal_prefix && first && strcmp(segment, ".fiio-disc-host") == 0))
            return false;
        if (!first) {
            if (used + 1 >= out_size)
                return false;
            out[used++] = '/';
            out[used] = '\0';
        }
        first = false;
        if (used + slen >= out_size)
            return false;
        memcpy(out + used, segment, slen);
        used += slen;
        out[used] = '\0';
        if (raw[i] == '\0')
            break;
        ++i;
        if (raw[i] == '\0') {
            if (trailing_slash)
                *trailing_slash = true;
            break;
        }
        if (raw[i] == '/')
            return false;
    }
    return true;
}

static bool file_decode_card_path(const char *raw, char *out, size_t out_size,
                                  bool *trailing_slash)
{
    return file_decode_card_path_ex(raw, out, out_size, trailing_slash, false);
}

/* Finds a header value without silently truncating it. Returns 1 when the
 * value fits, 0 when the header is absent and -1 when it is too long. */
static int file_header_exact(const char *headers, const char *name,
                             char *out, size_t out_size)
{
    size_t name_length = strlen(name);
    const char *cursor = headers;
    while (*cursor) {
        const char *line_end = strstr(cursor, "\r\n");
        size_t line_length = line_end ? (size_t)(line_end - cursor) : strlen(cursor);
        if (line_length > name_length + 1 &&
            strncasecmp(cursor, name, name_length) == 0 &&
            cursor[name_length] == ':') {
            const char *value = cursor + name_length + 1;
            size_t length = line_length - name_length - 1;
            while (length && (*value == ' ' || *value == '\t')) {
                ++value;
                --length;
            }
            while (length && (value[length - 1] == ' ' || value[length - 1] == '\t'))
                --length;
            if (length + 1 > out_size)
                return -1;
            memcpy(out, value, length);
            out[length] = '\0';
            return 1;
        }
        if (!line_end)
            break;
        cursor = line_end + 2;
    }
    if (out_size)
        out[0] = '\0';
    return 0;
}

/* ---- Robust validators -------------------------------------------- */

static uint64_t file_hash_bytes(uint64_t hash, const void *data, size_t length)
{
    const unsigned char *p = data;
    for (size_t i = 0; i < length; ++i) {
        hash ^= p[i];
        hash *= 1099511628211ULL;
    }
    return hash;
}

static uint64_t file_hash_u64(uint64_t hash, uint64_t value)
{
    unsigned char bytes[8];
    for (int i = 0; i < 8; ++i)
        bytes[i] = (unsigned char)(value >> (i * 8));
    return file_hash_bytes(hash, bytes, sizeof(bytes));
}

static uint64_t file_stat_mtime_nsec(const struct stat *info)
{
#if defined(__APPLE__)
    return (uint64_t)info->st_mtimespec.tv_nsec;
#elif defined(__linux__) || defined(__GLIBC__) || defined(__CYGWIN__)
    return (uint64_t)info->st_mtim.tv_nsec;
#else
    (void)info;
    return 0;
#endif
}

static uint64_t file_stat_ctime_nsec(const struct stat *info)
{
#if defined(__APPLE__)
    return (uint64_t)info->st_ctimespec.tv_nsec;
#elif defined(__linux__) || defined(__GLIBC__) || defined(__CYGWIN__)
    return (uint64_t)info->st_ctim.tv_nsec;
#else
    (void)info;
    return 0;
#endif
}

/* Small bounded in-memory generation table. It guarantees that an HTTP write
 * changes the ETag even on a coarse-mtime filesystem when size and timestamp
 * happen to stay identical. Keys are path hashes; collisions only make a
 * validator more conservative. */
#define FILE_VERSION_SLOTS 256
static pthread_mutex_t file_version_lock = PTHREAD_MUTEX_INITIALIZER;
static uint64_t file_version_keys[FILE_VERSION_SLOTS];
static uint64_t file_version_values[FILE_VERSION_SLOTS];
static uint64_t file_version_sequence;

static uint64_t file_version_key(const char *path)
{
    uint64_t hash = file_hash_bytes(14695981039346656037ULL, path, strlen(path));
    return hash ? hash : 1;
}

static uint64_t file_version_lookup(const char *path)
{
    if (!path || !path[0])
        return 0;
    uint64_t key = file_version_key(path);
    uint64_t version = 0;
    pthread_mutex_lock(&file_version_lock);
    for (size_t i = 0; i < FILE_VERSION_SLOTS; ++i) {
        if (file_version_keys[i] == key) {
            version = file_version_values[i];
            break;
        }
    }
    pthread_mutex_unlock(&file_version_lock);
    return version;
}

static void file_version_bump(const char *path)
{
    if (!path || !path[0])
        return;
    uint64_t key = file_version_key(path);
    pthread_mutex_lock(&file_version_lock);
    uint64_t sequence = ++file_version_sequence;
    size_t slot = FILE_VERSION_SLOTS;
    for (size_t i = 0; i < FILE_VERSION_SLOTS; ++i) {
        if (file_version_keys[i] == key) {
            slot = i;
            break;
        }
        if (file_version_keys[i] == 0 && slot == FILE_VERSION_SLOTS)
            slot = i;
    }
    if (slot == FILE_VERSION_SLOTS) {
        slot = 0;
        for (size_t i = 1; i < FILE_VERSION_SLOTS; ++i) {
            if (file_version_values[i] < file_version_values[slot])
                slot = i;
        }
    }
    file_version_keys[slot] = key;
    file_version_values[slot] = sequence;
    pthread_mutex_unlock(&file_version_lock);
}

static void file_meta_hash_for_entry(uint64_t *hash, const struct stat *info,
                                     const char *vpath)
{
    *hash = file_hash_u64(*hash, (uint64_t)info->st_size);
    *hash = file_hash_u64(*hash, (uint64_t)info->st_ino);
    *hash = file_hash_u64(*hash, (uint64_t)info->st_mode);
    *hash = file_hash_u64(*hash, (uint64_t)info->st_mtime);
    *hash = file_hash_u64(*hash, file_stat_mtime_nsec(info));
    *hash = file_hash_u64(*hash, (uint64_t)info->st_ctime);
    *hash = file_hash_u64(*hash, file_stat_ctime_nsec(info));
    *hash = file_hash_u64(*hash, file_version_lookup(vpath));
}

static void file_format_etag(uint64_t hash, char prefix, char *out, size_t out_size)
{
    if (prefix)
        snprintf(out, out_size, "\"%c%016llx\"", prefix, (unsigned long long)hash);
    else
        snprintf(out, out_size, "\"%016llx\"", (unsigned long long)hash);
}

static void make_card_file_etag(const struct stat *info, const char *vpath,
                                char *out, size_t out_size)
{
    uint64_t hash = 14695981039346656037ULL;
    file_meta_hash_for_entry(&hash, info, vpath);
    file_format_etag(hash, 0, out, out_size);
}

static bool etag_header_is_star(const char *header)
{
    if (!header)
        return false;
    while (*header == ' ' || *header == '\t')
        ++header;
    size_t length = strlen(header);
    while (length && (header[length - 1] == ' ' || header[length - 1] == '\t'))
        --length;
    return length == 1 && header[0] == '*';
}

/* Strong comparison for If-Match. Weak validators never strong-match. */
static bool etag_matches_strong(const char *header, const char *etag)
{
    if (!header || !header[0] || !etag || !etag[0])
        return false;
    if (etag_header_is_star(header))
        return true;
    const char *p = header;
    while (*p) {
        while (*p == ' ' || *p == '\t' || *p == ',')
            ++p;
        if (!*p)
            break;
        if (*p == '*')
            return true;
        char token[128];
        size_t len = 0;
        while (*p && *p != ',' && len + 1 < sizeof(token))
            token[len++] = *p++;
        while (len > 0 && (token[len - 1] == ' ' || token[len - 1] == '\t'))
            --len;
        token[len] = '\0';
        if (len > 2 && token[0] == 'W' && token[1] == '/')
            continue;
        if (strcmp(token, etag) == 0)
            return true;
    }
    return false;
}

/* 0 when the guarded PUT may publish; 412 when the condition failed; 409 if
 * the target is a directory. A failed lstat is treated as a failed
 * precondition rather than risking an unguarded write. */
static int file_put_condition_status(const char *full_path, const char *vpath,
                                     const char *if_match, const char *if_none_match)
{
    bool has_match = if_match && if_match[0];
    bool has_none = if_none_match && if_none_match[0];
    if (!has_match && !has_none)
        return 0;
    struct stat info;
    int result = lstat(full_path, &info);
    bool exists = result == 0;
    if (result != 0 && errno != ENOENT)
        return 412;
    if (exists && S_ISDIR(info.st_mode))
        return 409;
    char etag[64] = "";
    if (exists && S_ISREG(info.st_mode))
        make_card_file_etag(&info, vpath, etag, sizeof(etag));
    if (has_match) {
        if (!exists || !S_ISREG(info.st_mode) || !etag[0] ||
            !etag_matches_strong(if_match, etag))
            return 412;
    }
    if (has_none) {
        if (exists && (!S_ISREG(info.st_mode) || !etag[0] ||
                       etag_matches(if_none_match, etag)))
            return 412;
    }
    return 0;
}

typedef struct {
    const char *if_match;
    const char *if_none_match;
    const char *vpath;
    bool skip_manifest;
} put_guard_t;

/* ---- Safe bidirectional path resolution --------------------------- */

/* Resolves a canonical card path under root without allowing any symlink in
 * the path. Returns 0 when the path is safe (even if the leaf is missing),
 * -1 for an invalid/unsafe path and -2 for an I/O error. */
static int file_resolve_card(const char *root, const char *vpath,
                             char *out, size_t out_size,
                             struct stat *info_out, bool *exists_out)
{
    if (!root || !vpath || !file_vpath_is_valid(vpath, true) ||
        !out || out_size == 0)
        return -1;
    if (exists_out)
        *exists_out = false;
    size_t root_len = strlen(root);
    size_t path_len = strlen(vpath);
    if (root_len + path_len + 1 > out_size)
        return -1;
    memcpy(out, root, root_len);
    size_t length = root_len;
    bool missing = false;
    bool found = false;
    struct stat found_info;
    memset(&found_info, 0, sizeof(found_info));
    if (strcmp(vpath, "/") == 0) {
        if (lstat(root, &found_info) != 0)
            return -2;
        if (!S_ISDIR(found_info.st_mode))
            return -1;
        out[length] = '\0';
        if (info_out) *info_out = found_info;
        if (exists_out) *exists_out = true;
        return 0;
    }
    const char *p = vpath + 1;
    while (*p) {
        const char *slash = strchr(p, '/');
        size_t part = slash ? (size_t)(slash - p) : strlen(p);
        if (part == 0 || part > HTTP_FILE_SEGMENT_MAX)
            return -1;
        if (length + 1 + part >= out_size)
            return -1;
        out[length++] = '/';
        memcpy(out + length, p, part);
        length += part;
        out[length] = '\0';
        if (!missing) {
            struct stat info;
            if (lstat(out, &info) == 0) {
                if (S_ISLNK(info.st_mode))
                    return -1;
                bool last = !slash || slash[1] == '\0';
                if (!last && !S_ISDIR(info.st_mode))
                    return -1;
                if (last) {
                    found = true;
                    found_info = info;
                }
            } else if (errno == ENOENT || errno == ENOTDIR) {
                missing = true;
            } else {
                return -2;
            }
        }
        if (!slash || slash[1] == '\0')
            break;
        p = slash + 1;
    }
    if (info_out && found)
        *info_out = found_info;
    if (exists_out)
        *exists_out = found;
    return 0;
}

static bool file_parent_vpath(const char *vpath, char *out, size_t out_size)
{
    if (!vpath || vpath[0] != '/' || strcmp(vpath, "/") == 0)
        return false;
    const char *slash = strrchr(vpath, '/');
    if (!slash)
        return false;
    size_t length = slash == vpath ? 1 : (size_t)(slash - vpath);
    if (length + 1 > out_size)
        return false;
    if (length == 1)
        out[0] = '/';
    else
        memcpy(out, vpath, length);
    out[length] = '\0';
    return true;
}

static bool file_path_is_same_or_descendant(const char *parent, const char *child)
{
    if (!parent || !child || strcmp(parent, "/") == 0)
        return false;
    size_t plen = strlen(parent);
    if (strncasecmp(parent, child, plen) != 0)
        return false;
    return child[plen] == '\0' || child[plen] == '/';
}

/* Checks whether parent_full contains any entry with the same name ignoring
 * ASCII case, mirroring a case-insensitive TF card even on a test ext4/tmpfs
 * share. Returns 1 on collision, 0 when absent and -1 on I/O errors. */
static int file_destination_collision(const char *parent_full, const char *leaf)
{
    DIR *directory = opendir(parent_full);
    if (!directory)
        return -1;
    int collision = 0;
    for (;;) {
        errno = 0;
        struct dirent *item = readdir(directory);
        if (!item) {
            if (errno)
                collision = -1;
            break;
        }
        if (strcmp(item->d_name, ".") == 0 || strcmp(item->d_name, "..") == 0)
            continue;
        if (strcasecmp(item->d_name, leaf) == 0) {
            collision = 1;
            break;
        }
    }
    closedir(directory);
    return collision;
}

static bool file_header_overwrite_f_ok(const char *headers)
{
    char value[32];
    int found = file_header_exact(headers, "Overwrite", value, sizeof(value));
    if (found == 0)
        return true;
    if (found < 0)
        return false;
    if (value[0] == '\0')
        return true;
    /* Strip any surrounding whitespace already handled by header helper. */
    return strcasecmp(value, "F") == 0;
}

static bool file_header_depth_infinity(const char *headers)
{
    char value[64];
    int found = file_header_exact(headers, "Depth", value, sizeof(value));
    return found == 1 && strcasecmp(value, "infinity") == 0;
}

static void buffer_json_string(text_buffer *buffer, const char *text)
{
    buffer_string(buffer, "\"");
    for (const unsigned char *p = (const unsigned char *)text; *p; ++p) {
        if (*p == '"' || *p == '\\') {
            char escape[3] = {'\\', (char)*p, 0};
            buffer_string(buffer, escape);
        } else if (*p < 0x20 || *p == 0x7f) {
            buffer_printf(buffer, "\\u%04x", (unsigned)*p);
        } else {
            buffer_append(buffer, (const char *)p, 1);
        }
    }
    buffer_string(buffer, "\"");
}
