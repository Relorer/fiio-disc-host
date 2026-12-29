#include "thread_label.h"
#include "podcast_dl.h"
#include "power_manager.h"
#include "pathutil.h"

#include <errno.h>
#include <limits.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>
#ifdef _WIN32
#include <direct.h>
#define mkdir(p,m) _mkdir(p)
#endif

#ifdef UPDATES_HAVE_CURL
#include <curl/curl.h>
#endif

#define MAX_PROXY_BYTES (8 * 1024 * 1024 + 1) /* includes trailing NUL */

typedef struct {
    bool used;
    unsigned int id;
    pdl_state_t state;
    char url[2048];
    char dest[PATH_MAX];
    char title[256];
    char cover_url[1024];
    char root[PATH_MAX];
    char error[128];
    unsigned long long downloaded;
    unsigned long long total;
    long started_at;
    long finished_at;
} pdl_job_t;

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static pdl_job_t g_jobs[MAX_PODCAST_JOBS];
#ifdef UPDATES_HAVE_CURL
static unsigned int g_next_id = 1;
static bool g_worker_running = false;
#endif

static bool is_web_url(const char *url)
{
    if (!url)
        return false;
    return strncmp(url, "https://", 8) == 0 || strncmp(url, "http://", 7) == 0;
}

static void json_escape_copy(char *dst, size_t dst_size, const char *src)
{
    if (!dst || dst_size == 0)
        return;
    size_t j = 0;
    if (!src) {
        dst[0] = '\0';
        return;
    }
    for (size_t i = 0; src[i] && j + 2 < dst_size; ++i) {
        unsigned char c = (unsigned char)src[i];
        if (c == '"' || c == '\\') {
            if (j + 3 >= dst_size)
                break;
            dst[j++] = '\\';
            dst[j++] = (char)c;
        } else if (c == '\n') {
            if (j + 3 >= dst_size)
                break;
            dst[j++] = '\\';
            dst[j++] = 'n';
        } else if (c == '\r') {
            if (j + 3 >= dst_size)
                break;
            dst[j++] = '\\';
            dst[j++] = 'r';
        } else if (c == '\t') {
            if (j + 3 >= dst_size)
                break;
            dst[j++] = '\\';
            dst[j++] = 't';
        } else if (c >= 0x20) {
            dst[j++] = (char)c;
        }
    }
    dst[j] = '\0';
}

#ifdef UPDATES_HAVE_CURL
static bool mkdir_p(const char *path)
{
    char tmp[PATH_MAX];
    size_t len = strlen(path);
    if (len == 0 || len >= sizeof(tmp))
        return false;
    memcpy(tmp, path, len + 1);
    while (len > 1 && tmp[len - 1] == '/')
        tmp[--len] = '\0';
    for (char *p = tmp + 1; *p; ++p) {
        if (*p == '/') {
            *p = '\0';
            if (mkdir(tmp, 0755) != 0 && errno != EEXIST)
                return false;
            *p = '/';
        }
    }
    if (mkdir(tmp, 0755) != 0 && errno != EEXIST)
        return false;
    return true;
}
#endif

void podcast_dl_detect_json(const char *root, char *out, size_t out_size)
{
    char app_json[PATH_MAX];
    char lib_path[PATH_MAX];
    struct stat st;
    bool installed = false;
    bool has_lib = false;

    if (snprintf(app_json, sizeof(app_json), "%s/apps/fiio-disc-podcasts/app.json", root)
            < (int)sizeof(app_json) &&
        stat(app_json, &st) == 0 && S_ISREG(st.st_mode)) {
        installed = true;
    }
    if (snprintf(lib_path, sizeof(lib_path), "%s/apps/fiio-disc-podcasts/data/library-v1", root)
            < (int)sizeof(lib_path) &&
        stat(lib_path, &st) == 0 && S_ISREG(st.st_mode)) {
        has_lib = true;
    }

    snprintf(out, out_size,
             "{\"installed\":%s,\"hasLibrary\":%s,\"mediaFolder\":\"/Podcasts\"}",
             installed ? "true" : "false", has_lib ? "true" : "false");
}

#ifdef UPDATES_HAVE_CURL

static pthread_once_t g_curl_once = PTHREAD_ONCE_INIT;

