#include "podcast.h"
#include "json_util.h"
#include "podcast_dl.h"
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <time.h>
#include <ctype.h>
#ifdef _WIN32
#include <direct.h>
#include <windows.h>
#define mkdir(p, m) _mkdir(p)
#endif
#include <dirent.h>
#define STATE_MAX (4 * 1024 * 1024)
#define SUBS "podcastSubscriptions"
typedef struct {
    json_val doc;
    char *raw;
    char path[4096];
    double now;
    bool failed;
} state;
static const char *str(const json_val *v, const char *k)
{
    const json_val *p = json_get(v, k);
    return p && p->type == JV_STR ? p->str : "";
}
static double num(const json_val *v, const char *k)
{
    const json_val *p = json_get(v, k);
    return p ? p->num : 0;
}
static void release(state *s)
{
    json_free(&s->doc);
    free(s->raw);
}
static bool load(state *s, const char *root)
{
    if (snprintf(s->path, sizeof s->path, "%s/.fiio-disc-host", root) >= (int)sizeof s->path - 20)
        return false;
    strcat(s->path, "/state.json");
    FILE *f = fopen(s->path, "rb");
    if (!f) {
        if (errno != ENOENT)
            return false;
        s->raw = strdup("{\"version\":1}");
    } else {
        if (fseek(f, 0, SEEK_END)) {
            fclose(f);
            return false;
        }
        long n = ftell(f);
        rewind(f);
        if (n < 2 || n > STATE_MAX || !(s->raw = malloc(n + 1))) {
            fclose(f);
            return false;
        }
        bool ok = fread(s->raw, 1, n, f) == (size_t)n && !memchr(s->raw, 0, n);
        fclose(f);
        if (!ok)
            return false;
        s->raw[n] = 0;
    }
    if (!s->raw)
        return false;
    const char *p = json_value(&s->doc, s->raw);
    if (!p || s->doc.type != JV_OBJ || p[strspn(p, " \t\r\n")])
        return false;
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    s->now = ts.tv_sec * 1000.0 + ts.tv_nsec / 1000000;
    double prev = num(&s->doc, "updatedAt");
    if (prev >= s->now)
        s->now = prev + 1;
    return true;
}
// Grow only the edited containers. Never write a partially allocated document.
static json_val *member(state *s, json_val *v, const char *key, json_type type)
{
    if (!v || s->failed)
        return NULL;
    json_val *p = (json_val *)json_get(v, key);
    if (!p) {
        int n = v->count;
        p = realloc(v->children, (n + 1) * sizeof(*p));
        if (!p)
            goto fail;
        v->children = p;
        if (key) {
            char **keys = realloc(v->keys, (n + 1) * sizeof(*keys));
            if (!keys)
                goto fail;
            v->keys = keys;
            if (!(keys[n] = strdup(key)))
                goto fail;
        }
        v->count++;
        p += n;
        *p = (json_val){.type = type};
    }
    if (p->type != type)
        goto fail;
    return p;
fail:
    s->failed = true;
    return NULL;
}
static void setstr(state *s, json_val *v, const char *k, const char *value)
{
    json_val *p = member(s, v, k, JV_STR);
    if (p) {
        free(p->str);
        if (!(p->str = strdup(value)))
            s->failed = true;
    }
}
static void setnum(state *s, json_val *v, const char *k, double n)
{
    json_val *p = member(s, v, k, JV_NUM);
    if (p)
        p->num = n;
}
static bool save(state *s, const char *key)
{
    setnum(s, &s->doc, "updatedAt", s->now);
    if (s->failed)
        return false;
    char tmp[4120];
    strcpy(tmp, s->path);
    *strrchr(tmp, '/') = 0;
    if (mkdir(tmp, 0755) && errno != EEXIST)
        return false;
    strcat(tmp, "/state.player.tmp");
    FILE *f = fopen(tmp, "wb");
    if (!f)
        return false;
    // Copy all untouched ranges directly, including whitespace and number spellings.
    const char *cursor = s->raw;
    bool comma = false;
    for (int i = 0; i < s->doc.count; i++) {
        json_val *v = s->doc.children + i;
        const char *k = s->doc.keys[i];
        if (v->start) {
            comma = true;
            if (strcmp(k, key) && strcmp(k, "updatedAt"))
                continue;
            fwrite(cursor, 1, v->start - cursor, f);
            cursor = v->end;
        } else {
            const char *close = s->doc.end - 1;
            fwrite(cursor, 1, close - cursor, f);
            cursor = close;
            fprintf(f, "%s\"%s\":", comma ? "," : "", k);
            comma = true;
        }
        json_write(f, v);
    }
    fputs(cursor, f);
    long n = ftell(f);
    bool ok = n > 0 && n <= STATE_MAX && !ferror(f);
    if (fclose(f) == 0 && ok) {
#ifdef _WIN32
        if (MoveFileExA(tmp, s->path, MOVEFILE_REPLACE_EXISTING))
            return true;
#else
        if (rename(tmp, s->path) == 0)
            return true;
#endif
    }
    remove(tmp);
    return false;
}
static int index_of(json_val *a, const char *url)
{
    for (int i = 0; i < a->count; i++)
        if (!strcmp(str(a->children + i, "feedUrl"), url))
            return i;
    return -1;
}
static json_val *add(state *s, json_val *a, const podcast_show *show, const char *description)
{
    json_val *p = member(s, a, NULL, JV_OBJ);
    if (!p)
        return NULL;
    memmove(a->children + 1, a->children, (a->count - 1) * sizeof(*p));
    p = a->children;
    *p = (json_val){.type = JV_OBJ};
    setstr(s, p, "feedUrl", show->url);
    setstr(s, p, "title", show->title);
    setstr(s, p, "author", show->author);
    setstr(s, p, "imageUrl", show->image);
    setstr(s, p, "description", description);
    setnum(s, p, "addedAt", s->now);
    return p;
}
static void import_library(state *s, json_val *a, const char *root)
{
    char path[4200];
    snprintf(path, sizeof path, "%s/apps/fiio-disc-podcasts/data/library-v1", root);
    FILE *f = fopen(path, "rb");
    if (!f)
        return;
    unsigned char header[16], r[1716];
    if (fread(header, sizeof header, 1, f) && !header[1] && !header[2] && !header[3] &&
        header[0] >= 1 && header[0] <= 10 && !header[5] && !header[6] && !header[7] &&
        header[4] <= 128) {
        for (unsigned i = 0; i < header[4]; i++) {
            if (!fread(r, header[0] >= 6 ? 1716 : 1712, 1, f)) {
                s->failed = true;
                break;
            }
            if (!r[1700])
                continue;
            podcast_show show = {0};
            char desc[221] = {0};
            memcpy(show.url, r + 480, 1024);
            memcpy(show.title, r + 4, 96);
            memcpy(show.author, r + 100, 64);
            memcpy(show.image, r + 1504, 192);
            memcpy(desc, r + 164, 220);
            if (*show.url && index_of(a, show.url) < 0)
                add(s, a, &show, desc);
        }
    }
    fclose(f);
}
bool podcast_load(const char *root, podcast_list *list, bool import)
{
    state s = {0};
    bool ok = false;
    if (!load(&s, root))
        goto done;
    json_val *a = member(&s, &s.doc, SUBS, JV_ARR);
    if (!a)
        goto done;
    int before = a->count;
    if (import)
        import_library(&s, a, root);
    if (s.failed || (before != a->count && !save(&s, SUBS)))
        goto done;
    podcast_show *shows = calloc(a->count + 1, sizeof(*shows));
    if (!shows)
        goto done;
    int count = 0;
    for (int i = 0; i < a->count; i++) {
        json_val *p = a->children + i;
        const char *url = str(p, "feedUrl");
        if (!*url || strlen(url) >= sizeof shows->url)
            continue;
        podcast_show *o = shows + count++;
        strcpy(o->url, url);
        snprintf(o->title, sizeof o->title, "%s", str(p, "title"));
        snprintf(o->author, sizeof o->author, "%s", str(p, "author"));
        snprintf(o->image, sizeof o->image, "%s", str(p, "imageUrl"));
        o->checked = num(p, "lastCheckedAt");
        const json_val *b = json_get(p, "hasNewEpisodes");
        o->fresh = b && b->boolean;
    }
    free(list->shows);
    *list = (podcast_list){shows, count};
    ok = true;
done:
    release(&s);
    return ok;
}
static const char *episode_id(const podcast_episode *e) { return *e->guid ? e->guid : e->url; }
static void snapshot(state *s, json_val *p, const podcast_feed *feed, bool opened)
{
    double since = num(p, "lastOpenedAt"), latest = num(p, "latestPublishedAt");
    if (!since)
        since = num(p, "lastCheckedAt");
    if (latest > since)
        since = latest;
    const char *old = str(p, "latestEpisodeId");
    bool present = !*old;
    for (int i = 0; i < feed->count; i++) {
        const podcast_episode *e = feed->episodes + i;
        if (e->published <= s->now && e->published > latest)
            latest = e->published;
        if (!strcmp(old, episode_id(e)))
            present = true;
    }
    const podcast_episode *first = feed->episodes;
    bool changed = feed->count && !first->published && present && strcmp(old, episode_id(first));
    bool fresh = json_get(p, "latestEpisodeId") && (latest > since || changed);
    json_val *flag = member(s, p, "hasNewEpisodes", JV_BOOL);
    if (flag)
        flag->boolean = !opened && (flag->boolean || fresh);
    if (feed->count || !json_get(p, "latestEpisodeId"))
        setstr(s, p, "latestEpisodeId", feed->count ? episode_id(first) : "");
    setnum(s, p, "latestPublishedAt", latest);
    setnum(s, p, "lastCheckedAt", s->now);
    if (opened)
        setnum(s, p, "lastOpenedAt", s->now);
    if (*feed->description)
        setstr(s, p, "description", feed->description);
}
static bool filename_space(unsigned cp)
{
    // Match JavaScript's whitespace class in the web player's safeFilePart.
    return (cp >= 9 && cp <= 13) || cp == 32 || cp == 0xA0 || cp == 0x1680 ||
           (cp >= 0x2000 && cp <= 0x200A) || cp == 0x2028 || cp == 0x2029 || cp == 0x202F ||
           cp == 0x205F || cp == 0x3000 || cp == 0xFEFF;
}

