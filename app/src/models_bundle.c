/* Wave model package unpacker. See models_bundle.h for the contract; this file
 * is the strict ustar reader and manifest checker for the release's
 * fiio-disc-host-models.tar. The archive is network input, so nothing is
 * trusted: names are confined to wave-classifiers/v1/, only regular files and
 * folders are accepted, duplicates and truncation are refused, and the
 * extracted tree must match the manifest's declared files and sizes. */
#include "models_bundle.h"
#include "json_util.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

enum {
    block = 512, /* one tar record */
    name_room = 320, /* ustar prefix (155) + '/' + name (100) + NUL fits */
    rel_room = 256, /* path relative to wave-classifiers/v1/ */
    path_room = 768, /* root + validated entry name, with room to spare */
    max_parts = 8, /* package depth: wave-classifiers/v1/weights/<org>/<model>/<file> */
    max_entries = 64, /* full package has 27 entries (11 folders + 16 files) */
    max_file = 1024u * 1024u * 1024u, /* 1 GiB; MMS q8 is 973,919,443 bytes */
    max_total = 1280u * 1024u * 1024u, /* full package is 1,173,037,127 bytes */
    manifest_max = 1024u * 1024u, /* manifest.json is a few KiB */
    copy_chunk = 16 * 1024, /* stream weights in small blocks */
};

static const char package_root[] = "wave-classifiers/v1";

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
 * above the policy limit are rejected so callers cannot overflow. */
static bool octal(const unsigned char *field, size_t width, uint64_t limit,
                  uint64_t *out)
{
    uint64_t value = 0;
    size_t seen = 0;
    for (; seen < width && field[seen] >= '0' && field[seen] <= '9'; ++seen) {
        unsigned digit = (unsigned)(field[seen] - '0');
        if (value > (UINT64_MAX - digit) / 8u)
            return false;
        value = value * 8u + digit;
        if (value > limit)
            return false;
    }
    while (seen < width && (field[seen] == ' ' || field[seen] == '\0'))
        ++seen;
    if (seen != width)
        return false;
    *out = value;
    return true;
}

/* Only POSIX ustar headers whose checksum adds up. */
static bool header_is_valid(const unsigned char *head)
{
    if (memcmp(head + 257, "ustar", 5) != 0 || head[262] != '\0' ||
        head[263] != '0' || head[264] != '0')
        return false;
    uint64_t stored = 0;
    if (!octal(head + 148, 8, 64u * 255u, &stored))
        return false;
    uint64_t sum = 0;
    for (size_t i = 0; i < (size_t)block; ++i)
        sum += (i >= 148u && i < 156u) ? (uint64_t)' ' : (uint64_t)head[i];
    return sum == stored;
}

/* Relative parts of allowed characters, no dot parts, a limited depth.
 * Extends the web-bundle rule to the deeper wave-classifiers paths. */
