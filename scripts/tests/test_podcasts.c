/* Regression coverage for the player/web state contract and RSS snapshots. */
#include "json_util.h"
#include "podcast.h"
#include "podcast_dl.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#ifdef _WIN32
#include <direct.h>
#define mkdir(p, m) _mkdir(p)
#endif
#include <utime.h>

static char destination[4096];

static void write_episode(const char *root, const char *name, time_t modified)
{
    char path[4096];
    snprintf(path, sizeof path, "%s/%s", root, name);
    FILE *file = fopen(path, "wb");
    assert(file);
    if (modified)
        assert(fputs("episode", file) >= 0);
    assert(fclose(file) == 0);
    struct utimbuf times = {modified, modified};
    assert(utime(path, &times) == 0);
}

static void test_download_scan(const char *root)
{
    char path[4096];
    snprintf(path, sizeof path, "%s/Custom", root);
    assert(mkdir(path, 0755) == 0);
    snprintf(path, sizeof path, "%s/Podcasts", root);
    assert(mkdir(path, 0755) == 0);
    write_episode(root, "Custom/old.mp3", 1700000000);
    write_episode(root, "Custom/middle.m4a", 1700000010);
    write_episode(root, "Podcasts/latest.ogg", 1700000020);
    write_episode(root, "Podcasts/empty.mp3", 0);
    write_episode(root, "Podcasts/partial.mp3.part", 1700000030);
    podcast_downloaded files[3];
    assert(podcast_scan_downloaded(root, files, 2) == 2);
    assert(!strcmp(files[0].title, "latest"));
    assert(!strcmp(files[1].title, "middle"));
    assert(podcast_scan_downloaded(root, files, 3) == 3);
    assert(!strcmp(files[2].title, "old"));
}

int podcast_dl_enqueue(const char *root, const char *url, const char *dest, const char *title,
                       const char *cover, char *out, size_t cap)
{
    (void)root;
    (void)title;
    (void)cover;
    (void)out;
    (void)cap;
    assert(!strcmp(url, "https://example.test/talk.M4A?token=1"));
    snprintf(destination, sizeof destination, "%s", dest);
    return 202;
}

int podcast_fetch(const char *root, const char *url, char **out, size_t *len, int (*cancel)(void))
{
    (void)root;
    (void)url;
    (void)out;
    (void)len;
    (void)cancel;
    return 500;
}