static void curl_global_init_cb(void)
{
    curl_global_init(CURL_GLOBAL_DEFAULT);
}

static void ensure_curl_init(void)
{
    pthread_once(&g_curl_once, curl_global_init_cb);
}

static void podcast_log(const char *root, const char *fmt, ...)
{
#ifdef _WIN32
    (void)root;
    (void)fmt;
    return;
#else
    if (!root || !root[0])
        return;
    char path[PATH_MAX];
    if (snprintf(path, sizeof(path), "%s/apps/fiio-disc-host/data/podcast.log", root) >=
        (int)sizeof(path))
        return;
    FILE *file = fopen(path, "a");
    if (!file)
        return;
    struct timeval tv;
    gettimeofday(&tv, NULL);
    struct tm broken;
    localtime_r(&tv.tv_sec, &broken);
    char stamp[32];
    strftime(stamp, sizeof(stamp), "%Y-%m-%d %H:%M:%S", &broken);
    fprintf(file, "%s.%03d ", stamp, (int)(tv.tv_usec / 1000));
    va_list args;
    va_start(args, fmt);
    vfprintf(file, fmt, args);
    va_end(args);
    fputc('\n', file);
    fclose(file);
#endif
}

static size_t date_header_cb(char *buffer, size_t size, size_t nitems, void *userdata)
{
    size_t total = size * nitems;
    time_t *out = userdata;
    /* libcurl supplies a byte span without a terminating NUL. */
    char date[128];
    if (total > 6 && total - 5 < sizeof date && strncasecmp(buffer, "Date:", 5) == 0) {
        memcpy(date, buffer + 5, total - 5);
        date[total - 5] = 0;
        const char *val = date + strspn(date, " \t");
        time_t parsed = curl_getdate(val, NULL);
        if (parsed >= 1704067200L && parsed < 2147483640L)
            *out = parsed;
    }
    return total;
}

static bool sync_clock_from_http(const char *root)
{
#ifdef _WIN32
    (void)root;
    return false;
#else
    static const char *const urls[] = {
        "http://www.google.com/generate_204",
        "http://github.com/",
        NULL,
    };
    for (int i = 0; urls[i]; ++i) {
        CURL *curl = curl_easy_init();
        if (!curl)
            return false;
        time_t net_time = 0;
        curl_easy_setopt(curl, CURLOPT_URL, urls[i]);
        curl_easy_setopt(curl, CURLOPT_NOBODY, 1L);
        curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 0L);
        curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
        curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 5L);
        curl_easy_setopt(curl, CURLOPT_TIMEOUT, 8L);
        curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, date_header_cb);
        curl_easy_setopt(curl, CURLOPT_HEADERDATA, &net_time);
        CURLcode code = curl_easy_perform(curl);
        curl_easy_cleanup(curl);
        if (code == CURLE_OK && net_time >= 1704067200L && net_time < 2147483640L) {
            struct timeval tv = {.tv_sec = net_time, .tv_usec = 0};
            if (settimeofday(&tv, NULL) == 0) {
                podcast_log(root, "clock: synced from %s to %ld", urls[i], (long)net_time);
                return true;
            }
            podcast_log(root, "clock: settimeofday failed for %ld", (long)net_time);
            return false;
        }
    }
    podcast_log(root, "clock: failed to obtain HTTP Date");
    return false;
#endif
}

static const char *find_ca_bundle(const char *root, char *buf, size_t buf_size)
{
    struct stat st;
    /* Shipped bundle (under the share root), then absolute and system locations so a
     * missing/renamed mount still leaves curl with trusted roots. */
    static const char *shipped[] = {"fiio-disc-host", "fiio-disc-podcasts"};
    static const char *system[] = {"/apps/fiio-disc-host/ca-certificates.crt",
                                   "/apps/fiio-disc-podcasts/ca-certificates.crt",
                                   "/etc/ssl/certs/ca-certificates.crt",
                                   "/usr/lib/ssl/certs/ca-certificates.crt"};
    for (unsigned i = 0; i < sizeof shipped / sizeof *shipped; ++i) {
        if (snprintf(buf, buf_size, "%s/apps/%s/ca-certificates.crt", root, shipped[i]) <
                (int)buf_size &&
            stat(buf, &st) == 0 && S_ISREG(st.st_mode) && st.st_size > 0)
            return buf;
    }
    for (unsigned i = 0; i < sizeof system / sizeof *system; ++i) {
        if (snprintf(buf, buf_size, "%s", system[i]) < (int)buf_size &&
            stat(buf, &st) == 0 && S_ISREG(st.st_mode) && st.st_size > 0)
            return buf;
    }
    return NULL;
}

