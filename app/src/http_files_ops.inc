/* Native Host /files operations: shallow JSON listings, conditional upload
 * publication, safe MOVE/COPY, explicit recursive DELETE and MKCOL.
 * Included by http_server.c after move_without_replace(). */

typedef struct {
    char name[256];
    uint64_t size;
    uint64_t meta_hash;
    int64_t mtime;
    bool directory;
} file_list_entry;

static int file_compare_list_entries(const void *left, const void *right)
{
    const file_list_entry *a = left;
    const file_list_entry *b = right;
    if (a->directory != b->directory)
        return a->directory ? -1 : 1;
    int result = strcasecmp(a->name, b->name);
    if (result != 0)
        return result < 0 ? -1 : 1;
    result = strcmp(a->name, b->name);
    return result < 0 ? -1 : (result > 0 ? 1 : 0);
}

static bool file_collect_listing(const char *full_dir, const char *vpath,
                                 file_list_entry **out_entries, size_t *out_count)
{
    *out_entries = NULL;
    *out_count = 0;
    DIR *directory = opendir(full_dir);
    if (!directory)
        return false;
    size_t capacity = 64;
    size_t count = 0;
    file_list_entry *entries = malloc(capacity * sizeof(*entries));
    if (!entries) {
        closedir(directory);
        return false;
    }
    char *child = malloc(PATH_MAX);
    char *child_vpath = malloc(HTTP_FILE_VPATH_MAX);
    if (!child || !child_vpath) {
        free(child);
        free(child_vpath);
        free(entries);
        closedir(directory);
        return false;
    }
    bool ok = true;
    for (;;) {
        errno = 0;
        struct dirent *item = readdir(directory);
        if (!item) {
            if (errno)
                ok = false;
            break;
        }
        if (strcmp(item->d_name, ".") == 0 || strcmp(item->d_name, "..") == 0)
            continue;
        if (file_name_is_hidden(item->d_name))
            continue;
        size_t name_len = strlen(item->d_name);
        if (name_len == 0 || name_len > HTTP_FILE_SEGMENT_MAX) {
            ok = false;
            errno = ENAMETOOLONG;
            break;
        }
        int full_len = snprintf(child, PATH_MAX, "%s/%s", full_dir, item->d_name);
        int vp_len;
        if (strcmp(vpath, "/") == 0)
            vp_len = snprintf(child_vpath, HTTP_FILE_VPATH_MAX, "/%s", item->d_name);
        else
            vp_len = snprintf(child_vpath, HTTP_FILE_VPATH_MAX, "%s/%s", vpath, item->d_name);
        if (full_len < 0 || full_len >= PATH_MAX ||
            vp_len < 0 || vp_len >= HTTP_FILE_VPATH_MAX) {
            ok = false;
            errno = ENAMETOOLONG;
            break;
        }
        struct stat info;
        if (lstat(child, &info) != 0) {
            ok = false;
            break;
        }
        if (!S_ISREG(info.st_mode) && !S_ISDIR(info.st_mode))
            continue;
        if (count >= HTTP_FILE_LIST_MAX_ENTRIES) {
            ok = false;
            errno = ENOSPC;
            break;
        }
        if (count == capacity) {
            size_t next = capacity * 2;
            if (next > HTTP_FILE_LIST_MAX_ENTRIES)
                next = HTTP_FILE_LIST_MAX_ENTRIES;
            file_list_entry *grown = realloc(entries, next * sizeof(*entries));
            if (!grown) {
                ok = false;
                errno = ENOMEM;
                break;
            }
            entries = grown;
            capacity = next;
        }
        file_list_entry *entry = &entries[count];
        memcpy(entry->name, item->d_name, name_len + 1);
        entry->directory = S_ISDIR(info.st_mode);
        entry->size = (uint64_t)info.st_size;
        entry->mtime = (int64_t)info.st_mtime;
        uint64_t meta = 14695981039346656037ULL;
        meta = file_hash_u64(meta, entry->directory ? 1 : 0);
        file_meta_hash_for_entry(&meta, &info, child_vpath);
        entry->meta_hash = meta;
        ++count;
    }
    closedir(directory);
    free(child);
    free(child_vpath);
    if (!ok) {
        free(entries);
        return false;
    }
    if (count > 1)
        qsort(entries, count, sizeof(*entries), file_compare_list_entries);
    *out_entries = entries;
    *out_count = count;
    return true;
}