static bool path_is_valid(const char *name)
{
    if (!*name)
        return false;
    int parts = 1;
    const char *part = name;
    for (const char *p = name;; ++p) {
        if (*p == '/' || *p == '\0') {
            size_t length = (size_t)(p - part);
            if (length == 0 || part[0] == '.')
                return false;
            if (*p == '/' && ++parts > max_parts)
                return false;
            part = p + 1;
        } else if (!((*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') ||
                     (*p >= '0' && *p <= '9') || *p == '_' || *p == '.' || *p == '-')) {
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

static uint64_t pad_of(uint64_t size)
{
    return size % (uint64_t)block ? (uint64_t)block - size % (uint64_t)block : 0u;
}

static bool join(char *dst, size_t size, const char *folder, const char *name)
{
    int written = snprintf(dst, size, "%s/%s", folder, name);
    return written > 0 && (size_t)written < size;
}

/* Every folder leading to path. Existing components must really be folders:
 * a tar file that claimed a folder name first cannot be reused as a parent. */
static bool make_parents(const char *path)
{
    char copy[path_room];
    if ((size_t)snprintf(copy, sizeof(copy), "%s", path) >= sizeof(copy))
        return false;
    for (char *p = copy + 1; *p; ++p) {
        if (*p != '/')
            continue;
        *p = '\0';
        if (mkdir(copy, 0755)) {
            if (errno != EEXIST)
                return false;
            struct stat info;
            if (stat(copy, &info) != 0 || !S_ISDIR(info.st_mode))
                return false;
        }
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
        if (depth < max_parts + 3) {
            DIR *folder = opendir(path);
            if (folder) {
                struct dirent *entry;
                while ((entry = readdir(folder))) {
                    if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, ".."))
                        continue;
                    char child[path_room];
                    if ((size_t)snprintf(child, sizeof(child), "%s/%s", path,
                                         entry->d_name) >= sizeof(child))
                        ok = false;
                    else if (!remove_tree(child, depth + 1))
                        ok = false;
                }
                closedir(folder);
            } else {
                ok = false;
            }
        } else {
            ok = false;
        }
        if (rmdir(path)) /* unlink never removes a directory */
            ok = false;
    } else if (unlink(path)) {
        ok = false;
    }
    return ok;
}

static bool skip_bytes(FILE *archive, uint64_t count)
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

static bool write_all(int fd, const unsigned char *data, size_t length)
{
    size_t done = 0;
    while (done < length) {
        ssize_t written = write(fd, data + done, length - done);
        if (written < 0) {
            if (errno == EINTR)
                continue;
            return false;
        }
        if (!written)
            return false;
        done += (size_t)written;
    }
    return true;
}

static bool copy_entry(FILE *archive, int fd, uint64_t size)
{
    unsigned char buffer[copy_chunk];
    uint64_t left = size;
    while (left) {
        size_t chunk = left < sizeof(buffer) ? (size_t)left : sizeof(buffer);
        if (fread(buffer, 1, chunk, archive) != chunk)
            return false;
        if (!write_all(fd, buffer, chunk))
            return false;
        left -= chunk;
    }
    return true;
}

typedef struct {
    char name[name_room];
    uint64_t size;
    bool dir;
} entry_t;

typedef struct {
    entry_t *items;
    int count;
} entry_list_t;

static int entry_find(const entry_list_t *list, const char *name)
{
    for (int i = 0; i < list->count; ++i)
        if (!strcmp(list->items[i].name, name))
            return i;
    return -1;
}

static bool entry_add(entry_list_t *list, const char *name, bool dir, uint64_t size,
                      char *why, size_t why_len)
{
    if (list->count >= max_entries) {
        say(why, why_len, "the package has more than %d entries", max_entries);
        return false;
    }
    if (strlen(name) >= sizeof(list->items[0].name)) {
        say(why, why_len, "entry '%s' exceeds the package path limit", name);
        return false;
    }
    if (entry_find(list, name) >= 0) {
        say(why, why_len, "entry '%s' appears twice in the package", name);
        return false;
    }
    entry_t *item = &list->items[list->count++];
    memset(item, 0, sizeof(*item));
    snprintf(item->name, sizeof(item->name), "%s", name);
    item->dir = dir;
    item->size = size;
    return true;
}

/* ------------------------------------------------------------------ */
/* Manifest and extracted tree                                          */
/* ------------------------------------------------------------------ */

typedef struct {
    char name[rel_room];
    uint64_t bytes;
    bool declared;
} plan_file_t;

typedef struct {
    plan_file_t *files;
    int file_count;
    char (*dirs)[rel_room];
    int dir_count;
} plan_t;

static bool plan_add_file(plan_t *plan, const char *name, uint64_t bytes,
                          bool declared, char *why, size_t why_len)
{
    if (plan->file_count >= max_entries) {
        say(why, why_len, "manifest.json declares too many files");
        return false;
    }
    if (strlen(name) >= rel_room) {
        say(why, why_len, "manifest.json path '%s' is too long", name);
        return false;
    }
    for (int i = 0; i < plan->file_count; ++i)
        if (!strcmp(plan->files[i].name, name)) {
            say(why, why_len, "manifest.json repeats file '%s'", name);
            return false;
        }
    if (declared && (!strcmp(name, "manifest.json") ||
                     !strcmp(name, "licenses/NOTICE.txt"))) {
        say(why, why_len, "manifest.json declares metadata file '%s'", name);
        return false;
    }
    plan_file_t *item = &plan->files[plan->file_count++];
    memset(item, 0, sizeof(*item));
    snprintf(item->name, sizeof(item->name), "%s", name);
    item->bytes = bytes;
    item->declared = declared;
    return true;
}

static int plan_find_file(const plan_t *plan, const char *name)
{
    for (int i = 0; i < plan->file_count; ++i)
        if (!strcmp(plan->files[i].name, name))
            return i;
    return -1;
}

static bool plan_add_dir(plan_t *plan, const char *name, char *why, size_t why_len)
{
    if (strlen(name) >= rel_room) {
        say(why, why_len, "package folder path '%s' is too long", name);
        return false;
    }
    for (int i = 0; i < plan->dir_count; ++i)
        if (!strcmp(plan->dirs[i], name))
            return true;
    if (plan->dir_count >= max_entries) {
        say(why, why_len, "the package has more than %d folders", max_entries);
        return false;
    }
    snprintf(plan->dirs[plan->dir_count++], rel_room, "%s", name);
    return true;
}

static int plan_find_dir(const plan_t *plan, const char *name)
{
    for (int i = 0; i < plan->dir_count; ++i)
        if (!strcmp(plan->dirs[i], name))
            return i;
    return -1;
}

static bool has_text(const json_val *value)
{
    if (!value || value->type != JV_STR || !value->str)
        return false;
    for (const char *p = value->str; *p; ++p)
        if (*p != ' ' && *p != '\t' && *p != '\r' && *p != '\n')
            return true;
    return false;
}

static const char *text_field(const json_val *object, const char *key)
{
    const json_val *value = json_get(object, key);
    return has_text(value) ? value->str : NULL;
}

static bool uint_field(const json_val *object, const char *key, uint64_t low,
                       uint64_t high, uint64_t *out)
{
    const json_val *value = json_get(object, key);
    if (!value || value->type != JV_NUM)
        return false;
    double number = value->num;
    if (!(number >= (double)low && number <= (double)high))
        return false;
    uint64_t whole = (uint64_t)number;
    if ((double)whole != number)
        return false;
    *out = whole;
    return true;
}

static bool sha256_field(const json_val *value)
{
    if (!value || value->type != JV_STR || !value->str || strlen(value->str) != 64)
        return false;
    for (int i = 0; i < 64; ++i) {
        char c = value->str[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')))
            return false;
    }
    return true;
}

static bool starts_with(const char *text, const char *prefix)
{
    return !strncmp(text, prefix, strlen(prefix));
}

static bool parse_file_list(const json_val *parent, const char *key, const char *prefix,
                            plan_t *plan, char *why, size_t why_len)
{
    const json_val *list = json_get(parent, key);
    if (!list || list->type != JV_ARR || list->count <= 0) {
        say(why, why_len, "manifest.json %s must be a non-empty list", key);
        return false;
    }
    if (list->count > max_entries) {
        say(why, why_len, "manifest.json %s declares too many files", key);
        return false;
    }
    for (int i = 0; i < list->count; ++i) {
        const json_val *entry = &list->children[i];
        if (entry->type != JV_OBJ) {
            say(why, why_len, "manifest.json %s[%d] is not an object", key, i);
            return false;
        }
        const json_val *path_value = json_get(entry, "path");
        if (!path_value || path_value->type != JV_STR || !path_value->str ||
            !path_is_valid(path_value->str) || !starts_with(path_value->str, prefix)) {
            say(why, why_len, "manifest.json %s[%d] has an unsafe path", key, i);
            return false;
        }
        const char *path = path_value->str;
        if (!strcmp(path, "licenses/NOTICE.txt")) {
            say(why, why_len, "manifest.json declares metadata file %s", path);
            return false;
        }
        uint64_t bytes = 0;
        if (!uint_field(entry, "bytes", 1, max_file, &bytes)) {
            say(why, why_len, "manifest.json %s[%d] has an invalid byte size", key, i);
            return false;
        }
        if (!sha256_field(json_get(entry, "sha256"))) {
            say(why, why_len, "manifest.json %s[%d] has an invalid sha256", key, i);
            return false;
        }
        if (!plan_add_file(plan, path, bytes, true, why, why_len))
            return false;
    }
    return true;
}

static bool model_files_have_labels(const json_val *model)
{
    const json_val *list = json_get(model, "files");
    if (!list || list->type != JV_ARR)
        return false;
    for (int i = 0; i < list->count; ++i) {
        const json_val *path = json_get(&list->children[i], "path");
        if (!path || path->type != JV_STR || !path->str)
            continue;
        size_t length = strlen(path->str);
        const char suffix[] = "/labels.json";
        size_t suffix_len = sizeof(suffix) - 1;
        if (length > suffix_len &&
            !strcmp(path->str + length - suffix_len, suffix))
            return true;
    }
    return false;
}

/* Checks manifest.json schema v1 for the full profile and collects every
 * declared file and byte size. */
static bool parse_manifest(const json_val *root, plan_t *plan, char *why,
                           size_t why_len)
{
    if (root->type != JV_OBJ) {
        say(why, why_len, "manifest.json is not a JSON object");
        return false;
    }
    const char *format = text_field(root, "format");
    if (!format || strcmp(format, "wave-model-package")) {
        say(why, why_len, "manifest.json has an unexpected format");
        return false;
    }
    uint64_t version = 0;
    if (!uint_field(root, "version", 1, 1, &version)) {
        say(why, why_len, "manifest.json has an unsupported schema version");
        return false;
    }
    const char *profile = text_field(root, "profile");
    if (!profile || strcmp(profile, "full")) {
        say(why, why_len, "manifest.json profile must be full");
        return false;
    }
    const char *lid = text_field(root, "defaultLidAdapter");
    if (!lid || strcmp(lid, "mms-lid")) {
        say(why, why_len, "manifest.json defaultLidAdapter must be mms-lid");
        return false;
    }
    const json_val *warnings = json_get(root, "warnings");
    if (!warnings || warnings->type != JV_ARR || warnings->count <= 0) {
        say(why, why_len, "manifest.json warnings must be a non-empty list");
        return false;
    }
    for (int i = 0; i < warnings->count; ++i)
        if (warnings->children[i].type != JV_STR) {
            say(why, why_len, "manifest.json warnings must be strings");
            return false;
        }

    const json_val *runtime = json_get(root, "runtime");
    if (!runtime || runtime->type != JV_OBJ) {
        say(why, why_len, "manifest.json runtime is required");
        return false;
    }
    const char *runtime_name = text_field(runtime, "name");
    const char *runtime_version = text_field(runtime, "version");
    if (!runtime_name || strcmp(runtime_name, "transformers") || !runtime_version ||
        strcmp(runtime_version, "3.5.2")) {
        say(why, why_len, "manifest.json runtime must be transformers 3.5.2");
        return false;
    }
    if (!text_field(runtime, "license")) {
        say(why, why_len, "manifest.json runtime license is required");
        return false;
    }
    const json_val *onnx = json_get(runtime, "onnx");
    if (!onnx || onnx->type != JV_OBJ) {
        say(why, why_len, "manifest.json runtime.onnx is required");
        return false;
    }
    const char *onnx_package = text_field(onnx, "package");
    const char *onnx_version = text_field(onnx, "version");
    const char *onnx_license = text_field(onnx, "license");
    if (!onnx_package || strcmp(onnx_package, "onnxruntime-web") || !onnx_version ||
        strcmp(onnx_version, "1.22.0-dev.20250409-89f8206ba4") || !onnx_license ||
        strcmp(onnx_license, "MIT")) {
        say(why, why_len,
            "manifest.json runtime.onnx must pin onnxruntime-web 1.22.0-dev.20250409-89f8206ba4 with MIT license");
        return false;
    }
    if (!parse_file_list(runtime, "files", "runtime/", plan, why, why_len) ||
        !parse_file_list(runtime, "licenses", "licenses/", plan, why, why_len))
        return false;

    const json_val *models = json_get(root, "models");
    if (!models || models->type != JV_ARR || models->count <= 0) {
        say(why, why_len, "manifest.json models must be a non-empty list");
        return false;
    }
    if (models->count > 8) {
        say(why, why_len, "manifest.json declares too many models");
        return false;
    }
    bool have_ast = false, have_mms = false, have_vox = false;
    for (int i = 0; i < models->count; ++i) {
        const json_val *model = &models->children[i];
        if (model->type != JV_OBJ) {
            say(why, why_len, "manifest.json models[%d] is not an object", i);
            return false;
        }
        const char *id = text_field(model, "id");
        if (!id) {
            say(why, why_len, "manifest.json models[%d] has no id", i);
            return false;
        }
        if (!strcmp(id, "ast-audioset")) {
            if (have_ast) {
                say(why, why_len, "manifest.json repeats model %s", id);
                return false;
            }
            have_ast = true;
        } else if (!strcmp(id, "mms-lid")) {
            if (have_mms) {
                say(why, why_len, "manifest.json repeats model %s", id);
                return false;
            }
            have_mms = true;
        } else if (!strcmp(id, "voxlingua-lid")) {
            if (have_vox) {
                say(why, why_len, "manifest.json repeats model %s", id);
                return false;
            }
            have_vox = true;
        } else {
            say(why, why_len, "manifest.json has unknown model %s", id);
            return false;
        }
        const char *model_runtime = text_field(model, "runtime");
        bool transformers = model_runtime && !strcmp(model_runtime, "transformers");
        bool onnx_model = model_runtime && !strcmp(model_runtime, "onnx");
        if (!transformers && !onnx_model) {
            say(why, why_len, "manifest.json model %s has an unsupported runtime", id);
            return false;
        }
        const char *repository = text_field(model, "repository");
        const char *revision = text_field(model, "revision");
        const char *dtype = text_field(model, "dtype");
        if (!repository || !revision || !dtype) {
            say(why, why_len, "manifest.json model %s is incomplete", id);
            return false;
        }
        if (transformers && (!text_field(model, "processorRepository") ||
                             !text_field(model, "processorRevision"))) {
            say(why, why_len, "manifest.json model %s lacks processor metadata", id);
            return false;
        }
        const json_val *license = json_get(model, "license");
        if (!license || license->type != JV_OBJ) {
            say(why, why_len, "manifest.json model %s license is required", id);
            return false;
        }
        const char *license_id = text_field(license, "id");
        if (!license_id || !text_field(license, "name") ||
            !text_field(license, "baseModel") || !text_field(license, "baseRevision") ||
            !text_field(license, "baseLicense") || !text_field(license, "sourceUrl")) {
            say(why, why_len, "manifest.json model %s license is incomplete", id);
            return false;
        }
        if (!strcasecmp(license_id, "cc-by-nc-4.0")) {
            const json_val *noncommercial = json_get(license, "nonCommercial");
            if (!noncommercial || noncommercial->type != JV_BOOL ||
                !noncommercial->boolean) {
                say(why, why_len, "manifest.json model %s must set nonCommercial", id);
                return false;
            }
        }
        if (!parse_file_list(model, "files", "weights/", plan, why, why_len))
            return false;
        if (onnx_model && !model_files_have_labels(model)) {
            say(why, why_len, "manifest.json onnx model %s needs labels.json", id);
            return false;
        }
    }
    if (!have_ast || !have_mms || !have_vox) {
        say(why, why_len, "manifest.json full profile needs ast-audioset, mms-lid and voxlingua-lid");
        return false;
    }
    return true;
}

static bool only_spaces(const char *p, const char *limit)
{
    for (; p < limit; ++p)
        if (*p != ' ' && *p != '\t' && *p != '\r' && *p != '\n')
            return false;
    return true;
}

static bool validate_staging(const char *staging, const entry_list_t *seen,
                             char *why, size_t why_len)
{
    char manifest_name[name_room], notice_name[name_room], manifest_path[path_room];
    snprintf(manifest_name, sizeof(manifest_name), "%s/manifest.json", package_root);
    snprintf(notice_name, sizeof(notice_name), "%s/licenses/NOTICE.txt", package_root);
    int manifest_index = entry_find(seen, manifest_name);
    int notice_index = entry_find(seen, notice_name);
    if (manifest_index < 0 || seen->items[manifest_index].dir) {
        say(why, why_len, "the package has no regular manifest.json");
        return false;
    }
    if (notice_index < 0 || seen->items[notice_index].dir ||
        !seen->items[notice_index].size) {
        say(why, why_len, "the package has no licenses/NOTICE.txt");
        return false;
    }
    uint64_t manifest_size = seen->items[manifest_index].size;
    if (manifest_size > manifest_max) {
        say(why, why_len, "manifest.json is too large");
        return false;
    }
    if (!join(manifest_path, sizeof(manifest_path), staging, manifest_name)) {
        say(why, why_len, "manifest.json path does not fit");
        return false;
    }
    FILE *file = fopen(manifest_path, "rb");
    if (!file) {
        say(why, why_len, "cannot read manifest.json (%s)", strerror(errno));
        return false;
    }
    char *text = malloc((size_t)manifest_size + 1u);
    if (!text) {
        fclose(file);
        say(why, why_len, "out of memory reading manifest.json");
        return false;
    }
    bool ok = false;
    if (fread(text, 1, (size_t)manifest_size, file) != (size_t)manifest_size) {
        say(why, why_len, "manifest.json is truncated");
    } else if (fclose(file)) {
        file = NULL;
        say(why, why_len, "cannot close manifest.json");
    } else {
        file = NULL;
        text[manifest_size] = '\0';
        ok = true;
    }
    if (file)
        fclose(file);

    plan_t plan;
    memset(&plan, 0, sizeof(plan));
    plan.files = calloc(max_entries, sizeof(*plan.files));
    plan.dirs = calloc(max_entries, sizeof(*plan.dirs));
    if (!plan.files || !plan.dirs) {
        say(why, why_len, "out of memory checking manifest.json");
        ok = false;
    }

    json_val root;
    memset(&root, 0, sizeof(root));
    bool parsed = false;
    if (ok) {
        const char *end = json_value(&root, text);
        parsed = end != NULL &&
                 only_spaces(end, text + manifest_size);
        if (!parsed)
            say(why, why_len, "manifest.json is not valid JSON");
    }
    if (!parsed)
        ok = false;
    else if (ok)
        ok = parse_manifest(&root, &plan, why, why_len);
    if (parsed)
        json_free(&root);
    free(text);

    if (ok) {
        ok = plan_add_file(&plan, "manifest.json", manifest_size, false, why, why_len) &&
             plan_add_file(&plan, "licenses/NOTICE.txt",
                           seen->items[notice_index].size, false, why, why_len);
    }

    /* Build the folder set implied by the checked file list plus the two
     * package roots, then compare both sets with what the archive contained. */
    if (ok && (!plan_add_dir(&plan, "wave-classifiers", why, why_len) ||
               !plan_add_dir(&plan, package_root, why, why_len)))
        ok = false;
    for (int i = 0; ok && i < plan.file_count; ++i) {
        char rel[rel_room];
        snprintf(rel, sizeof(rel), "%s", plan.files[i].name);
        for (char *p = rel; *p; ++p) {
            if (*p != '/')
                continue;
            *p = '\0';
            char dir[rel_room];
            if ((size_t)snprintf(dir, sizeof(dir), "%s/%s", package_root, rel) >=
                sizeof(dir)) {
                say(why, why_len, "package folder path is too long");
                ok = false;
                break;
            }
            if (!plan_add_dir(&plan, dir, why, why_len)) {
                ok = false;
                break;
            }
            *p = '/';
        }
    }

    if (ok) {
        for (int i = 0; ok && i < plan.file_count; ++i) {
            char full[name_room];
            if ((size_t)snprintf(full, sizeof(full), "%s/%s", package_root,
                                 plan.files[i].name) >= sizeof(full)) {
                say(why, why_len, "required file path is too long");
                ok = false;
                break;
            }
            int found = entry_find(seen, full);
            if (found < 0) {
                say(why, why_len, "the package is missing required file %s",
                    plan.files[i].name);
                ok = false;
            } else if (seen->items[found].dir) {
                say(why, why_len, "%s must be a regular file", plan.files[i].name);
                ok = false;
            } else if (plan.files[i].declared &&
                       seen->items[found].size != plan.files[i].bytes) {
                say(why, why_len, "%s is %llu bytes, manifest declares %llu",
                    plan.files[i].name,
                    (unsigned long long)seen->items[found].size,
                    (unsigned long long)plan.files[i].bytes);
                ok = false;
            }
        }
    }
    if (ok) {
        size_t prefix_len = strlen(package_root) + 1;
        for (int i = 0; i < seen->count; ++i) {
            if (seen->items[i].dir)
                continue;
            if (strncmp(seen->items[i].name, package_root, prefix_len - 1) ||
                seen->items[i].name[prefix_len - 1] != '/')
                continue; /* the two root folder entries carry no files */
            const char *rel = seen->items[i].name + prefix_len;
            if (plan_find_file(&plan, rel) < 0) {
                say(why, why_len, "the package has unexpected file %s", rel);
                ok = false;
                break;
            }
        }
    }
    if (ok) {
        int seen_dirs = 0;
        for (int i = 0; i < seen->count; ++i) {
            if (!seen->items[i].dir)
                continue;
            ++seen_dirs;
            if (plan_find_dir(&plan, seen->items[i].name) < 0) {
                say(why, why_len, "the package has unexpected folder %s",
                    seen->items[i].name);
                ok = false;
                break;
            }
        }
        if (ok && seen_dirs != plan.dir_count) {
            say(why, why_len, "the package is missing folders from the manifest tree");
            ok = false;
        }
    }

    free(plan.files);
    free(plan.dirs);
    return ok;
}

bool models_bundle_unpack(FILE *archive, const char *root, char *why, size_t why_len)
{
    if (!archive || !root || !*root) {
        say(why, why_len, "no archive or models root given");
        return false;
    }
    char staging[path_room];
    int length = snprintf(staging, sizeof(staging), "%s.new", root);
    if (length < 0 || (size_t)length >= sizeof(staging)) {
        say(why, why_len, "models root path is too long");
        return false;
    }

    remove_tree(staging, 0); /* a leftover of an interrupted unpack */
    if (mkdir(staging, 0700)) {
        say(why, why_len, "cannot create %s (%s)", staging, strerror(errno));
        return false;
    }

    entry_list_t *seen = calloc(1, sizeof(*seen));
    if (seen)
        seen->items = calloc(max_entries, sizeof(*seen->items));
    if (!seen || !seen->items) {
        say(why, why_len, "out of memory unpacking the model package");
        if (seen)
            free(seen->items);
        free(seen);
        remove_tree(staging, 0);
        return false;
    }

    unsigned char head[block];
    uint64_t total = 0;
    bool ok = true;
    for (;;) {
        if (fread(head, 1, (size_t)block, archive) != (size_t)block) {
            say(why, why_len, "the archive ended without an end marker");
            ok = false;
            break;
        }
        if (!head[0]) { /* the end marker is zero records up to EOF */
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
            if (!ok)
                break;
            for (;;) {
                size_t got = fread(head, 1, (size_t)block, archive);
                if (!got)
                    break;
                if (got != (size_t)block) {
                    say(why, why_len, "the archive is truncated after its end marker");
                    ok = false;
                    break;
                }
                for (size_t i = 0; i < (size_t)block; ++i)
                    if (head[i]) {
                        say(why, why_len, "the archive has data after its end marker");
                        ok = false;
                        break;
                    }
                if (!ok)
                    break;
            }
            if (ok && ferror(archive)) {
                say(why, why_len, "cannot read the model archive");
                ok = false;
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
        int combined_len;
        if (prefix[0])
            combined_len = snprintf(combined, sizeof(combined), "%s/%s", prefix, base);
        else
            combined_len = snprintf(combined, sizeof(combined), "%s", base);
        if (combined_len < 0 || (size_t)combined_len >= sizeof(combined)) {
            say(why, why_len, "an archive entry name is too long");
            ok = false;
            break;
        }

        uint64_t size = 0;
        if (!octal(head + 124, 12, max_total, &size)) {
            say(why, why_len, "entry '%s' has an unreadable size", combined);
            ok = false;
            break;
        }
        char type = (char)head[156];
        const char *name = normalize(combined);
        if (!*name) {
            say(why, why_len, "an archive entry has no name");
            ok = false;
            break;
        }
        if (!path_is_valid(name)) {
            say(why, why_len, "entry '%s' has a name the models package does not allow",
                name);
            ok = false;
            break;
        }
        bool root_dir = !strcmp(name, "wave-classifiers") || !strcmp(name, package_root);
        bool under_root = starts_with(name, package_root) &&
                          name[strlen(package_root)] == '/';
        if (!root_dir && !under_root) {
            say(why, why_len, "entry '%s' is outside %s/", name, package_root);
            ok = false;
            break;
        }
        if (type != '0' && type != '\0' && type != '5') {
            say(why, why_len, "entry '%s' is not a regular file or folder", name);
            ok = false;
            break;
        }
        if (root_dir && type != '5') {
            say(why, why_len, "package root entry '%s' is not a folder", name);
            ok = false;
            break;
        }
        if (type == '5' && size) {
            say(why, why_len, "folder entry '%s' carries data", name);
            ok = false;
            break;
        }

        char path[path_room];
        if (!join(path, sizeof(path), staging, name)) {
            say(why, why_len, "entry '%s' does not fit the package path limit", name);
            ok = false;
            break;
        }
        if (type == '5') {
            if (!entry_add(seen, name, true, 0, why, why_len)) {
                ok = false;
                break;
            }
            if (!make_parents(path)) {
                say(why, why_len, "cannot create %s (%s)", path, strerror(errno));
                ok = false;
                break;
            }
            if (mkdir(path, 0755)) {
                if (errno == EEXIST)
                    say(why, why_len, "entry '%s' repeats a path", name);
                else
                    say(why, why_len, "cannot create %s (%s)", path, strerror(errno));
                ok = false;
                break;
            }
        } else {
            if (size > max_file) {
                say(why, why_len, "entry '%s' is bigger than a model file may be", name);
                ok = false;
                break;
            }
            if (total + size > max_total) {
                say(why, why_len, "the package is bigger than the models total allows");
                ok = false;
                break;
            }
            if (!entry_add(seen, name, false, size, why, why_len)) {
                ok = false;
                break;
            }
            total += size;
            if (!make_parents(path)) {
                say(why, why_len, "cannot create %s (%s)", path, strerror(errno));
                ok = false;
                break;
            }
            int flags = O_WRONLY | O_CREAT | O_EXCL;
#ifdef O_NOFOLLOW
            flags |= O_NOFOLLOW;
#endif
            int fd = open(path, flags, 0644);
            if (fd < 0) {
                if (errno == EEXIST)
                    say(why, why_len, "entry '%s' repeats a path", name);
                else
                    say(why, why_len, "cannot write %s (%s)", path, strerror(errno));
                ok = false;
                break;
            }
            bool copied = copy_entry(archive, fd, size);
            if (close(fd))
                copied = false;
            if (!copied) {
                say(why, why_len, "the archive is cut inside entry '%s'", name);
                ok = false;
                break;
            }
        }
        if (!skip_bytes(archive, pad_of(size))) {
            say(why, why_len, "the archive is cut after entry '%s'", name);
            ok = false;
            break;
        }
    }

    if (ok)
        ok = validate_staging(staging, seen, why, why_len);
    if (!ok)
        remove_tree(staging, 0);
    free(seen->items);
    free(seen);
    return ok;
}