static void safe_part(char *out, const char *in)
{
    int units = 0;
    bool space = false;
    char *start = out;
    while (*in && units < 80) {
        unsigned char lead = *in;
        unsigned cp = lead;
        int bytes = 1;
        if (lead >= 0xC2 && lead <= 0xF4) {
            int length = lead < 0xE0 ? 2 : lead < 0xF0 ? 3 : 4;
            cp = lead & (0x7F >> length);
            while (bytes < length && (in[bytes] & 0xC0) == 0x80) {
                cp = (cp << 6) | (in[bytes] & 0x3F);
                bytes++;
            }
        }
        if (filename_space(cp) || (cp < 128 && strchr("\\/:*?\"<>|", cp))) {
            space = units > 0;
            in += bytes;
            continue;
        }
        if (space) {
            *out++ = ' ';
            if (++units == 80)
                break;
            space = false;
        }
        // The web player caps at 80 UTF-16 units. Keep the final UTF-8 character whole.
        units += cp > 0xFFFF ? 2 : 1;
        if (units > 80)
            break;
        memcpy(out, in, bytes);
        out += bytes;
        in += bytes;
    }
    *out = 0;
    if (out == start || !strcmp(start, ".") || !strcmp(start, ".."))
        strcpy(start, "podcast");
}
static bool download(state *s, const char *root, const podcast_show *show, const podcast_episode *e,
                     int *status)
{
    char dir[321], name[321], dest[4096], response[512];
    safe_part(dir, show->title);
    safe_part(name, e->title);
    const char *folder = str(json_get(&s->doc, "settings"), "podcastImportFolder");
    if (!*folder)
        folder = "/Podcasts";
    size_t n = strlen(folder);
    while (n && folder[n - 1] == '/')
        n--;
    const char *ext = ".mp3", *allowed[] = {".m4a", ".ogg", ".opus", ".flac", ".aac", ".wav"};
    size_t end = strcspn(e->url, "?#");
    const char *scheme = strstr(e->url, "://");
    const char *path = scheme ? strchr(scheme + 3, '/') : NULL;
    for (unsigned i = 0; path && path < e->url + end && i < sizeof allowed / sizeof *allowed; i++) {
        size_t len = strlen(allowed[i]);
        if (end >= len && !strncasecmp(e->url + end - len, allowed[i], len))
            ext = allowed[i];
    }
    if (snprintf(dest, sizeof dest, "%.*s/%s/%s%s", (int)n, folder, dir, name, ext) >=
        (int)sizeof dest)
        return false;
    const char *cover = *e->image ? e->image : show->image;
    json_val *map = member(s, &s->doc, "trackOverrides", JV_OBJ);
    json_val *p = member(s, map, dest, JV_OBJ);
    setstr(s, p, "artist", show->title);
    setstr(s, p, "album", show->title);
    setstr(s, p, "title", e->title);
    if (*cover)
        setstr(s, p, "coverUrl", cover);
    if (s->failed)
        return false;
    *status = podcast_dl_enqueue(root, e->url, dest, e->title, cover, response, sizeof response);
    return (*status == 200 || *status == 202) && save(s, "trackOverrides");
}
bool podcast_change(const char *root, enum podcast_action action, const podcast_feed *feed,
                    const podcast_episode *episode, int *status)
{
    state s = {0};
    bool ok = false;
    if (!load(&s, root))
        goto done;
    if (action == PC_DOWNLOAD) {
        ok = download(&s, root, &feed->show, episode, status);
        goto done;
    }
    json_val *a = member(&s, &s.doc, SUBS, JV_ARR);
    if (!a)
        goto done;
    int i = index_of(a, feed->show.url);
    if (i < 0 && action != PC_ADD) {
        ok = true;
        goto done;
    }
    if (action == PC_REMOVE) {
        json_free(a->children + i);
        a->count--;
        memmove(a->children + i, a->children + i + 1, (a->count - i) * sizeof(json_val));
    } else {
        json_val *p = i < 0 ? add(&s, a, &feed->show, feed->description) : a->children + i;
        if (!p)
            goto done;
        if (action == PC_CHECK_FAILED)
            setnum(&s, p, "lastCheckedAt", s.now);
        else
            snapshot(&s, p, feed, action != PC_CHECK);
    }
    ok = save(&s, SUBS);
done:
    release(&s);
    return ok;
}