static bool handle_file_listing(struct http_server *server, int fd,
                                const char *root, const char *vpath,
                                const char *if_none_match, bool head_only,
                                bool keep_alive)
{
    char full[PATH_MAX];
    struct stat info;
    bool exists = false;
    int resolved = file_resolve_card(root, vpath, full, sizeof(full), &info, &exists);
    if (resolved == -1 || (resolved == 0 && !exists)) {
        send_simple_conn(fd, resolved == -1 ? 403 : 404,
                         resolved == -1 ? "Forbidden" : "Not Found",
                         resolved == -1 ? "Invalid card path." : "No such folder.", keep_alive);
        return keep_alive;
    }
    if (resolved == -2) {
        send_simple_conn(fd, 500, "Internal Server Error", "Cannot inspect this folder.", keep_alive);
        return keep_alive;
    }
    if (!S_ISDIR(info.st_mode)) {
        send_simple_conn(fd, 400, "Bad Request", "Not a directory.", keep_alive);
        return keep_alive;
    }
    file_list_entry *entries = NULL;
    size_t count = 0;
    if (!file_collect_listing(full, vpath, &entries, &count)) {
        send_simple_conn(fd, 500, "Internal Server Error",
                         "Cannot produce a complete folder listing.", keep_alive);
        return keep_alive;
    }
    uint64_t hash = 14695981039346656037ULL;
    hash = file_hash_u64(hash, (uint64_t)count);
    for (size_t i = 0; i < count; ++i) {
        hash = file_hash_bytes(hash, entries[i].name, strlen(entries[i].name));
        hash = file_hash_u64(hash, entries[i].meta_hash);
    }
    char etag[64];
    file_format_etag(hash, 'L', etag, sizeof(etag));
    char extra[160];
    snprintf(extra, sizeof(extra), "ETag: %s\r\nCache-Control: no-cache\r\n", etag);
    if (etag_matches(if_none_match, etag)) {
        send_status_conn(fd, 304, "Not Modified", NULL, 0, extra, keep_alive);
        note_response(server, 0, false, true, false, false);
        free(entries);
        return keep_alive;
    }
    char *path_buffer = malloc(HTTP_FILE_VPATH_MAX);
    if (!path_buffer) {
        free(entries);
        send_simple_conn(fd, 500, "Internal Server Error", "Out of memory.", keep_alive);
        return keep_alive;
    }
    text_buffer json = {0};
    if (count)
        buffer_reserve(&json, count * 96 + 32);
    buffer_string(&json, "{\"entries\":[");
    bool build_ok = !json.failed;
    for (size_t i = 0; i < count && build_ok; ++i) {
        const file_list_entry *entry = &entries[i];
        if (i)
            buffer_string(&json, ",");
        buffer_string(&json, "{\"name\":");
        buffer_json_string(&json, entry->name);
        buffer_string(&json, ",\"path\":");
        int path_length;
        if (strcmp(vpath, "/") == 0)
            path_length = snprintf(path_buffer, HTTP_FILE_VPATH_MAX, "/%s", entry->name);
        else
            path_length = snprintf(path_buffer, HTTP_FILE_VPATH_MAX, "%s/%s", vpath, entry->name);
        if (path_length < 0 || path_length >= HTTP_FILE_VPATH_MAX) {
            build_ok = false;
            break;
        }
        buffer_json_string(&json, path_buffer);
        buffer_printf(&json,
                      ",\"is_dir\":%d,\"size\":%llu,\"mtime\":%lld}",
                      entry->directory ? 1 : 0,
                      (unsigned long long)entry->size,
                      (long long)entry->mtime);
        build_ok = !json.failed;
    }
    free(path_buffer);
    if (build_ok)
        buffer_string(&json, "]}");
    free(entries);
    if (!build_ok || json.failed || !json.data) {
        free(json.data);
        send_simple_conn(fd, 500, "Internal Server Error", "Out of memory.", keep_alive);
        return keep_alive;
    }
    send_status_conn(fd, 200, "OK", "application/json", (long long)json.length,
                     extra, keep_alive);
    bool ok = true;
    if (!head_only && send_all(fd, json.data, json.length) < 0)
        ok = false;
    else if (!head_only)
        transfer_stats_count_download((uint64_t)json.length);
    note_response(server, head_only ? 0 : (uint64_t)json.length, false, false, false, false);
    free(json.data);
    return ok && keep_alive;
}

/* ---- Recursive helpers (bounded depth/count, heap path strings) ---- */

static bool file_remove_entry(const char *path, int depth, int max_depth,
                              size_t *count, size_t max_entries, bool *changed)
{
    if (depth > max_depth) {
        errno = ELOOP;
        return false;
    }
    struct stat info;
    if (lstat(path, &info) != 0)
        return false;
    if (++*count > max_entries) {
        errno = ENOSPC;
        return false;
    }
    if (!S_ISDIR(info.st_mode)) {
        if (unlink(path) != 0)
            return false;
        if (changed)
            *changed = true;
        return true;
    }
    DIR *directory = opendir(path);
    if (!directory)
        return false;
    bool ok = true;
    int saved = 0;
    for (;;) {
        errno = 0;
        struct dirent *item = readdir(directory);
        if (!item) {
            if (errno) {
                ok = false;
                saved = errno;
            }
            break;
        }
        if (strcmp(item->d_name, ".") == 0 || strcmp(item->d_name, "..") == 0)
            continue;
        size_t plen = strlen(path);
        size_t nlen = strlen(item->d_name);
        if (plen + nlen + 2 > (size_t)PATH_MAX) {
            ok = false;
            saved = ENAMETOOLONG;
            break;
        }
        char *child = malloc(plen + nlen + 2);
        if (!child) {
            ok = false;
            saved = ENOMEM;
            break;
        }
        memcpy(child, path, plen);
        child[plen] = '/';
        memcpy(child + plen + 1, item->d_name, nlen + 1);
        bool removed = file_remove_entry(child, depth + 1, max_depth, count, max_entries,
                                         changed);
        if (!removed) {
            ok = false;
            saved = errno;
        }
        free(child);
        if (!ok)
            break;
    }
    closedir(directory);
    if (!ok) {
        errno = saved;
        return false;
    }
    if (rmdir(path) != 0)
        return false;
    if (changed)
        *changed = true;
    return true;
}

static void file_cleanup_path(const char *path)
{
    size_t count = 0;
    (void)file_remove_entry(path, 0, 128, &count, 100000, NULL);
}

