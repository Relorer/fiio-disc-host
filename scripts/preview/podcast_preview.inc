/* Fixture data for the Windows capture. No network or card writes. */
static const podcast_show demo_shows[] = {
    {.url = "https://example.test/night",
     .title = "Ночной маршрут",
     .author = "Студия «Переулок»",
     .image = "demo://night",
     .fresh = true},
    {.url = "https://example.test/forest",
     .title = "Голоса леса",
     .author = "Анна Белова",
     .image = "demo://forest"},
    {.url = "https://example.test/listening",
     .title = "Как слышит город",
     .author = "Лаборатория звука",
     .image = "demo://city"},
    {.url = "https://example.test/time",
     .title = "Машина времени",
     .author = "Музей повседневности",
     .image = "demo://time"},
};
static const podcast_episode demo_episodes[] = {
    {.title = "До первого поезда",
     .seconds = 2588,
     .published = 1798156800000.0,
     .image = "demo://night-train",
     .description = "Почему ночной город звучит иначе? Идём от трамвайного депо до вокзала "
                    "и слушаем, как меняется улица до первого утреннего поезда. В выпуске "
                    "рассказываем, где записывали звуки и как их различать."},
    {.title = "Эхо под мостом",
     .seconds = 1932,
     .published = 1797552000000.0,
     .image = "demo://night-bridge",
     .description = "Зачем мы слышим эхо под мостом и как его записать."},
    {.title = "Пустая платформа",
     .seconds = 2231,
     .published = 1796947200000.0,
     .image = "demo://night-platform",
     .description = "Что слышно на вокзале между последним и первым рейсами."},
};

static void pod_demo_read_subs(void)
{
    free(pod_subs.shows);
    /* The "many" fixture fills the page so the subscriptions list actually
     * scrolls (the three-show fixture fits into the list box). */
    int cap = pod_demo_many ? 14 : 3;
    pod_subs.shows = calloc(cap, sizeof(podcast_show));
    pod_subs.count = 0;
    if (!pod_subs.shows)
        return;
    if (pod_demo_many) {
        for (int i = 0; i < cap; i++) {
            const podcast_show *demo = &demo_shows[i % 4];
            podcast_show show = *demo;
            if (i >= 4)
                snprintf(show.title, sizeof show.title, "%s %d", demo->title, i + 1);
            pod_subs.shows[pod_subs.count++] = show;
        }
        return;
    }
    if (pod_demo_subscribed)
        pod_subs.shows[pod_subs.count++] = demo_shows[0];
    pod_subs.shows[pod_subs.count++] = demo_shows[1];
    pod_subs.shows[pod_subs.count++] = demo_shows[3];
}

static void pod_demo_results(void)
{
    free(pod_results.shows);
    pod_results.shows = malloc(sizeof demo_shows);
    pod_results.count = pod_results.shows ? 3 : 0;
    if (pod_results.shows)
        memcpy(pod_results.shows, demo_shows, sizeof demo_shows);
}

static void pod_demo_feed(const podcast_show *show)
{
    free(pod_feed.episodes);
    pod_feed = (podcast_feed){.show = *show};
    pod_feed.episodes = malloc(sizeof demo_episodes);
    if (pod_feed.episodes) {
        memcpy(pod_feed.episodes, demo_episodes, sizeof demo_episodes);
        pod_feed.count = sizeof demo_episodes / sizeof *demo_episodes;
    }
}

static int pod_demo_snapshot(podcast_job *jobs)
{
    jobs[0] = (podcast_job){.id = 1,
                            .state = PDL_DOWNLOADING,
                            .title = "До первого поезда",
                            .cover = "demo://night-train",
                            .downloaded = 68,
                            .total = 100};
    jobs[1] = (podcast_job){.id = 2,
                            .state = PDL_QUEUED,
                            .title = "Эхо под мостом",
                            .cover = "demo://night-bridge"};
    jobs[2] = (podcast_job){.id = 3,
                            .state = PDL_DONE,
                            .title = "Пустая платформа",
                            .cover = "demo://night-platform"};
    return 3;
}

void ui_preview_podcast_fixture(bool enabled)
{
    pod_demo = enabled;
    pod_demo_subscribed = enabled;
}

void ui_preview_podcast_many(bool many)
{
    pod_demo_many = many;
    if (pod_demo)
        pod_demo_read_subs();
}
