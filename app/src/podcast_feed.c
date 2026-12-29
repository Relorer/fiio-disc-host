#include "podcast.h"
#if defined(PODCASTS_HAVE_EXPAT) && defined(UPDATES_HAVE_CURL)
#include "json_util.h"
#include "podcast_dl.h"
#include <curl/curl.h>
#include <expat.h>
#include <stdlib.h>
#include <string.h>
#include <ctype.h>
#include <time.h>

static bool web(const char *url)
{
    return !strncmp(url, "https://", 8) || !strncmp(url, "http://", 7);
}
static void copy(char *dst, size_t cap, const char *src)
{
    size_t n = strlen(src);
    if (n >= cap) {
        n = cap - 1;
        while (n && (src[n] & 192) == 128)
            n--;
    }
    memcpy(dst, src, n);
    dst[n] = 0;
}
#define COPY(field, value) copy(field, sizeof(field), value)
typedef struct {
    XML_Parser parser;
    podcast_feed *feed;
    int capacity;
    int depth, item, image, used, description_depth, description_rank, best_description;
    podcast_episode ep;
    char text[4097];
} reader;
static const char *local(const char *name)
{
    const char *p = strrchr(name, '|');
    const char *s = p ? p + 1 : name;
    const char *c = strrchr(s, ':');
    return c ? c + 1 : s;
}
static const char *attr(const char **a, const char *name)
{
    for (; *a; a += 2)
        if (!strcmp(local(*a), name))
            return a[1];
    return "";
}
static void start(void *ctx, const char *tag, const char **attrs)
{
    reader *r = ctx;
    const char *name = local(tag);
    r->depth++;
    if (r->depth > 64 ||
        (r->depth == 1 && strcmp(name, "rss") && strcmp(name, "feed") && strcmp(name, "RDF"))) {
        XML_StopParser(r->parser, XML_FALSE);
        return;
    }
    if (r->description_depth) {
        if (r->used < 4096 && (!strcmp(name, "p") || !strcmp(name, "div") || !strcmp(name, "br") ||
                               !strcmp(name, "li")))
            r->text[r->used++] = ' ';
        return;
    }
    r->used = 0;
    if (!r->item && (!strcmp(name, "item") || !strcmp(name, "entry"))) {
        r->item = r->depth;
        memset(&r->ep, 0, sizeof r->ep);
        r->best_description = 0;
    }
    if (r->item && r->depth == r->item + 1) {
        int rank = !strcmp(name, "encoded") || !strcmp(name, "content") ? 1
                   : !strcmp(name, "summary")                           ? 2
                   : !strcmp(name, "description")                       ? 3
                                                                        : 0;
        if (rank > r->best_description) {
            r->description_depth = r->depth;
            r->description_rank = rank;
        }
    }
    const char *href = attr(attrs, "href");
    if (!strcmp(name, "image")) {
        r->image = r->depth;
        if (web(href)) {
            if (r->item)
                COPY(r->ep.image, href);
            else
                COPY(r->feed->show.image, href);
        }
    }
    if (r->item) {
        const char *url = "";
        if (!strcmp(name, "enclosure"))
            url = attr(attrs, "url");
        if (!strcmp(name, "link") && !strcmp(attr(attrs, "rel"), "enclosure"))
            url = href;
        if (web(url) && strlen(url) < sizeof r->ep.url)
            COPY(r->ep.url, url);
    }
}
static void chars(void *ctx, const char *s, int n)
{
    reader *r = ctx;
    if (n > 4096 - r->used) {
        n = 4096 - r->used;
        while (n && (s[n] & 192) == 128)
            n--;
    }
    memcpy(r->text + r->used, s, n);
    r->used += n;
}
static int duration(const char *s)
{
    long total = 0;
    for (int i = 0; i < 3; i++) {
        char *end;
        long part = strtol(s, &end, 10);
        if (end == s || part < 0 || part > 1000000 || total > 1000000)
            return 0;
        total = total * 60 + part;
        if (*end != ':')
            return total;
        s = end + 1;
    }
    return 0;
}
/* curl_getdate handles RSS dates. Atom uses RFC 3339, including offsets. */
static double published_ms(const char *text)
{
    struct tm tm = {0};
    int used = 0;
    if (sscanf(text, "%d-%d-%dT%d:%d:%d%n", &tm.tm_year, &tm.tm_mon, &tm.tm_mday, &tm.tm_hour,
               &tm.tm_min, &tm.tm_sec, &used) == 6 &&
        used) {
        const char *zone = text + used;
        if (*zone == '.')
            zone += 1 + strspn(zone + 1, "0123456789");
        int offset = 0;
        if (*zone == '+' || *zone == '-') {
            int hours, minutes, consumed = 0;
            if (sscanf(zone + 1, "%2d:%2d%n", &hours, &minutes, &consumed) != 2 ||
                zone[consumed + 1] || hours < 0 || hours > 23 || minutes < 0 || minutes > 59)
                return 0;
            offset = (*zone == '-' ? -1 : 1) * (hours * 3600 + minutes * 60);
        } else if (strcmp(zone, "Z")) {
            return 0;
        }
        if (tm.tm_year < 1970 || tm.tm_year > 3000 || tm.tm_mon < 1 || tm.tm_mon > 12 ||
            tm.tm_mday < 1 || tm.tm_mday > 31 || tm.tm_hour < 0 || tm.tm_hour > 23 ||
            tm.tm_min < 0 || tm.tm_min > 59 || tm.tm_sec < 0 || tm.tm_sec > 60)
            return 0;
        tm.tm_year -= 1900;
        tm.tm_mon--;
#ifdef _WIN32
        time_t t = _mkgmtime(&tm);
#else
        time_t t = timegm(&tm);
#endif
        return t > 0 ? (t - offset) * 1000.0 : 0;
    }
    time_t t = curl_getdate(text, NULL);
    return t > 0 ? t * 1000.0 : 0;
}
/* RSS descriptions often carry HTML inside CDATA. Emit plain text for LVGL. */
static void description_text(char *dst, size_t cap, const char *src)
{
    size_t n = 0;
    bool space = false;
    while (*src && n + 1 < cap) {
        if (*src == '<' && src[1] && (isalpha((unsigned char)src[1]) || strchr("/!?", src[1]))) {
            const char *end = strchr(src, '>');
            if (end) {
                src = end + 1;
                space = n > 0;
                continue;
            }
        }
        if (isspace((unsigned char)*src) || !strncmp(src, "&nbsp;", 6)) {
            src += *src == '&' ? 6 : 1;
            space = n > 0;
            continue;
        }
        if (space) {
            if (n + 2 >= cap)
                break;
            dst[n++] = ' ';
            space = false;
        }
        const char *entities[] = {"&amp;", "&lt;", "&gt;", "&quot;", "&apos;", "&#39;"};
        const char values[] = "&<>\"''";
        bool entity = false;
        for (size_t i = 0; *src == '&' && i < sizeof values - 1; i++) {
            size_t len = strlen(entities[i]);
            if (!strncmp(src, entities[i], len)) {
                src += len;
                dst[n++] = values[i];
                entity = true;
                break;
            }
        }
        if (entity)
            continue;
        size_t bytes = 1;
        while ((src[bytes] & 192) == 128)
            bytes++;
        if (n + bytes >= cap)
            break;
        memcpy(dst + n, src, bytes);
        n += bytes;
        src += bytes;
    }
    dst[n] = 0;
}
static void finish(void *ctx, const char *tag)
{
    reader *r = ctx;
    podcast_feed *f = r->feed;
    podcast_episode *e = &r->ep;
    const char *name = local(tag);
    if (r->description_depth) {
        if (r->depth == r->description_depth) {
            r->text[r->used] = 0;
            char plain[sizeof e->description];
            description_text(plain, sizeof plain, r->text);
            if (*plain) {
                COPY(e->description, plain);
                r->best_description = r->description_rank;
            }
            r->description_depth = 0;
            r->used = 0;
        }
        r->depth--;
        return;
    }
    while (r->used && isspace((unsigned char)r->text[r->used - 1]))
        r->used--;
    r->text[r->used] = 0;
    char *v = r->text;
    while (isspace((unsigned char)*v))
        v++;
    if (r->item == r->depth) {
        if (*e->url && f->count < POD_MAX_EPISODES) {
            if (!*e->title)
                COPY(e->title, e->url);
            if (f->count >= r->capacity) {
                int capacity = f->count ? 2 * f->count : 16;
                podcast_episode *grown = realloc(f->episodes, capacity * sizeof(*grown));
                if (!grown) {
                    XML_StopParser(r->parser, XML_FALSE);
                    return;
                }
                f->episodes = grown;
                r->capacity = capacity;
            }
            f->episodes[f->count++] = *e;
        }
        r->item = 0;
    } else if (r->item && r->depth == r->item + 1) {
        if (!strcmp(name, "title"))
            COPY(e->title, v);
        if (!strcmp(name, "guid") || !strcmp(name, "id"))
            COPY(e->guid, v);
        if (!strcmp(name, "duration"))
            e->seconds = duration(v);
        if (!strcmp(name, "pubDate") || !strcmp(name, "published") ||
            (!e->published && !strcmp(name, "updated")))
            e->published = published_ms(v);
    } else if (!r->item && r->image) {
        if (!strcmp(name, "url") && web(v))
            COPY(f->show.image, v);
    } else if (!r->item && r->depth <= 3) {
        if (!strcmp(name, "title") && *v)
            COPY(f->show.title, v);
        if (!strcmp(name, "description") || !strcmp(name, "subtitle"))
            COPY(f->description, v);
        if (!strcmp(name, "author") && *v)
            COPY(f->show.author, v);
    }
    if (r->depth == r->image)
        r->image = 0;
    r->depth--;
    r->used = 0;
}
static void reject_entity(void *ctx, const char *name, int parameter, const char *value, int len,
                          const char *base, const char *system, const char *public_id,
                          const char *notation)
{
    (void)name;
    (void)parameter;
    (void)value;
    (void)len;
    (void)base;
    (void)system;
    (void)public_id;
    (void)notation;
    XML_StopParser(((reader *)ctx)->parser, XML_FALSE);
}
static bool parse_with_mode(podcast_feed *feed, const char *xml, size_t len, bool namespaces,
                            enum XML_Error *out_err)
{
    reader r = {.feed = feed,
                .parser = namespaces ? XML_ParserCreateNS(NULL, '|') : XML_ParserCreate(NULL)};
    if (!r.parser) {
        if (out_err)
            *out_err = XML_ERROR_NO_MEMORY;
        return false;
    }
    XML_SetUserData(r.parser, &r);
    XML_SetElementHandler(r.parser, start, finish);
    XML_SetCharacterDataHandler(r.parser, chars);
    XML_SetEntityDeclHandler(r.parser, reject_entity);
    bool ok = XML_Parse(r.parser, xml, (int)len, XML_TRUE) == XML_STATUS_OK;
    if (out_err)
        *out_err = XML_GetErrorCode(r.parser);
    XML_ParserFree(r.parser);
    return ok;
}
bool podcast_parse(podcast_feed *feed, const char *xml, size_t len)
{
    if (len > 8 * 1024 * 1024)
        return false;
    if (len >= 3 && (unsigned char)xml[0] == 0xEF && (unsigned char)xml[1] == 0xBB &&
        (unsigned char)xml[2] == 0xBF) {
        xml += 3;
        len -= 3;
    }
    enum XML_Error err = XML_ERROR_NONE;
    if (parse_with_mode(feed, xml, len, true, &err))
        return true;
    if (err == XML_ERROR_UNBOUND_PREFIX) {
        /* Some real-world RSS feeds use prefixes like itunes: without declaring xmlns. */
        free(feed->episodes);
        feed->episodes = NULL;
        feed->count = 0;
        return parse_with_mode(feed, xml, len, false, NULL);
    }
    return false;
}
static const char *field(const json_val *obj, const char *name)
{
    const json_val *v = json_get(obj, name);
    return v && v->type == JV_STR ? v->str : "";
}
static bool search(podcast_list *list, const char *body)
{
    json_val doc = {0};
    bool ok = false;
    if (json_value(&doc, body)) {
        const json_val *a = json_get(&doc, "results");
        if (a && a->type == JV_ARR && (list->shows = calloc(16, sizeof(podcast_show)))) {
            ok = true;
            for (int i = 0; i < a->count && list->count < 16; i++) {
                const json_val *p = a->children + i;
                const char *url = field(p, "feedUrl");
                if (!web(url) || strlen(url) >= sizeof list->shows->url)
                    continue;
                podcast_show *o = list->shows + list->count++;
                COPY(o->url, url);
                COPY(o->title, field(p, "collectionName"));
                COPY(o->author, field(p, "artistName"));
                COPY(o->image, field(p, "artworkUrl600"));
                if (!*o->image)
                    COPY(o->image, field(p, "artworkUrl100"));
            }
        }
    }
    json_free(&doc);
    return ok;
}
bool podcast_request(const char *root, const char *query, podcast_feed *feed, podcast_list *results,
                     int (*cancel)(void))
{
    char url[6600], *body = NULL;
    size_t len = 0;
    bool direct = web(query);
    if (!direct) {
        if (!results)
            return false;
        CURL *curl = curl_easy_init();
        if (!curl)
            return false;
        char *term = curl_easy_escape(curl, query, 0);
        curl_easy_cleanup(curl);
        if (!term)
            return false;
        snprintf(url, sizeof url,
                 "https://itunes.apple.com/search?media=podcast&entity=podcast&limit=16&term=%s",
                 term);
        curl_free(term);
    } else
        COPY(feed->show.url, query);
    if (cancel() || podcast_fetch(root, direct ? query : url, &body, &len, cancel) != 200)
        return false;
    bool ok = !cancel() && (direct ? podcast_parse(feed, body, len) : search(results, body));
    if (ok && direct && !*feed->show.title)
        COPY(feed->show.title, query);
    free(body);
    return ok;
}
#else
bool podcast_request(const char *root, const char *query, podcast_feed *feed, podcast_list *results,
                     int (*cancel)(void))
{
    (void)root;
    (void)query;
    (void)feed;
    (void)results;
    (void)cancel;
    return false;
}
#endif