static bool file_copy_contents(int in, int out)
{
    char *buffer = malloc(HTTP_COPY_SIZE);
    if (!buffer) {
        errno = ENOMEM;
        return false;
    }
    bool ok = true;
    int saved = 0;
    for (;;) {
        ssize_t got = read(in, buffer, HTTP_COPY_SIZE);
        if (got < 0) {
            if (errno == EINTR)
                continue;
            ok = false;
            saved = errno;
            break;
        }
        if (got == 0)
            break;
        const char *cursor = buffer;
        size_t left = (size_t)got;
        while (left > 0) {
            ssize_t produced = write(out, cursor, left);
            if (produced < 0) {
                if (errno == EINTR)
                    continue;
                ok = false;
                saved = errno;
                break;
            }
            if (produced == 0) {
                ok = false;
                saved = ENOSPC;
                break;
            }
            cursor += produced;
            left -= (size_t)produced;
        }
        if (!ok)
            break;
    }
    free(buffer);
    if (!ok)
        errno = saved;
    return ok;
}

static int file_open_readonly(const char *path)
{
    int flags = O_RDONLY | O_CLOEXEC;
#ifdef O_NOFOLLOW
    flags |= O_NOFOLLOW;
#endif
    return open(path, flags);
}

static bool file_copy_regular(const char *src, const char *dst,
                              const struct stat *source_info)
{
    int in = file_open_readonly(src);
    if (in < 0)
        return false;
    int out = open(dst, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0644);
    if (out < 0) {
        int error = errno;
        close(in);
        errno = error;
        return false;
    }
    bool ok = file_copy_contents(in, out);
    int saved = errno;
    if (ok) {
        mode_t mode = source_info ? (source_info->st_mode & 0777) : 0644;
        if (mode)
            (void)fchmod(out, mode);
    }
    if (close(out) != 0 && ok) {
        ok = false;
        saved = errno;
    }
    if (close(in) != 0 && ok) {
        ok = false;
        saved = errno;
    }
    if (!ok) {
        unlink(dst);
        errno = saved;
    }
    return ok;
}

static bool file_copy_entry(const char *src, const char *dst, int depth,
                            size_t *count, size_t max_entries);

static bool file_copy_directory_contents(const char *src, const char *dst, int depth,
                                         size_t *count, size_t max_entries)
{
    if (depth > HTTP_FILE_TREE_MAX_DEPTH) {
        errno = ELOOP;
        return false;
    }
    DIR *directory = opendir(src);
    if (!directory)
        return false;
    bool ok = true;
    int saved = 0;
    for (;;) {
        errno = 0;
        struct dirent *item = readdir(directory);
        if (!item) {
            if (errno) {
                ok = false;
                saved = errno;
            }
            break;
        }
        if (strcmp(item->d_name, ".") == 0 || strcmp(item->d_name, "..") == 0)
            continue;
        if (file_name_is_hidden(item->d_name))
            continue;
        size_t slen = strlen(src);
        size_t dlen = strlen(dst);
        size_t nlen = strlen(item->d_name);
        if (slen + nlen + 2 > (size_t)PATH_MAX ||
            dlen + nlen + 2 > (size_t)PATH_MAX) {
            ok = false;
            saved = ENAMETOOLONG;
            break;
        }
        char *child_src = malloc(slen + nlen + 2);
        char *child_dst = malloc(dlen + nlen + 2);
        if (!child_src || !child_dst) {
            free(child_src);
            free(child_dst);
            ok = false;
            saved = ENOMEM;
            break;
        }
        memcpy(child_src, src, slen);
        child_src[slen] = '/';
        memcpy(child_src + slen + 1, item->d_name, nlen + 1);
        memcpy(child_dst, dst, dlen);
        child_dst[dlen] = '/';
        memcpy(child_dst + dlen + 1, item->d_name, nlen + 1);
        bool copied = file_copy_entry(child_src, child_dst, depth + 1, count, max_entries);
        if (!copied) {
            ok = false;
            saved = errno;
        }
        free(child_src);
        free(child_dst);
        if (!ok)
            break;
    }
    closedir(directory);
    if (!ok)
        errno = saved;
    return ok;
}

static bool file_copy_entry(const char *src, const char *dst, int depth,
                            size_t *count, size_t max_entries)
{
    if (depth > HTTP_FILE_TREE_MAX_DEPTH) {
        errno = ELOOP;
        return false;
    }
    struct stat info;
    if (lstat(src, &info) != 0)
        return false;
    if (S_ISLNK(info.st_mode)) {
        errno = ELOOP;
        return false;
    }
    if (++*count > max_entries) {
        errno = ENOSPC;
        return false;
    }
    if (S_ISREG(info.st_mode))
        return file_copy_regular(src, dst, &info);
    if (!S_ISDIR(info.st_mode)) {
        errno = EINVAL;
        return false;
    }
    mode_t mode = info.st_mode & 0777;
    if (mkdir(dst, mode ? mode : 0755) != 0)
        return false;
    return file_copy_directory_contents(src, dst, depth, count, max_entries);
}

static bool file_make_copy_template(const char *dest_full, char *out, size_t out_size)
{
    const char *slash = strrchr(dest_full, '/');
    if (!slash)
        return false;
    int written;
    if (slash == dest_full)
        written = snprintf(out, out_size, "/.fiio-copy-XXXXXX");
    else
        written = snprintf(out, out_size, "%.*s/.fiio-copy-XXXXXX",
                           (int)(slash - dest_full), dest_full);
    return written > 0 && (size_t)written < out_size;
}

/* ---- MOVE / COPY --------------------------------------------------- */

