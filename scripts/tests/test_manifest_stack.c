/* Small-stack regression test for deep manifest walks and rendering.
 *
 * Runs on 64 KiB where supported. Some AArch64 runtimes require 128 KiB,
 * still below the Host's 192 KiB Linux worker stack. Synthetic temp tree only.
 */
#include "manifest_cache.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define STACK_BYTES (64 * 1024)
#define EXISTING_LEVELS 23
#define NEW_TAIL_LEVELS 13

typedef struct {
    const char *root;
    const char *leaf_path;
    const char *leaf_full;
    const char *new_top;
    const char *new_leaf;
    const char *new_leaf_full;
    const char *new_dirs[NEW_TAIL_LEVELS];
    int ok;
    char error[160];
} worker_args;

static int write_file(const char *path, const char *data)
{
    int fd = open(path, O_CREAT | O_TRUNC | O_WRONLY, 0644);
    if (fd < 0)
        return -1;
    ssize_t length = (ssize_t)strlen(data);
    ssize_t written = write(fd, data, (size_t)length);
    int close_result = close(fd);
    return written == length && close_result == 0 ? 0 : -1;
}

static char *join_path(const char *base, const char *name)
{
    size_t blen = strlen(base);
    size_t nlen = strlen(name);
    char *out = malloc(blen + nlen + 2);
    if (!out)
        return NULL;
    memcpy(out, base, blen);
    out[blen] = '/';
    memcpy(out + blen + 1, name, nlen + 1);
    return out;
}

static char *make_deep_dir(char *base, const char *prefix, int first, int last)
{
    for (int level = first; level <= last; ++level) {
        char segment[64];
        snprintf(segment, sizeof(segment), "%s%02d_xxxxxxxxxxxxxxxxxxxx", prefix, level);
        char *next = join_path(base, segment);
        free(base);
        if (!next)
            return NULL;
        base = next;
        if (mkdir(base, 0755) != 0 && errno != EEXIST)
            return base;
    }
    return base;
}

static void remove_tree(const char *path)
{
    struct stat info;
    if (lstat(path, &info) != 0)
        return;
    if (S_ISDIR(info.st_mode)) {
        DIR *dir = opendir(path);
        if (dir) {
            struct dirent *entry;
            while ((entry = readdir(dir)) != NULL) {
                if (strcmp(entry->d_name, ".") == 0 ||
                    strcmp(entry->d_name, "..") == 0)
                    continue;
                char *child = join_path(path, entry->d_name);
                if (child) {
                    remove_tree(child);
                    free(child);
                }
            }
            closedir(dir);
        }
        rmdir(path);
    } else {
        unlink(path);
    }
}

static void fail(worker_args *args, const char *message)
{
    if (args->ok) {
        args->ok = 0;
        snprintf(args->error, sizeof(args->error), "%s", message);
    }
}

static void check_snapshot(worker_args *args, manifest_snapshot_t *snap,
                           size_t entries, const char *needle, const char *label)
{
    if (!snap) {
        fail(args, label);
        return;
    }
    if (snap->entry_count != entries) {
        char detail[160];
        snprintf(detail, sizeof(detail), "%s: entries %zu != %zu", label,
                 snap->entry_count, entries);
        fail(args, detail);
    }
    if (needle && (!snap->data || strstr(snap->data, needle) == NULL)) {
        char detail[160];
        snprintf(detail, sizeof(detail), "%s: missing path", label);
        fail(args, detail);
    }
}

static void *worker(void *opaque)
{
    worker_args *args = opaque;
    manifest_cache_init();

    manifest_snapshot_t *cold = manifest_cache_get(args->root, false);
    check_snapshot(args, cold, EXISTING_LEVELS + 1, args->leaf_path, "cold deep walk");
    manifest_snapshot_release(cold);

    if (write_file(args->leaf_full, "deep-updated") != 0)
        fail(args, "update deep leaf");
    manifest_cache_changed(args->leaf_path, NULL);
    manifest_snapshot_t *incremental = manifest_cache_get(args->root, false);
    check_snapshot(args, incremental, EXISTING_LEVELS + 1, args->leaf_path,
                   "incremental deep update");
    manifest_snapshot_release(incremental);

    for (int i = 0; i < NEW_TAIL_LEVELS; ++i) {
        if (mkdir(args->new_dirs[i], 0755) != 0) {
            fail(args, "create new deep branch");
            break;
        }
    }
    if (args->ok && write_file(args->new_leaf_full, "deep-branch") != 0)
        fail(args, "create new deep leaf");
    manifest_cache_changed(args->new_top, NULL);
    manifest_cache_changed(args->new_leaf, NULL);
    manifest_snapshot_t *batch = manifest_cache_get(args->root, false);
    check_snapshot(args, batch, EXISTING_LEVELS + 1 + NEW_TAIL_LEVELS + 1,
                   args->new_leaf, "deep batch incremental");
    manifest_snapshot_release(batch);

    manifest_snapshot_t *forced = manifest_cache_get(args->root, true);
    check_snapshot(args, forced, EXISTING_LEVELS + 1 + NEW_TAIL_LEVELS + 1,
                   args->new_leaf, "deep forced full walk");
    manifest_snapshot_release(forced);
    return NULL;
}