static bool is_audio_file(const char *name)
{
    static const char *const exts[] = {".mp3", ".m4a", ".ogg", ".opus", ".flac", ".aac", ".wav"};
    size_t len = strlen(name);
    for (unsigned i = 0; i < sizeof exts / sizeof *exts; i++) {
        size_t el = strlen(exts[i]);
        if (len > el && !strcasecmp(name + len - el, exts[i]))
            return true;
    }
    return false;
}

static void strip_ext(char *dst, size_t cap, const char *name)
{
    snprintf(dst, cap, "%s", name);
    char *dot = strrchr(dst, '.');
    if (dot && dot != dst)
        *dot = 0;
}

static int compare_downloaded_desc(const void *a, const void *b)
{
    const podcast_downloaded *da = a, *db = b;
    if (db->mtime > da->mtime)
        return 1;
    if (db->mtime < da->mtime)
        return -1;
    return strcmp(da->path, db->path);
}

static const char *find_sub_cover(const json_val *subs, const char *show_name)
{
    if (!subs || subs->type != JV_ARR || !show_name || !*show_name)
        return "";
    for (int i = 0; i < subs->count; i++) {
        const json_val *p = subs->children + i;
        if (p->type != JV_OBJ)
            continue;
        const char *title = str(p, "title");
        if (*title && !strcasecmp(title, show_name)) {
            const char *img = str(p, "imageUrl");
            if (*img)
                return img;
        }
    }
    return "";
}