static bool handle_file_move_copy(struct http_server *server, int fd,
                                  const char *root, const char *src_vpath,
                                  const char *request_headers, bool copy_mode,
                                  bool keep_alive)
{
    (void)server;
    if (strcmp(src_vpath, "/") == 0) {
        send_simple_conn(fd, 403, "Forbidden", "The share root cannot be changed.", keep_alive);
        return keep_alive;
    }
    if (!file_header_overwrite_f_ok(request_headers)) {
        send_simple_conn(fd, 400, "Bad Request", "Overwrite: F is required.", keep_alive);
        return keep_alive;
    }
    size_t raw_capacity = HTTP_FILE_VPATH_MAX * 3 + 64;
    char *dest_raw = malloc(raw_capacity);
    if (!dest_raw) {
        send_simple_conn(fd, 500, "Internal Server Error", "Out of memory.", keep_alive);
        return keep_alive;
    }
    int dest_header = file_header_exact(request_headers, "Destination", dest_raw, raw_capacity);
    if (dest_header <= 0 || strncmp(dest_raw, "/files/", 7) != 0 ||
        strpbrk(dest_raw, "?#") != NULL) {
        free(dest_raw);
        send_simple_conn(fd, dest_header < 0 ? 414 : 400,
                         dest_header < 0 ? "URI Too Long" : "Bad Request",
                         "Use a same-share /files/ Destination.", keep_alive);
        return keep_alive;
    }
    char dest_vpath[HTTP_FILE_VPATH_MAX];
    bool dest_trailing = false;
    bool decoded = file_decode_card_path(dest_raw + 6, dest_vpath, sizeof(dest_vpath),
                                         &dest_trailing);
    free(dest_raw);
    if (!decoded || dest_trailing || strcmp(dest_vpath, "/") == 0) {
        send_simple_conn(fd, 403, "Forbidden", "Invalid destination card path.", keep_alive);
        return keep_alive;
    }
    if (strcasecmp(src_vpath, dest_vpath) == 0) {
        send_simple_conn(fd, 412, "Precondition Failed", "Destination already exists.", keep_alive);
        return keep_alive;
    }
    if (file_path_is_same_or_descendant(src_vpath, dest_vpath)) {
        send_simple_conn(fd, 409, "Conflict",
                         copy_mode ? "Cannot copy a folder inside itself."
                                   : "Cannot move a folder inside itself.", keep_alive);
        return keep_alive;
    }
    char full_src[PATH_MAX];
    struct stat src_info;
    bool src_exists = false;
    int src_result = file_resolve_card(root, src_vpath, full_src, sizeof(full_src),
                                       &src_info, &src_exists);
    if (src_result == -1) {
        send_simple_conn(fd, 403, "Forbidden", "Invalid source card path.", keep_alive);
        return keep_alive;
    }
    if (src_result == -2) {
        send_simple_conn(fd, 500, "Internal Server Error", "Cannot inspect the source.", keep_alive);
        return keep_alive;
    }
    if (!src_exists) {
        send_simple_conn(fd, 404, "Not Found", "No such file or folder.", keep_alive);
        return keep_alive;
    }
    if (!S_ISREG(src_info.st_mode) && !S_ISDIR(src_info.st_mode)) {
        send_simple_conn(fd, 403, "Forbidden", "Links and special files cannot be changed.", keep_alive);
        return keep_alive;
    }
    char full_dest[PATH_MAX];
    bool dest_exists = false;
    int dest_result = file_resolve_card(root, dest_vpath, full_dest, sizeof(full_dest),
                                        NULL, &dest_exists);
    if (dest_result == -1) {
        send_simple_conn(fd, 403, "Forbidden", "Invalid destination card path.", keep_alive);
        return keep_alive;
    }
    if (dest_result == -2) {
        send_simple_conn(fd, 500, "Internal Server Error", "Cannot inspect the destination.", keep_alive);
        return keep_alive;
    }
    if (dest_exists) {
        send_simple_conn(fd, 412, "Precondition Failed", "Destination already exists.", keep_alive);
        return keep_alive;
    }
    char parent_vpath[HTTP_FILE_VPATH_MAX];
    if (!file_parent_vpath(dest_vpath, parent_vpath, sizeof(parent_vpath))) {
        send_simple_conn(fd, 403, "Forbidden", "Invalid destination parent.", keep_alive);
        return keep_alive;
    }
    char parent_full[PATH_MAX];
    struct stat parent_info;
    bool parent_exists = false;
    int parent_result = file_resolve_card(root, parent_vpath, parent_full, sizeof(parent_full),
                                          &parent_info, &parent_exists);
    if (parent_result == -1) {
        send_simple_conn(fd, 403, "Forbidden", "Invalid destination parent.", keep_alive);
        return keep_alive;
    }
    if (parent_result == -2) {
        send_simple_conn(fd, 500, "Internal Server Error", "Cannot inspect the destination parent.", keep_alive);
        return keep_alive;
    }
    if (!parent_exists || !S_ISDIR(parent_info.st_mode)) {
        send_simple_conn(fd, 409, "Conflict", "Destination folder is missing.", keep_alive);
        return keep_alive;
    }
    const char *dest_leaf = strrchr(dest_vpath, '/');
    dest_leaf = dest_leaf ? dest_leaf + 1 : dest_vpath;
    int collision = file_destination_collision(parent_full, dest_leaf);
    if (collision == -1) {
        send_simple_conn(fd, 500, "Internal Server Error", "Cannot inspect destination folder.", keep_alive);
        return keep_alive;
    }
    if (collision == 1) {
        send_simple_conn(fd, 412, "Precondition Failed", "Destination already exists.", keep_alive);
        return keep_alive;
    }

    if (!copy_mode) {
        pthread_mutex_lock(&publish_lock);
        struct stat recheck_src;
        struct stat recheck_parent;
        int recheck_collision = 1;
        if (lstat(full_src, &recheck_src) == 0 &&
            !S_ISLNK(recheck_src.st_mode) &&
            lstat(parent_full, &recheck_parent) == 0 &&
            S_ISDIR(recheck_parent.st_mode)) {
            recheck_collision = file_destination_collision(parent_full, dest_leaf);
        }
        if (recheck_collision != 0) {
            pthread_mutex_unlock(&publish_lock);
            send_simple_conn(fd, recheck_collision == 1 ? 412 : 500,
                             recheck_collision == 1 ? "Precondition Failed" : "Internal Server Error",
                             recheck_collision == 1 ? "Destination already exists."
                                                    : "Cannot inspect destination folder.",
                             keep_alive);
            return keep_alive;
        }
        int error = move_without_replace(full_src, full_dest);
        if (error == 0) {
            file_version_bump(src_vpath);
            file_version_bump(dest_vpath);
        }
        pthread_mutex_unlock(&publish_lock);
        if (error == 0) {
            manifest_cache_changed(src_vpath, dest_vpath);
            send_status_conn(fd, 201, "Created", NULL, 0, NULL, keep_alive);
        } else if (error == EEXIST || error == ENOTEMPTY || error == ENOTDIR) {
            send_simple_conn(fd, 412, "Precondition Failed", "Destination already exists.", keep_alive);
        } else {
            send_simple_conn(fd, error == ENOENT ? 404 : 409,
                             error == ENOENT ? "Not Found" : "Conflict",
                             strerror(error), keep_alive);
        }
        return keep_alive;
    }

    /* COPY: build a hidden sibling temporary tree, then publish it without
     * replacement. Any failure removes the temporary tree. */
    char temp_path[PATH_MAX];
    if (!file_make_copy_template(full_dest, temp_path, sizeof(temp_path))) {
        send_simple_conn(fd, 400, "Bad Request", "Destination path is too long.", keep_alive);
        return keep_alive;
    }
    bool is_directory = S_ISDIR(src_info.st_mode);
    int temp_fd = -1;
    if (is_directory) {
        if (!mkdtemp(temp_path)) {
            send_simple_conn(fd, 500, "Internal Server Error", "Cannot create a temporary folder.", keep_alive);
            return keep_alive;
        }
    } else {
        temp_fd = mkstemp(temp_path);
        if (temp_fd < 0) {
            send_simple_conn(fd, 500, "Internal Server Error", "Cannot create a temporary file.", keep_alive);
            return keep_alive;
        }
        (void)fchmod(temp_fd, 0644);
    }
    bool copied = true;
    int copy_error = 0;
    size_t tree_count = 0;
    if (is_directory) {
        /* The temporary directory itself is not published; copy its source
         * contents directly into it so the rename publishes the whole tree. */
        tree_count = 1;
        if (!file_copy_directory_contents(full_src, temp_path, 0, &tree_count,
                                          HTTP_FILE_TREE_MAX_ENTRIES)) {
            copied = false;
            copy_error = errno;
        } else {
            mode_t mode = src_info.st_mode & 0777;
            (void)chmod(temp_path, mode ? mode : 0755);
        }
    } else {
        int source_fd = file_open_readonly(full_src);
        if (source_fd < 0) {
            copied = false;
            copy_error = errno;
        } else {
            copied = file_copy_contents(source_fd, temp_fd);
            copy_error = errno;
            if (close(source_fd) != 0 && copied) {
                copied = false;
                copy_error = errno;
            }
            mode_t mode = src_info.st_mode & 0777;
            if (mode)
                (void)fchmod(temp_fd, mode);
        }
        if (close(temp_fd) != 0 && copied) {
            copied = false;
            copy_error = errno;
        }
    }
    if (!copied) {
        if (is_directory)
            file_cleanup_path(temp_path);
        else
            unlink(temp_path);
        send_simple_conn(fd, copy_error == ENOSPC ? 507 : 500,
                         copy_error == ENOSPC ? "Insufficient Storage" : "Internal Server Error",
                         "Cannot copy this item completely.", keep_alive);
        return keep_alive;
    }
    pthread_mutex_lock(&publish_lock);
    int publish_collision = file_destination_collision(parent_full, dest_leaf);
    int publish_error = 0;
    if (publish_collision != 0) {
        publish_error = publish_collision == 1 ? EEXIST : EIO;
    } else {
        publish_error = move_without_replace(temp_path, full_dest);
    }
    if (publish_error == 0)
        file_version_bump(dest_vpath);
    pthread_mutex_unlock(&publish_lock);
    if (publish_error != 0) {
        if (is_directory)
            file_cleanup_path(temp_path);
        else
            unlink(temp_path);
        if (publish_error == EEXIST || publish_error == ENOTEMPTY || publish_error == ENOTDIR)
            send_simple_conn(fd, 412, "Precondition Failed", "Destination already exists.", keep_alive);
        else
            send_simple_conn(fd, 500, "Internal Server Error", "Cannot publish the copied item.", keep_alive);
        return keep_alive;
    }
    manifest_cache_changed(dest_vpath, NULL);
    send_status_conn(fd, 201, "Created", NULL, 0, NULL, keep_alive);
    return keep_alive;
}