typedef struct {
    unsigned int job_id;
} progress_ctx_t;

static int curl_progress_cb(void *clientp, curl_off_t dltotal, curl_off_t dlnow,
                            curl_off_t ultotal, curl_off_t ulnow)
{
    (void)ultotal;
    (void)ulnow;
    progress_ctx_t *ctx = (progress_ctx_t *)clientp;
    pthread_mutex_lock(&g_lock);
    for (int i = 0; i < MAX_PODCAST_JOBS; ++i) {
        if (g_jobs[i].used && g_jobs[i].id == ctx->job_id) {
            if (dlnow > 0 && g_jobs[i].downloaded != (unsigned long long)dlnow) power_network_activity();
            if (dlnow >= 0)
                g_jobs[i].downloaded = (unsigned long long)dlnow;
            if (dltotal > 0)
                g_jobs[i].total = (unsigned long long)dltotal;
            break;
        }
    }
    pthread_mutex_unlock(&g_lock);
    return 0;
}

static bool curl_download_to_file(const char *root, const char *url, const char *dest,
                                  unsigned int job_id, char *err_buf, size_t err_size)
{
    char part[PATH_MAX + 8];
    if (snprintf(part, sizeof(part), "%s.part", dest) >= (int)sizeof(part)) {
        snprintf(err_buf, err_size, "Path too long");
        return false;
    }

    FILE *fp = fopen(part, "wb");
    if (!fp) {
        snprintf(err_buf, err_size, "Cannot open file for writing");
        return false;
    }

    ensure_curl_init();
    CURL *curl = curl_easy_init();
    if (!curl) {
        fclose(fp);
        unlink(part);
        snprintf(err_buf, err_size, "curl init failed");
        return false;
    }

    char ca_buf[PATH_MAX];
    const char *ca = find_ca_bundle(root, ca_buf, sizeof(ca_buf));
    progress_ctx_t pctx = { .job_id = job_id };

    curl_easy_setopt(curl, CURLOPT_URL, url);
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
#if LIBCURL_VERSION_NUM >= 0x075500
    curl_easy_setopt(curl, CURLOPT_REDIR_PROTOCOLS_STR, "http,https");
#else
    curl_easy_setopt(curl, CURLOPT_REDIR_PROTOCOLS, CURLPROTO_HTTP | CURLPROTO_HTTPS);
#endif
    curl_easy_setopt(curl, CURLOPT_MAXREDIRS, 10L);
    curl_easy_setopt(curl, CURLOPT_FAILONERROR, 1L);
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 20L);
    curl_easy_setopt(curl, CURLOPT_LOW_SPEED_LIMIT, 1024L);
    curl_easy_setopt(curl, CURLOPT_LOW_SPEED_TIME, 30L);
    curl_easy_setopt(curl, CURLOPT_USERAGENT, "fiio-disc-host/podcast-dl");
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, fp);
    if (ca)
        curl_easy_setopt(curl, CURLOPT_CAINFO, ca);
    if (job_id > 0) {
        curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 0L);
        curl_easy_setopt(curl, CURLOPT_XFERINFOFUNCTION, curl_progress_cb);
        curl_easy_setopt(curl, CURLOPT_XFERINFODATA, &pctx);
    }

    power_network_activity();
    CURLcode res = curl_easy_perform(curl);
    power_network_activity();
    if (res == CURLE_PEER_FAILED_VERIFICATION && time(NULL) < 1704067200L &&
        sync_clock_from_http(root)) {
        if (fseek(fp, 0, SEEK_SET) || ftruncate(fileno(fp), 0)) {
            res = CURLE_WRITE_ERROR;
        } else {
            power_network_activity();
            res = curl_easy_perform(curl);
            power_network_activity();
        }
    }
    long http = 0;
    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &http);
    curl_easy_cleanup(curl);
    bool has_data = ftell(fp) > 0;
    int close_rc = fclose(fp);

    if (res != CURLE_OK || close_rc != 0 || !has_data || http != 200) {
        unlink(part);
        podcast_log(root, "dl failed: %s curl=%d (%s) http=%ld ca=%s now=%ld", url, (int)res,
                    curl_easy_strerror(res), http, ca ? ca : "none", (long)time(NULL));
        if (res != CURLE_OK)
            snprintf(err_buf, err_size, "%s", curl_easy_strerror(res));
        else if (close_rc)
            snprintf(err_buf, err_size, "Disk write error");
        else
            snprintf(err_buf, err_size, "Invalid audio response (HTTP %ld)", http);
        return false;
    }

    if (rename(part, dest) != 0) {
        unlink(part);
        snprintf(err_buf, err_size, "Rename failed");
        return false;
    }
    return true;
}

