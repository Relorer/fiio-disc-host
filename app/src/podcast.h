#pragma once
#include <stdbool.h>
#include <stddef.h>

enum { POD_MAX_EPISODES = 1024 };

typedef struct {
    char url[2048], title[384], image[1024], author[256];
    double checked;
    bool fresh;
} podcast_show;
typedef struct {
    char title[384], url[2048], guid[1024], image[1024];
    char description[1537];
    double published;
    int seconds;
} podcast_episode;
typedef struct {
    podcast_show show;
    char description[4097];
    podcast_episode *episodes;
    int count;
} podcast_feed;
typedef struct {
    podcast_show *shows;
    int count;
} podcast_list;

bool podcast_load(const char *root, podcast_list *list, bool import);
enum podcast_action { PC_ADD, PC_REMOVE, PC_OPEN, PC_CHECK, PC_CHECK_FAILED, PC_DOWNLOAD };
bool podcast_change(const char *root, enum podcast_action action, const podcast_feed *feed,
                    const podcast_episode *episode, int *status);
bool podcast_parse(podcast_feed *feed, const char *xml, size_t len);
bool podcast_request(const char *root, const char *query, podcast_feed *feed, podcast_list *results,
                     int (*cancel)(void));

typedef struct {
    char path[4096];
    char title[256];
    char show[384];
    char cover[1024];
    long mtime;
} podcast_downloaded;

/* Scans podcastImportFolder on disk and enriches entries with trackOverrides
 * (title, show, coverUrl) and podcastSubscriptions cover URLs. Sorted newest first. */
int podcast_scan_downloaded(const char *root, podcast_downloaded *out, int cap);