/* ---- DELETE / MKCOL ------------------------------------------------ */

static bool handle_file_delete(int fd, const char *root, const char *vpath,
                               const char *request_headers, bool keep_alive)
{
    if (strcmp(vpath, "/") == 0) {
        send_simple_conn(fd, 403, "Forbidden", "The share root cannot be removed.", keep_alive);
        return keep_alive;
    }
    char full[PATH_MAX];
    struct stat info;
    bool exists = false;
    int result = file_resolve_card(root, vpath, full, sizeof(full), &info, &exists);
    if (result == -1) {
        send_simple_conn(fd, 403, "Forbidden", "Invalid card path.", keep_alive);
        return keep_alive;
    }
    if (result == -2) {
        send_simple_conn(fd, 500, "Internal Server Error", "Cannot inspect this item.", keep_alive);
        return keep_alive;
    }
    if (!exists) {
        send_simple_conn(fd, 404, "Not Found", "No such file or folder.", keep_alive);
        return keep_alive;
    }
    bool depth_infinity = file_header_depth_infinity(request_headers);
    bool changed = false;
    if (S_ISDIR(info.st_mode)) {
        pthread_mutex_lock(&publish_lock);
        int empty_result = rmdir(full);
        if (empty_result == 0) {
            changed = true;
        } else if (errno == ENOTEMPTY || errno == EEXIST) {
            if (!depth_infinity) {
                pthread_mutex_unlock(&publish_lock);
                send_simple_conn(fd, 409, "Conflict",
                                 "Removing a non-empty folder requires Depth: infinity.", keep_alive);
                return keep_alive;
            }
            size_t count = 0;
            bool removed_any = false;
            bool removed = file_remove_entry(full, 0, HTTP_FILE_TREE_MAX_DEPTH,
                                             &count, HTTP_FILE_TREE_MAX_ENTRIES,
                                             &removed_any);
            if (removed) {
                changed = true;
            } else {
                int saved = errno;
                /* Some children may already be gone; invalidate so readers
                 * never rely on a stale view after an incomplete operation. */
                pthread_mutex_unlock(&publish_lock);
                if (removed_any) {
                    file_version_bump(vpath);
                    manifest_cache_changed(vpath, NULL);
                }
                send_simple_conn(fd, saved == ENOSPC ? 507 : 500,
                                 saved == ENOSPC ? "Insufficient Storage" : "Internal Server Error",
                                 "Folder removal was incomplete.", keep_alive);
                return keep_alive;
            }
        } else if (errno == ENOENT) {
            pthread_mutex_unlock(&publish_lock);
            send_simple_conn(fd, 404, "Not Found", "No such file or folder.", keep_alive);
            return keep_alive;
        } else {
            int saved = errno;
            pthread_mutex_unlock(&publish_lock);
            send_simple_conn(fd, saved == EACCES || saved == EPERM || saved == EROFS ? 403 : 409,
                             saved == EACCES || saved == EPERM || saved == EROFS ? "Forbidden" : "Conflict",
                             strerror(saved), keep_alive);
            return keep_alive;
        }
        pthread_mutex_unlock(&publish_lock);
    } else {
        if (!S_ISREG(info.st_mode)) {
            send_simple_conn(fd, 403, "Forbidden", "Links and special files cannot be removed.", keep_alive);
            return keep_alive;
        }
        pthread_mutex_lock(&publish_lock);
        int removed = unlink(full);
        int saved = errno;
        if (removed == 0) {
            changed = true;
            file_version_bump(vpath);
        }
        pthread_mutex_unlock(&publish_lock);
        if (!changed) {
            send_simple_conn(fd, saved == ENOENT ? 404 : (saved == EACCES || saved == EPERM || saved == EROFS ? 403 : 409),
                             saved == ENOENT ? "Not Found" : (saved == EACCES || saved == EPERM || saved == EROFS ? "Forbidden" : "Conflict"),
                             strerror(saved), keep_alive);
            return keep_alive;
        }
    }
    if (changed) {
        if (S_ISDIR(info.st_mode))
            file_version_bump(vpath);
        manifest_cache_changed(vpath, NULL);
    }
    send_status_conn(fd, 204, "No Content", NULL, 0, NULL, keep_alive);
    return keep_alive;
}