static bool has_downloaded_path(const podcast_downloaded *out, int count, const char *vpath)
{
    for (int i = 0; i < count; i++)
        if (!strcmp(out[i].path, vpath))
            return true;
    return false;
}

static bool normalize_folder(const char *root, const char *in, char *out, size_t cap)
{
    if (!in || !*in)
        return false;
    size_t rlen = root ? strlen(root) : 0;
    if (rlen && !strncmp(in, root, rlen) && (in[rlen] == '/' || in[rlen] == 0))
        in += rlen;
    if (!*in)
        return false;
    for (const char *part = in; *part;) {
        size_t length = strcspn(part, "/");
        if (length == 2 && !strncmp(part, "..", 2))
            return false;
        part += length;
        if (*part)
            part++;
    }
    if (snprintf(out, cap, "%s%s", in[0] == '/' ? "" : "/", in) >= (int)cap)
        return false;
    size_t n = strlen(out);
    while (n > 1 && out[n - 1] == '/')
        out[--n] = 0;
    return true;
}

static void add_scan_folder(const char *root, const char *raw, char folders[][1024], int *nfolders,
                            int max_folders)
{
    if (*nfolders >= max_folders)
        return;
    char norm[1024];
    if (!normalize_folder(root, raw, norm, sizeof norm))
        return;
    for (int i = 0; i < *nfolders; i++)
        if (!strcmp(folders[i], norm))
            return;
    snprintf(folders[(*nfolders)++], 1024, "%s", norm);
}