static void *download_worker(void *arg)
{
    thread_label("podcast");
    (void)arg;
    for (;;) {
        unsigned int job_id = 0;
        char root[PATH_MAX];
        char url[2048];
        char dest[PATH_MAX];

        pthread_mutex_lock(&g_lock);
        /* Pick the oldest queued job (strictly 1 download at a time, FIFO). */
        unsigned int best_id = 0;
        int slot = -1;
        for (int i = 0; i < MAX_PODCAST_JOBS; ++i) {
            if (g_jobs[i].used && g_jobs[i].state == PDL_QUEUED) {
                if (slot < 0 || g_jobs[i].id < best_id) {
                    slot = i;
                    best_id = g_jobs[i].id;
                }
            }
        }
        if (slot < 0) {
            g_worker_running = false;
            pthread_mutex_unlock(&g_lock);
            return NULL;
        }
        job_id = g_jobs[slot].id;
        g_jobs[slot].state = PDL_DOWNLOADING;
        snprintf(root, sizeof(root), "%s", g_jobs[slot].root);
        snprintf(url, sizeof(url), "%s", g_jobs[slot].url);
        snprintf(dest, sizeof(dest), "%s", g_jobs[slot].dest);
        pthread_mutex_unlock(&g_lock);

        /* Ensure parent directory exists. */
        char dir[PATH_MAX];
        snprintf(dir, sizeof(dir), "%s", dest);
        char *slash = strrchr(dir, '/');
        if (slash && slash != dir) {
            *slash = '\0';
            mkdir_p(dir);
        }

        char err[128] = "";
        bool ok = curl_download_to_file(root, url, dest, job_id, err, sizeof(err));

        pthread_mutex_lock(&g_lock);
        for (int i = 0; i < MAX_PODCAST_JOBS; ++i) {
            if (g_jobs[i].used && g_jobs[i].id == job_id) {
                g_jobs[i].state = ok ? PDL_DONE : PDL_ERROR;
                g_jobs[i].finished_at = (long)time(NULL);
                if (!ok)
                    snprintf(g_jobs[i].error, sizeof(g_jobs[i].error), "%s", err);
                else if (g_jobs[i].total > 0)
                    g_jobs[i].downloaded = g_jobs[i].total;
                break;
            }
        }
        pthread_mutex_unlock(&g_lock);
    }
}

typedef struct {
    char *buf;
    size_t len;
    size_t cap;
    bool overflow;
} mem_sink_t;

static size_t mem_write_cb(void *ptr, size_t size, size_t nmemb, void *userdata)
{
    mem_sink_t *sink = (mem_sink_t *)userdata;
    size_t n = size * nmemb;
    if (sink->len + n + 1 > MAX_PROXY_BYTES) {
        sink->overflow = true;
        return 0;
    }
    if (sink->len + n + 1 > sink->cap) {
        size_t new_cap = sink->cap ? sink->cap * 2 : 16384;
        while (new_cap < sink->len + n + 1)
            new_cap *= 2;
        if (new_cap > MAX_PROXY_BYTES)
            new_cap = MAX_PROXY_BYTES;
        char *nb = (char *)realloc(sink->buf, new_cap);
        if (!nb)
            return 0;
        sink->buf = nb;
        sink->cap = new_cap;
    }
    memcpy(sink->buf + sink->len, ptr, n);
    sink->len += n;
    sink->buf[sink->len] = '\0';
    return n;
}

#endif /* UPDATES_HAVE_CURL */