static bool handle_file_mkcol(int fd, const char *root, const char *vpath,
                              bool keep_alive)
{
    if (strcmp(vpath, "/") == 0) {
        send_simple_conn(fd, 403, "Forbidden", "The share root already exists.", keep_alive);
        return keep_alive;
    }
    char full[PATH_MAX];
    struct stat info;
    bool exists = false;
    int result = file_resolve_card(root, vpath, full, sizeof(full), &info, &exists);
    if (result == -1) {
        send_simple_conn(fd, 403, "Forbidden", "Invalid card path.", keep_alive);
        return keep_alive;
    }
    if (result == -2) {
        send_simple_conn(fd, 500, "Internal Server Error", "Cannot inspect this folder.", keep_alive);
        return keep_alive;
    }
    if (exists) {
        send_simple_conn(fd, 405, "Method Not Allowed", "That name already exists.", keep_alive);
        return keep_alive;
    }
    char parent_vpath[HTTP_FILE_VPATH_MAX];
    if (!file_parent_vpath(vpath, parent_vpath, sizeof(parent_vpath))) {
        send_simple_conn(fd, 403, "Forbidden", "Invalid parent folder.", keep_alive);
        return keep_alive;
    }
    char parent_full[PATH_MAX];
    struct stat parent_info;
    bool parent_exists = false;
    int parent_result = file_resolve_card(root, parent_vpath, parent_full, sizeof(parent_full),
                                          &parent_info, &parent_exists);
    if (parent_result == -1) {
        send_simple_conn(fd, 403, "Forbidden", "Invalid parent folder.", keep_alive);
        return keep_alive;
    }
    if (parent_result == -2) {
        send_simple_conn(fd, 500, "Internal Server Error", "Cannot inspect parent folder.", keep_alive);
        return keep_alive;
    }
    if (!parent_exists || !S_ISDIR(parent_info.st_mode)) {
        send_simple_conn(fd, 409, "Conflict", "Parent folder is missing.", keep_alive);
        return keep_alive;
    }
    pthread_mutex_lock(&publish_lock);
    errno = 0;
    int created = mkdir(full, 0755);
    int saved = errno;
    if (created == 0)
        file_version_bump(vpath);
    pthread_mutex_unlock(&publish_lock);
    if (created == 0) {
        if (!file_vpath_is_internal(vpath))
            manifest_cache_changed(vpath, NULL);
        send_status_conn(fd, 201, "Created", NULL, 0, NULL, keep_alive);
    } else if (saved == EEXIST) {
        send_simple_conn(fd, 405, "Method Not Allowed", "That name already exists.", keep_alive);
    } else if (saved == ENOENT) {
        send_simple_conn(fd, 409, "Conflict", "Parent folder is missing.", keep_alive);
    } else {
        send_simple_conn(fd, saved == EACCES || saved == EPERM || saved == EROFS ? 403 : 409,
                         saved == EACCES || saved == EPERM || saved == EROFS ? "Forbidden" : "Conflict",
                         strerror(saved), keep_alive);
    }
    return keep_alive;
}