static void scan_dir_episodes(const char *root, const char *vdir, const char *folder_show,
                              const json_val *overrides, const json_val *subs,
                              podcast_downloaded *out, int *count, int cap, int depth)
{
    if (depth > 3)
        return;
    char full_dir[1024];
    if (snprintf(full_dir, sizeof full_dir, "%s%s", root, vdir) >= (int)sizeof full_dir)
        return;
    DIR *dir = opendir(full_dir);
    if (!dir)
        return;
    struct dirent *ent;
    while ((ent = readdir(dir)) != NULL) {
        const char *name = ent->d_name;
        if (name[0] == '.' && (name[1] == 0 || (name[1] == '.' && name[2] == 0)))
            continue;
        char vpath[1024], fpath[1024];
        if (snprintf(vpath, sizeof vpath, "%s/%s", strcmp(vdir, "/") ? vdir : "", name) >=
                (int)sizeof vpath ||
            snprintf(fpath, sizeof fpath, "%s%s", root, vpath) >= (int)sizeof fpath)
            continue;
        struct stat st;
#ifdef _WIN32
        if (stat(fpath, &st) != 0)
#else
        if (lstat(fpath, &st) != 0)
#endif
            continue;
        if (S_ISDIR(st.st_mode)) {
            if (depth < 3)
                scan_dir_episodes(root, vpath, name, overrides, subs, out, count, cap, depth + 1);
            continue;
        }
        if (!S_ISREG(st.st_mode) || st.st_size <= 0 || !is_audio_file(name))
            continue;
        /* Directory iteration order on a card is unrelated to download time.
         * Keep the newest cap entries, even across multiple import folders. */
        int slot = *count;
        if (slot == cap) {
            slot = 0;
            for (int i = 1; i < cap; i++)
                if (compare_downloaded_desc(out + i, out + slot) > 0)
                    slot = i;
            if (st.st_mtime < out[slot].mtime ||
                (st.st_mtime == out[slot].mtime && strcmp(vpath, out[slot].path) >= 0))
                continue;
        }
        if (has_downloaded_path(out, *count, vpath))
            continue;
        if (*count < cap)
            (*count)++;
        podcast_downloaded *d = out + slot;
        memset(d, 0, sizeof *d);
        snprintf(d->path, sizeof d->path, "%s", vpath);
        d->mtime = (long)st.st_mtime;
        const json_val *ov =
            overrides && overrides->type == JV_OBJ ? json_get(overrides, vpath) : NULL;
        const char *title = ov ? str(ov, "title") : "";
        const char *album = ov ? str(ov, "album") : "";
        const char *artist = ov ? str(ov, "artist") : "";
        const char *cover = ov ? str(ov, "coverUrl") : "";
        if (*title)
            snprintf(d->title, sizeof d->title, "%s", title);
        else
            strip_ext(d->title, sizeof d->title, name);
        if (*album)
            snprintf(d->show, sizeof d->show, "%s", album);
        else if (*artist)
            snprintf(d->show, sizeof d->show, "%s", artist);
        else if (folder_show && *folder_show)
            snprintf(d->show, sizeof d->show, "%s", folder_show);
        if (*cover)
            snprintf(d->cover, sizeof d->cover, "%s", cover);
        else {
            const char *sub_img = find_sub_cover(subs, d->show);
            if (*sub_img)
                snprintf(d->cover, sizeof d->cover, "%s", sub_img);
        }
    }
    closedir(dir);
}

int podcast_scan_downloaded(const char *root, podcast_downloaded *out, int cap)
{
    if (!root || !out || cap <= 0)
        return 0;
    state s = {0};
    bool loaded = load(&s, root);
    const json_val *settings = loaded ? json_get(&s.doc, "settings") : NULL;
    char folders[8][1024];
    int nfolders = 0;
    if (settings && settings->type == JV_OBJ) {
        add_scan_folder(root, str(settings, "podcastImportFolder"), folders, &nfolders, 8);
        const json_val *list = json_get(settings, "podcastFolders");
        if (list && list->type == JV_ARR) {
            for (int i = 0; i < list->count; i++) {
                const json_val *item = list->children + i;
                if (item->type == JV_STR && item->str)
                    add_scan_folder(root, item->str, folders, &nfolders, 8);
            }
        }
    }
    add_scan_folder(root, "/Podcasts", folders, &nfolders, 8);
    const json_val *overrides = loaded ? json_get(&s.doc, "trackOverrides") : NULL;
    const json_val *subs = loaded ? json_get(&s.doc, SUBS) : NULL;
    int count = 0;
    for (int i = 0; i < nfolders; i++)
        scan_dir_episodes(root, folders[i], "", overrides, subs, out, &count, cap, 0);
    release(&s);
    if (count > 1)
        qsort(out, (size_t)count, sizeof *out, compare_downloaded_desc);
    return count;
}