int podcast_dl_enqueue(const char *root, const char *url, const char *dest_rel,
                       const char *title, const char *cover_url,
                       char *out, size_t out_size)
{
    if (!is_web_url(url) || strlen(url) >= sizeof(g_jobs[0].url) || !dest_rel || !dest_rel[0]) {
        snprintf(out, out_size, "{\"ok\":false,\"error\":\"Invalid url or dest\"}");
        return 400;
    }

#ifdef PREVIEW
    (void)root;
    (void)title;
    (void)cover_url;
    snprintf(out, out_size, "{\"ok\":false}");
    return 501;
#else
    char vpath[PATH_MAX];
    const char *rel = dest_rel;
    while (*rel == '/')
        ++rel;
    if (snprintf(vpath, sizeof(vpath), "/%s", rel) >= (int)sizeof(vpath)) {
        snprintf(out, out_size, "{\"ok\":false,\"error\":\"Path too long\"}");
        return 400;
    }

    char full_dest[PATH_MAX];
    if (!pathutil_resolve(root, vpath, full_dest, sizeof(full_dest))) {
        snprintf(out, out_size, "{\"ok\":false,\"error\":\"Forbidden path\"}");
        return 403;
    }

    struct stat st;
    if (stat(full_dest, &st) == 0 && S_ISREG(st.st_mode) && st.st_size > 0) {
        snprintf(out, out_size, "{\"ok\":true,\"alreadyExists\":true}");
        return 200;
    }

#ifndef UPDATES_HAVE_CURL
    (void)title;
    (void)cover_url;
    snprintf(out, out_size, "{\"ok\":false,\"error\":\"libcurl not available in this build\"}");
    return 501;
#else
    pthread_mutex_lock(&g_lock);
    int slot = -1;
    for (int i = 0; i < MAX_PODCAST_JOBS; ++i) {
        const pdl_job_t *job = &g_jobs[i];
        if (!job->used || strcmp(job->dest, full_dest))
            continue;
        if (job->state <= PDL_DOWNLOADING) {
            snprintf(out, out_size, "{\"ok\":true,\"id\":%u}", job->id);
            pthread_mutex_unlock(&g_lock);
            return 202;
        }
        /* A retry replaces the previous result for this destination. */
        slot = i;
    }
    /* Reuse a free slot or the oldest finished slot. */
    for (int i = 0; slot < 0 && i < MAX_PODCAST_JOBS; ++i) {
        if (!g_jobs[i].used) {
            slot = i;
            break;
        }
    }
    if (slot < 0) {
        long oldest = LONG_MAX;
        for (int i = 0; i < MAX_PODCAST_JOBS; ++i) {
            if ((g_jobs[i].state == PDL_DONE || g_jobs[i].state == PDL_ERROR) &&
                g_jobs[i].finished_at < oldest) {
                oldest = g_jobs[i].finished_at;
                slot = i;
            }
        }
    }
    if (slot < 0) {
        pthread_mutex_unlock(&g_lock);
        snprintf(out, out_size, "{\"ok\":false,\"error\":\"Download queue full\"}");
        return 429;
    }

    unsigned int id = g_next_id++;
    memset(&g_jobs[slot], 0, sizeof(g_jobs[slot]));
    g_jobs[slot].used = true;
    g_jobs[slot].id = id;
    g_jobs[slot].state = PDL_QUEUED;
    g_jobs[slot].started_at = (long)time(NULL);
    snprintf(g_jobs[slot].root, sizeof(g_jobs[slot].root), "%s", root);
    snprintf(g_jobs[slot].url, sizeof(g_jobs[slot].url), "%s", url);
    snprintf(g_jobs[slot].dest, sizeof(g_jobs[slot].dest), "%s", full_dest);
    snprintf(g_jobs[slot].title, sizeof(g_jobs[slot].title), "%s", title ? title : "");
    snprintf(g_jobs[slot].cover_url, sizeof(g_jobs[slot].cover_url), "%s",
             cover_url ? cover_url : "");
    /* Publish a queued job only after its worker has started. */
    if (!g_worker_running) {
        pthread_t th;
        pthread_attr_t attr;
        pthread_attr_init(&attr);
        pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
        if (pthread_create(&th, &attr, download_worker, NULL) != 0) {
            pthread_attr_destroy(&attr);
            g_jobs[slot].state = PDL_ERROR;
            g_jobs[slot].finished_at = (long)time(NULL);
            snprintf(g_jobs[slot].error, sizeof(g_jobs[slot].error), "Cannot start worker");
            pthread_mutex_unlock(&g_lock);
            snprintf(out, out_size, "{\"ok\":false,\"error\":\"Cannot start worker\"}");
            return 500;
        }
        pthread_attr_destroy(&attr);
        g_worker_running = true;
    }
    pthread_mutex_unlock(&g_lock);

    snprintf(out, out_size, "{\"ok\":true,\"id\":%u}", id);
    return 202;
#endif
#endif /* PREVIEW */
}