/* ---- /files route dispatcher -------------------------------------- */

static bool handle_file_route(struct http_server *server, int fd, const char *root,
                              const char *target, const char *query,
                              const char *method, const char *request_headers,
                              const char *if_none_match, const char *range,
                              long long body_length, const char *buffered_body,
                              size_t buffered_body_length, size_t *consumed_body,
                              bool head_only, bool keep_alive)
{
    bool is_get_or_head = !strcmp(method, "GET") || !strcmp(method, "HEAD");
    bool is_put = strcmp(method, "PUT") == 0;
    bool reject_keep_alive = is_put ? false : keep_alive;
    /* Non-PUT operations have no request body in this API. Close rather than
     * leave unread bytes in a keep-alive stream if a client sends one. */
    if (!is_get_or_head && !is_put && body_length > 0)
        keep_alive = false;
    if (strcmp(target, "/files") == 0) {
        if (is_get_or_head) {
            text_buffer location = {0};
            buffer_string(&location, "Location: /files/");
            if (query && query[0]) {
                buffer_string(&location, "?");
                buffer_string(&location, query);
            }
            buffer_string(&location, "\r\n");
            if (location.failed || !location.data) {
                free(location.data);
                send_simple_conn(fd, 500, "Internal Server Error", "Out of memory.", false);
                return false;
            }
            send_status_conn(fd, 301, "Moved Permanently", NULL, 0, location.data, keep_alive);
            free(location.data);
            return keep_alive;
        }
        send_simple_conn(fd, 403, "Forbidden", "The share root cannot be changed.",
                         reject_keep_alive);
        return reject_keep_alive;
    }
    if (strncmp(target, "/files/", 7) != 0) {
        send_simple_conn(fd, 403, "Forbidden", "Invalid card path.", reject_keep_alive);
        return reject_keep_alive;
    }
    char vpath[HTTP_FILE_VPATH_MAX];
    bool trailing = false;
    if (!file_decode_card_path_ex(target + 6, vpath, sizeof(vpath), &trailing, true)) {
        send_simple_conn(fd, 403, "Forbidden", "Invalid card path.", reject_keep_alive);
        return reject_keep_alive;
    }
    const char *internal_root = "/.fiio-disc-host";
    size_t internal_root_len = strlen(internal_root);
    bool is_internal_request = strcmp(vpath, internal_root) == 0 ||
        (strncmp(vpath, internal_root, internal_root_len) == 0 &&
         vpath[internal_root_len] == '/');
    if (is_internal_request &&
        !file_route_allows_internal(method, vpath, trailing)) {
        send_simple_conn(fd, 403, "Forbidden", "Hidden path is not available.",
                         reject_keep_alive);
        return reject_keep_alive;
    }
    if (is_get_or_head) {
        char full[PATH_MAX];
        struct stat info;
        bool exists = false;
        int result = file_resolve_card(root, vpath, full, sizeof(full), &info, &exists);
        if (result == -1) {
            send_simple_conn(fd, 403, "Forbidden", "Invalid card path.", keep_alive);
            return keep_alive;
        }
        if (result == -2) {
            send_simple_conn(fd, 500, "Internal Server Error", "Cannot inspect this path.", keep_alive);
            return keep_alive;
        }
        if (!exists) {
            send_simple_conn(fd, 404, "Not Found", "No such file or folder.", keep_alive);
            return keep_alive;
        }
        if (S_ISDIR(info.st_mode)) {
            if (!trailing) {
                text_buffer location = {0};
                buffer_string(&location, "Location: ");
                buffer_string(&location, target);
                buffer_string(&location, "/");
                if (query && query[0]) {
                    buffer_string(&location, "?");
                    buffer_string(&location, query);
                }
                buffer_string(&location, "\r\n");
                if (location.failed || !location.data) {
                    free(location.data);
                    send_simple_conn(fd, 500, "Internal Server Error", "Out of memory.", false);
                    return false;
                }
                send_status_conn(fd, 301, "Moved Permanently", NULL, 0, location.data, keep_alive);
                free(location.data);
                return keep_alive;
            }
            if (query_has_flag(query, "list"))
                return handle_file_listing(server, fd, root, vpath, if_none_match,
                                           head_only, keep_alive);
            char dir_vpath[HTTP_FILE_VPATH_MAX + 2];
            if (strcmp(vpath, "/") == 0)
                snprintf(dir_vpath, sizeof(dir_vpath), "/");
            else
                snprintf(dir_vpath, sizeof(dir_vpath), "%s/", vpath);
            text_buffer html = {0};
            render_listing(&html, dir_vpath, full);
            bool ok = true;
            if (html.data && !html.failed) {
                send_status_conn(fd, 200, "OK", "text/html; charset=utf-8",
                                 (long long)html.length, "Cache-Control: no-store\r\n",
                                 keep_alive);
                if (!head_only && send_all(fd, html.data, html.length) < 0)
                    ok = false;
                else
                    note_response(server, head_only ? 0 : (uint64_t)html.length,
                                  false, false, false, false);
            } else {
                send_simple_conn(fd, 500, "Internal Server Error",
                                 "Cannot build the listing.", keep_alive);
            }
            free(html.data);
            return ok && keep_alive;
        }
        if (!S_ISREG(info.st_mode)) {
            send_simple_conn(fd, 404, "Not Found", "No such file or folder.", keep_alive);
            return keep_alive;
        }
        if (query_has_flag(query, "list")) {
            send_simple_conn(fd, 400, "Bad Request", "Not a directory.", keep_alive);
            return keep_alive;
        }
        serve_opts_t opts = {
            .range = range,
            .if_none_match = if_none_match,
            .cache_control = "private, no-cache",
            .etag_path = vpath,
            .head_only = head_only,
            .keep_alive = keep_alive,
            .allow_gzip = false,
            .client_accepts_gzip = false,
        };
        return serve_file_ex(server, fd, full, &opts);
    }

    if (strcmp(method, "PUT") == 0) {
        if (trailing || strcmp(vpath, "/") == 0) {
            send_simple_conn(fd, 403, "Forbidden", "Invalid file path.", false);
            return false;
        }
        char if_match[256];
        char if_none[256];
        int match_header = file_header_exact(request_headers, "If-Match", if_match, sizeof(if_match));
        int none_header = file_header_exact(request_headers, "If-None-Match", if_none, sizeof(if_none));
        if (match_header < 0 || none_header < 0) {
            send_simple_conn(fd, 400, "Bad Request", "Validator header is too long.", false);
            return false;
        }
        char full[PATH_MAX];
        struct stat info;
        bool exists = false;
        int result = file_resolve_card(root, vpath, full, sizeof(full), &info, &exists);
        if (result == -1) {
            send_simple_conn(fd, 403, "Forbidden", "Invalid card path.", false);
            return false;
        }
        if (result == -2) {
            send_simple_conn(fd, 500, "Internal Server Error", "Cannot inspect this path.", false);
            return false;
        }
        if (exists && S_ISDIR(info.st_mode)) {
            send_simple_conn(fd, 409, "Conflict", "That name is a directory.", false);
            return false;
        }
        if (exists && !S_ISREG(info.st_mode)) {
            send_simple_conn(fd, 403, "Forbidden", "That name is not a regular file.", false);
            return false;
        }
        char parent_vpath[HTTP_FILE_VPATH_MAX];
        if (!file_parent_vpath(vpath, parent_vpath, sizeof(parent_vpath))) {
            send_simple_conn(fd, 403, "Forbidden", "Invalid parent folder.", false);
            return false;
        }
        char parent_full[PATH_MAX];
        struct stat parent_info;
        bool parent_exists = false;
        int parent_result = file_resolve_card(root, parent_vpath, parent_full, sizeof(parent_full),
                                              &parent_info, &parent_exists);
        if (parent_result == -1) {
            send_simple_conn(fd, 403, "Forbidden", "Invalid parent folder.", false);
            return false;
        }
        if (parent_result == -2) {
            send_simple_conn(fd, 500, "Internal Server Error", "Cannot inspect parent folder.", false);
            return false;
        }
        if (!parent_exists || !S_ISDIR(parent_info.st_mode)) {
            send_simple_conn(fd, 409, "Conflict", "Parent folder is missing.", false);
            return false;
        }
        put_guard_t guard = {
            .if_match = if_match,
            .if_none_match = if_none,
            .vpath = vpath,
        };
        return handle_put(fd, full, body_length, buffered_body, buffered_body_length,
                          consumed_body, keep_alive, &guard);
    }
    if (strcmp(method, "MKCOL") == 0)
        return handle_file_mkcol(fd, root, vpath, keep_alive);
    if (strcmp(method, "DELETE") == 0)
        return handle_file_delete(fd, root, vpath, request_headers, keep_alive);
    if (strcmp(method, "MOVE") == 0 || strcmp(method, "COPY") == 0)
        return handle_file_move_copy(server, fd, root, vpath, request_headers,
                                     strcmp(method, "COPY") == 0, keep_alive);
    send_simple_conn(fd, 405, "Method Not Allowed", "Unsupported file method.", keep_alive);
    return keep_alive;
}