int main(void)
{
    char root_template[] = "/tmp/mc-stack-XXXXXX";
    char *root = mkdtemp(root_template);
    if (!root) {
        perror("mkdtemp");
        return 1;
    }

    char *existing = strdup(root);
    if (!existing)
        return 1;
    existing = make_deep_dir(existing, "d", 1, EXISTING_LEVELS);
    if (!existing) {
        remove_tree(root);
        return 1;
    }
    char *leaf_full = join_path(existing, "leaf-file.mp3");
    char *leaf_path = strdup(existing + strlen(root));
    if (!leaf_full || !leaf_path) {
        remove_tree(root);
        return 1;
    }
    if (write_file(leaf_full, "deep") != 0) {
        remove_tree(root);
        return 1;
    }

    /* Existing prefix through level 10, then a new 13-level branch. */
    char *prefix = strdup(root);
    if (!prefix) {
        remove_tree(root);
        return 1;
    }
    prefix = make_deep_dir(prefix, "d", 1, 10);
    if (!prefix) {
        remove_tree(root);
        return 1;
    }
    char *new_top = NULL;
    char *branch = strdup(prefix);
    char *new_dirs[NEW_TAIL_LEVELS] = {0};
    for (int i = 0; i < NEW_TAIL_LEVELS; ++i) {
        char segment[64];
        snprintf(segment, sizeof(segment), "n%02d_yyyyyyyyyyyyyyyyyyyy", 11 + i);
        char *next = join_path(branch, segment);
        free(branch);
        branch = next;
        if (!branch) {
            remove_tree(root);
            return 1;
        }
        new_dirs[i] = strdup(branch);
        if (!new_dirs[i]) {
            remove_tree(root);
            return 1;
        }
        if (i == 0)
            new_top = strdup(branch + strlen(root));
    }
    char *new_leaf = join_path(branch, "new-leaf.mp3");
    char *new_leaf_rel = new_leaf ? strdup(new_leaf + strlen(root)) : NULL;
    if (!new_top || !new_leaf || !new_leaf_rel) {
        remove_tree(root);
        return 1;
    }

    worker_args args;
    memset(&args, 0, sizeof(args));
    args.root = root;
    args.leaf_path = leaf_path;
    args.leaf_full = leaf_full;
    args.new_top = new_top;
    args.new_leaf = new_leaf_rel;
    args.new_leaf_full = new_leaf;
    args.ok = 1;
    for (int i = 0; i < NEW_TAIL_LEVELS; ++i)
        args.new_dirs[i] = new_dirs[i];

    pthread_attr_t attr;
    pthread_t thread;
    size_t stack_bytes = STACK_BYTES;
    long minimum = sysconf(_SC_THREAD_STACK_MIN);
    if (minimum > STACK_BYTES)
        stack_bytes = (size_t)minimum;
    int rc = pthread_attr_init(&attr);
    if (rc == 0) {
        rc = pthread_attr_setstacksize(&attr, stack_bytes);
        if (rc == 0)
            rc = pthread_create(&thread, &attr, worker, &args);
        pthread_attr_destroy(&attr);
        if (rc == 0)
            rc = pthread_join(thread, NULL);
    }
    int result = rc == 0 && args.ok ? 0 : 1;
    if (result == 0) {
        printf("  ok   deep tree on %zu KiB stack\n", stack_bytes / 1024);
    } else {
        printf("  FAIL deep tree on %zu KiB stack: %s\n", stack_bytes / 1024,
               rc ? strerror(rc) : args.error);
    }

    free(existing);
    free(leaf_full);
    free(leaf_path);
    free(prefix);
    free(branch);
    for (int i = 0; i < NEW_TAIL_LEVELS; ++i)
        free(new_dirs[i]);
    free(new_top);
    free(new_leaf);
    free(new_leaf_rel);
    remove_tree(root);
    return result;
}