void podcast_dl_list_json(char *out, size_t out_size)
{
    size_t pos = 0;
    if (out_size < 16) {
        if (out_size > 0)
            out[0] = '\0';
        return;
    }
    pos += (size_t)snprintf(out + pos, out_size - pos, "{\"jobs\":[");
    bool first = true;

    pthread_mutex_lock(&g_lock);
    for (int i = 0; i < MAX_PODCAST_JOBS; ++i) {
        const pdl_job_t *j = &g_jobs[i];
        if (!j->used)
            continue;
        const char *st = j->state == PDL_QUEUED ? "queued" :
                         j->state == PDL_DOWNLOADING ? "downloading" :
                         j->state == PDL_DONE ? "done" : "error";
        char title_esc[512];
        char err_esc[256];
        json_escape_copy(title_esc, sizeof(title_esc), j->title);
        json_escape_copy(err_esc, sizeof(err_esc), j->error);
        const char *base = strrchr(j->dest, '/');
        char name_esc[512];
        json_escape_copy(name_esc, sizeof(name_esc), base ? base + 1 : j->dest);

        char entry[1600];
        int n = snprintf(entry, sizeof(entry),
                         "%s{\"id\":%u,\"state\":\"%s\",\"title\":\"%s\","
                         "\"file\":\"%s\",\"downloaded\":%llu,\"total\":%llu,"
                         "\"error\":\"%s\"}",
                         first ? "" : ",", j->id, st, title_esc, name_esc, j->downloaded, j->total,
                         err_esc);
        if (n > 0 && pos + (size_t)n + 4 < out_size) {
            memcpy(out + pos, entry, (size_t)n);
            pos += (size_t)n;
            first = false;
        }
    }
    pthread_mutex_unlock(&g_lock);

    snprintf(out + pos, out_size - pos, "]}");
}

int podcast_dl_progress(podcast_progress jobs[MAX_PODCAST_JOBS])
{
    int n = 0;
    pthread_mutex_lock(&g_lock);
    for (int i = 0; i < MAX_PODCAST_JOBS; i++) {
        const pdl_job_t *job = &g_jobs[i];
        if (!job->used)
            continue;
        podcast_progress *p = &jobs[n++];
        strcpy(p->url, job->url);
        p->state = job->state;
        p->percent = 0;
        if (job->total)
            p->percent = job->downloaded >= job->total ? 100 :
                         (int)(100.0 * job->downloaded / job->total);
    }
    pthread_mutex_unlock(&g_lock);
    return n;
}

int podcast_dl_snapshot(podcast_job jobs[MAX_PODCAST_JOBS])
{
    int n = 0;
    pthread_mutex_lock(&g_lock);
    for (int i = 0; i < MAX_PODCAST_JOBS; i++) {
        const pdl_job_t *j = g_jobs + i;
        if (!j->used)
            continue;
        podcast_job *o = jobs + n++;
        o->id = j->id;
        o->state = j->state;
        o->downloaded = j->downloaded;
        o->total = j->total;
        snprintf(o->title, sizeof o->title, "%s", j->title);
        snprintf(o->file, sizeof o->file, "%s", j->dest);
        snprintf(o->error, sizeof o->error, "%s", j->error);
        snprintf(o->cover, sizeof o->cover, "%s", j->cover_url);
    }
    pthread_mutex_unlock(&g_lock);
    return n;
}
#ifdef UPDATES_HAVE_CURL
typedef struct {
    int (*cancel)(void);
    curl_off_t downloaded;
} fetch_progress_context;