int main(int argc, char **argv)
{
    assert(argc == 2);
    test_download_scan(argv[1]);
    podcast_feed feed = {0};
    strcpy(feed.show.url, "https://example.test/feed");
    const char *rss =
        "<rss xmlns:i='http://example.test/ns'><channel><title>Show: Name</title>"
        "<image><url>https://example.test/image</url></image>"
        "<item><title>A / talk</title><guid>original</guid>"
        "<i:duration>1:02:03</i:duration>"
        "<description><![CDATA[<p>A &amp; B.</p><p>More&nbsp;notes.</p>]]></description>"
        "<enclosure url='https://example.test/talk.M4A?token=1'/></item>"
        "<item><enclosure url='/relative.mp3'/></item></channel></rss>";
    assert(podcast_parse(&feed, rss, strlen(rss)));
    assert(feed.count == 1 && feed.episodes[0].seconds == 3723);
    assert(!strcmp(feed.episodes[0].description, "A & B. More notes."));
    assert(!strcmp(feed.show.image, "https://example.test/image"));
    assert(podcast_change(argv[1], PC_ADD, &feed, NULL, NULL));
    podcast_list subs = {0};
    assert(podcast_load(argv[1], &subs, false));
    assert(subs.count == 1 && !subs.shows[0].fresh);
    int status;
    assert(podcast_change(argv[1], PC_DOWNLOAD, &feed, feed.episodes, &status));
    assert(status == 202 && !strcmp(destination, "/Custom/Show Name/A talk.m4a"));

    const char *atom =
        "<feed xmlns='http://www.w3.org/2005/Atom'><title>Show</title>"
        "<entry><title>Second</title><id>next</id>"
        "<summary type='xhtml'><div xmlns='http://www.w3.org/1999/xhtml'>"
        "<p>First <em>line</em>.</p><p>Second line.</p></div></summary>"
        "<link rel='enclosure' href='https://example.test/second.mp3'/></entry>"
        "<entry><id>original</id><published>2023-01-02T03:04:05+01:00</published>"
        "<link rel='enclosure' href='https://example.test/talk.M4A?token=1'/></entry></feed>";
    free(feed.episodes);
    feed.episodes = NULL;
    feed.count = 0;
    assert(podcast_parse(&feed, atom, strlen(atom)));
    assert(feed.count == 2 && feed.episodes[1].published == 1672625045000.0);
    assert(!strcmp(feed.episodes[0].description, "First line. Second line."));
    assert(podcast_change(argv[1], PC_CHECK, &feed, NULL, NULL));
    assert(podcast_load(argv[1], &subs, false) && subs.shows[0].fresh);
    assert(podcast_change(argv[1], PC_CHECK, &feed, NULL, NULL));
    assert(podcast_load(argv[1], &subs, false) && subs.shows[0].fresh);
    assert(podcast_change(argv[1], PC_OPEN, &feed, NULL, NULL));
    assert(podcast_load(argv[1], &subs, false) && !subs.shows[0].fresh);

    char path[4096], buf[4096] = {0};
    snprintf(path, sizeof path, "%s/.fiio-disc-host/state.json", argv[1]);
    FILE *f = fopen(path, "rb");
    assert(f && fread(buf, 1, sizeof buf - 1, f));
    fclose(f);
    assert(strstr(buf, "\"unknown\" : [ 5e1, \"keep\" ]"));
    json_val doc;
    assert(json_value(&doc, buf));
    const json_val *override = json_get(json_get(&doc, "trackOverrides"), destination);
    assert(override && !strcmp(json_get(override, "title")->str, "A / talk"));
    json_free(&doc);
    assert(podcast_change(argv[1], PC_REMOVE, &feed, NULL, NULL));
    assert(podcast_load(argv[1], &subs, false) && subs.count == 0);

    // Import subscribed records from the standalone app once per exact URL.
    char library[4096];
    snprintf(library, sizeof library, "%s/apps", argv[1]);
    mkdir(library, 0755);
    strcat(library, "/fiio-disc-podcasts");
    mkdir(library, 0755);
    strcat(library, "/data");
    mkdir(library, 0755);
    strcat(library, "/library-v1");
    f = fopen(library, "wb");
    assert(f);
    unsigned char header[16] = {6, 0, 0, 0, 2};
    unsigned char record[1716] = {0};
    strcpy((char *)record + 4, "Imported");
    strcpy((char *)record + 480, "https://example.test/imported");
    record[1700] = 1;
    assert(fwrite(header, sizeof header, 1, f) == 1);
    assert(fwrite(record, sizeof record, 1, f) == 1);
    assert(fwrite(record, sizeof record, 1, f) == 1);
    assert(fclose(f) == 0);
    assert(podcast_load(argv[1], &subs, true) && subs.count == 1);
    assert(!strcmp(subs.shows[0].title, "Imported"));
    assert(podcast_load(argv[1], &subs, true) && subs.count == 1);

    free(feed.episodes);
    free(subs.shows);
    /* Exercise namespace fallback and multiple allocation boundaries. */
    char large[8192] = "<rss><channel><itunes:author>Author</itunes:author>";
    for (int i = 0; i < 65; i++)
        strcat(large, "<item><title>Title</title><enclosure url='https://example.test/a.mp3'/></item>");
    strcat(large, "</channel></rss>");
    feed = (podcast_feed){0};
    assert(podcast_parse(&feed, large, strlen(large)));
    assert(feed.count == 65 && !strcmp(feed.episodes[64].title, "Title"));
    free(feed.episodes);
    puts("Podcast RSS, snapshots, destination, and state splice passed");
    return 0;
}