static int fetch_progress(void *ctx, curl_off_t total, curl_off_t downloaded,
                          curl_off_t upload_total, curl_off_t uploaded)
{
    (void)total;
    (void)upload_total;
    (void)uploaded;
    fetch_progress_context *progress = ctx;
    if (progress->cancel())
        return 1;
    if (downloaded > progress->downloaded) {
        power_network_activity();
        progress->downloaded = downloaded;
    }
    return 0;
}
#endif
int podcast_dl_proxy(const char *root, const char *url, char **out_body, size_t *out_len)
{
    return podcast_fetch(root, url, out_body, out_len, NULL);
}

#ifdef UPDATES_HAVE_CURL
static int podcast_fetch_once(const char *root, const char *url, const char *ca,
                              mem_sink_t *sink, int (*cancel)(void), CURLcode *out_res,
                              long *out_http)
{
    CURL *curl = curl_easy_init();
    if (!curl) {
        *out_res = CURLE_FAILED_INIT;
        *out_http = 0;
        return 500;
    }
    fetch_progress_context progress = {.cancel = cancel};
    if (cancel) {
        curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 0L);
        curl_easy_setopt(curl, CURLOPT_XFERINFOFUNCTION, fetch_progress);
        curl_easy_setopt(curl, CURLOPT_XFERINFODATA, &progress);
    }
    if (ca)
        curl_easy_setopt(curl, CURLOPT_CAINFO, ca);
    curl_easy_setopt(curl, CURLOPT_URL, url);
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
#if LIBCURL_VERSION_NUM >= 0x075500
    curl_easy_setopt(curl, CURLOPT_REDIR_PROTOCOLS_STR, "http,https");
#else
    curl_easy_setopt(curl, CURLOPT_REDIR_PROTOCOLS, CURLPROTO_HTTP | CURLPROTO_HTTPS);
#endif
    curl_easy_setopt(curl, CURLOPT_MAXREDIRS, 10L);
    curl_easy_setopt(curl, CURLOPT_FAILONERROR, 1L);
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_ACCEPT_ENCODING, "");
    curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT, 15L);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT, 45L);
    curl_easy_setopt(curl, CURLOPT_USERAGENT, "fiio-disc-host/podcast-rss");
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, mem_write_cb);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, sink);

    power_network_activity();
    CURLcode res = curl_easy_perform(curl);
    power_network_activity();
    long http = 0;
    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &http);
    curl_easy_cleanup(curl);
    *out_res = res;
    *out_http = http;
    if (res != CURLE_OK || sink->overflow || !sink->buf) {
        podcast_log(root, "fetch failed: %s curl=%d (%s) http=%ld overflow=%d ca=%s now=%ld",
                    url, (int)res, curl_easy_strerror(res), http, sink->overflow ? 1 : 0,
                    ca ? ca : "none", (long)time(NULL));
        if (sink->overflow)
            return 413;
        if (res == CURLE_OPERATION_TIMEDOUT)
            return 504;
        return 502;
    }
    return 200;
}
#endif

int podcast_fetch(const char *root, const char *url, char **out_body, size_t *out_len,
                  int (*cancel)(void))
{
    *out_body = NULL;
    *out_len = 0;
    if (!is_web_url(url))
        return 400;
#ifndef UPDATES_HAVE_CURL
    (void)root;
    (void)cancel;
    return 501;
#else
    ensure_curl_init();
    char ca_buf[PATH_MAX];
    const char *ca = find_ca_bundle(root, ca_buf, sizeof(ca_buf));
    if (!ca)
        podcast_log(root, "fetch warning: no CA bundle found for %s (root=%s)", url,
                    root ? root : "");
    mem_sink_t sink = {0};
    CURLcode res = CURLE_OK;
    long http = 0;
    int status = podcast_fetch_once(root, url, ca, &sink, cancel, &res, &http);
    if (status != 200 && res == CURLE_PEER_FAILED_VERIFICATION && time(NULL) < 1704067200L &&
        sync_clock_from_http(root)) {
        free(sink.buf);
        sink = (mem_sink_t){0};
        status = podcast_fetch_once(root, url, ca, &sink, cancel, &res, &http);
    }
    if (status != 200) {
        free(sink.buf);
        return status;
    }
    *out_body = sink.buf;
    *out_len = sink.len;
    return 200;
#endif
}
