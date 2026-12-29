/* Included by ui.c to share its theme and navigation. */
#include "podcast_antenna.inc"
#include "thread_label.h"
#include <pthread.h>
#include <stdatomic.h>

enum podcast_page { POD_SUBS, POD_SEARCH, POD_RESULTS, POD_FEED, POD_EPISODE, POD_JOBS };
enum request_kind { REQ_CHECK, REQ_SEARCH, REQ_FEED };
enum { POD_PAGE_SIZE = 24, POD_MAX_DOWNLOADED = 48, POD_MAX_JOBS_VIEW = MAX_PODCAST_JOBS + POD_MAX_DOWNLOADED };
typedef struct {
    enum request_kind kind;
    int generation;
    bool ok;
    char query[2048];
    podcast_feed feed;
    podcast_list results;
} podcast_request_data;

static lv_obj_t *pod_screen, *pod_list, *pod_query;
static lv_coord_t pod_list_w = 270;
static lv_obj_t *pod_job_labels[POD_MAX_JOBS_VIEW];
static podcast_job pod_jobs[POD_MAX_JOBS_VIEW];
static podcast_downloaded pod_downloaded[POD_MAX_DOWNLOADED];
static int pod_downloaded_count;
static unsigned pod_job_ids[POD_MAX_JOBS_VIEW];
static int pod_job_count;
static text_keyboard pod_keyboard;
static enum podcast_page pod_page, pod_parent, pod_jobs_parent;
static podcast_list pod_subs, pod_results;
static podcast_feed pod_feed;
static const char *pod_message;
static int pod_offset, pod_check_index, pod_episode_index;
static int pod_saved_rows;
static lv_coord_t pod_saved_scroll;
static lv_obj_t *pod_overlay;
static lv_obj_t *pod_fresh_icons[POD_PAGE_SIZE];
static bool pod_pending;
static uint32_t pod_jobs_at, pod_dl_scan_at;
static podcast_progress pod_progress[MAX_PODCAST_JOBS];
static int pod_progress_count;
static lv_obj_t *pod_episode_button;
static int pod_button_state;
static atomic_int pod_generation;
static pthread_mutex_t pod_request_lock = PTHREAD_MUTEX_INITIALIZER;
static podcast_request_data *pod_ready, *pod_next;
static bool pod_worker_running;
static int pod_worker_generation;
typedef struct {
    lv_obj_t *cover;
    const char *url; /* owned by the page model until the next render */
    bool settled;
} pod_cover_binding;
static pod_cover_binding pod_covers[POD_MAX_EPISODES];
static int pod_cover_count;
static bool pod_covers_dirty;
enum { POD_FILTER_LENGTH = 63 };
static char pod_filter[4 * POD_FILTER_LENGTH + 1];
static text_keyboard pod_filter_keys;
static lv_obj_t *pod_filter_overlay, *pod_filter_field;
static int pod_feed_shown, pod_feed_cursor;
static lv_point_t pod_desc_press;
static bool pod_desc_pressed;

/* Fullscreen text overlay (title / description) with a fixed back arrow. */
static void pod_full_overlay(const char *text, const lv_font_t *font)
{
    lv_obj_t *overlay = lv_obj_create(lv_layer_top());
    pod_overlay = overlay;
    lv_obj_remove_style_all(overlay);
    lv_obj_set_size(overlay, 360, 360);
    lv_obj_set_style_bg_color(overlay, lv_color_hex(COL_BG), 0);
    lv_obj_set_style_bg_opa(overlay, LV_OPA_COVER, 0);
    lv_obj_clear_flag(overlay, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_t *body = lv_obj_create(overlay);
    lv_obj_remove_style_all(body);
    lv_obj_set_size(body, lv_pct(100), lv_pct(100));
    lv_obj_set_scroll_dir(body, LV_DIR_VER);
    lv_obj_set_scrollbar_mode(body, LV_SCROLLBAR_MODE_OFF);
    lv_obj_set_flex_flow(body, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_flex_align(body, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_top(body, 108, 0);
    lv_obj_t *t = lv_label_create(body);
    lv_label_set_text(t, text);
    lv_obj_set_width(t, 272);
    lv_label_set_long_mode(t, LV_LABEL_LONG_WRAP);
    lv_obj_set_style_text_font(t, font, 0);
    lv_obj_set_style_text_color(t, lv_color_hex(COL_TEXT), 0);
    lv_obj_set_style_pad_bottom(body, 72, 0);
    create_back_arrow(overlay, navigate_back);
}

/* Long-press (without scrolling) on a title opens it fullscreen. The text is
 * passed as user data so the row itself keeps handling normal clicks. */
static void pod_title_press(lv_event_t *e)
{
    lv_event_code_t code = lv_event_get_code(e);
    const char *text = (const char *)lv_event_get_user_data(e);
    if (code == LV_EVENT_PRESSED) {
        lv_indev_get_point(lv_indev_get_act(), &pod_desc_press);
        pod_desc_pressed = true;
    } else if (code == LV_EVENT_LONG_PRESSED && pod_desc_pressed) {
        lv_point_t p;
        lv_indev_get_point(lv_indev_get_act(), &p);
        int dx = p.x - pod_desc_press.x, dy = p.y - pod_desc_press.y;
        if (dx * dx + dy * dy <= 100) {
            pod_desc_pressed = false;
            /* Swallow the release so the row's normal click does not also fire. */
            lv_indev_wait_release(lv_indev_get_act());
            pod_full_overlay(text, font_title);
        }
    } else if (code == LV_EVENT_PRESS_LOST || code == LV_EVENT_RELEASED) {
        pod_desc_pressed = false;
    }
}
static void pod_add_title_press(lv_obj_t *obj, const char *text)
{
    lv_obj_add_event_cb(obj, pod_title_press, LV_EVENT_PRESSED, (void *)text);
    lv_obj_add_event_cb(obj, pod_title_press, LV_EVENT_LONG_PRESSED, (void *)text);
    lv_obj_add_event_cb(obj, pod_title_press, LV_EVENT_PRESS_LOST, (void *)text);
    lv_obj_add_event_cb(obj, pod_title_press, LV_EVENT_RELEASED, (void *)text);
}

static void pod_render(void);
static void pod_back(void);
static void pod_subscribe(lv_event_t *e);
static void pod_episode_meta(const podcast_episode *ep, char *out, size_t cap);
static void pod_open_episode(lv_event_t *e);
static void pod_download_row(lv_event_t *e);
#ifdef PREVIEW
static bool pod_demo;
static bool pod_demo_subscribed;
static bool pod_demo_many;
static void pod_demo_read_subs(void);
static void pod_demo_results(void);
static void pod_demo_feed(const podcast_show *show);
static int pod_demo_snapshot(podcast_job *jobs);
#endif

static void pod_free_request(podcast_request_data *r)
{
    if (!r)
        return;
    free(r->feed.episodes);
    free(r->results.shows);
    free(r);
}
static int pod_cancelled(void) { return atomic_load(&pod_generation) != pod_worker_generation; }
static void *pod_worker(void *arg)
{
    thread_label("podcast-feed");
    podcast_request_data *r = arg;
    pod_worker_generation = r->generation;
    r->ok = podcast_request(APP_SHARE_ROOT, r->query, &r->feed, &r->results, pod_cancelled);
    pthread_mutex_lock(&pod_request_lock);
    if (!pod_cancelled())
        pod_ready = r;
    else
        pod_free_request(r);
    pod_worker_running = false;
    pthread_mutex_unlock(&pod_request_lock);
    return NULL;
}
static void pod_cancel(void)
{
    atomic_fetch_add(&pod_generation, 1);
    pthread_mutex_lock(&pod_request_lock);
    pod_free_request(pod_ready);
    pod_ready = NULL;
    pod_free_request(pod_next);
    pod_next = NULL;
    pthread_mutex_unlock(&pod_request_lock);
    pod_pending = false;
}
static bool pod_launch(podcast_request_data *r)
{
    pthread_t worker;
    if (pthread_create(&worker, NULL, pod_worker, r) != 0) {
        pod_free_request(r);
        return false;
    }
    pthread_detach(worker);
    pod_worker_running = true;
    return true;
}
static bool pod_start(enum request_kind kind, const char *query, const podcast_show *show)
{
    podcast_request_data *r = calloc(1, sizeof *r);
    if (!r)
        return false;
    r->kind = kind;
    r->generation = atomic_load(&pod_generation);
    snprintf(r->query, sizeof r->query, "%s", query);
    if (show)
        r->feed.show = *show;
    pthread_mutex_lock(&pod_request_lock);
    bool started = true;
    if (pod_worker_running) {
        pod_free_request(pod_next);
        pod_next = r;
    } else
        started = pod_launch(r);
    pthread_mutex_unlock(&pod_request_lock);
    return started;
}
static void pod_read_subs(bool import)
{
#ifdef PREVIEW
    if (pod_demo) {
        pod_demo_read_subs();
        return;
    }
#endif
    if (!podcast_load(APP_SHARE_ROOT, &pod_subs, import))
        pod_message = T(PODCAST_STATE_ERROR);
}
static bool pod_subscribed(void)
{
    for (int i = 0; i < pod_subs.count; i++)
        if (!strcmp(pod_subs.shows[i].url, pod_feed.show.url))
            return true;
    return false;
}
static lv_obj_t *pod_text(lv_obj_t *parent, const char *text, const lv_font_t *font, uint32_t color)
{
    lv_obj_t *label = lv_label_create(parent);
    lv_obj_set_style_text_font(label, font, 0);
    lv_obj_set_style_text_color(label, lv_color_hex(color), 0);
    lv_label_set_text(label, text);
    return label;
}

static lv_obj_t *pod_icon(lv_obj_t *parent, const char *symbol, uint32_t color)
{
    return pod_text(parent, symbol, &lv_font_montserrat_14, color);
}

static lv_obj_t *pod_button(const char *text, const char *icon, lv_coord_t x, lv_coord_t y,
                            lv_coord_t width, bool primary, lv_event_cb_t cb, int action)
{
    lv_obj_t *button = updates_row(pod_screen, 42, cb, (void *)(intptr_t)action);
    lv_obj_set_width(button, width);
    lv_obj_align(button, LV_ALIGN_TOP_MID, x, y);
    lv_obj_set_style_bg_color(button, lv_color_hex(primary ? COL_ACCENT : COL_CARD_HI), 0);
    lv_obj_set_style_bg_color(button, lv_color_hex(primary ? COL_ACCENT_HI : COL_STROKE),
                              LV_STATE_PRESSED);
    lv_obj_set_flex_flow(button, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(button, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_column(button, 8, 0);
    uint32_t color = primary ? COL_INK : COL_ACCENT;
    if (icon)
        pod_icon(button, icon, color);
    lv_obj_t *label = pod_text(button, text, font_body, color);
    lv_coord_t max_width = width - (icon ? 38 : 20);
    fit_label_font(label, text, font_body, font_small, max_width);
    lv_obj_set_style_max_width(label, max_width, 0);
    lv_label_set_long_mode(label, LV_LABEL_LONG_DOT);
    return button;
}

static void pod_add_cover(lv_obj_t *cover, const char *url)
{
    if (!cover || !url || !*url || pod_cover_count >= POD_MAX_EPISODES)
        return;
    pod_cover_binding *binding = pod_covers + pod_cover_count++;
    pod_covers_dirty = true;
    *binding = (pod_cover_binding){.cover = cover, .url = url};
}
static uint32_t pod_fold(uint32_t c);

static bool pod_is_delim(uint32_t c)
{
    return c <= ' ' || c == '/' || c == '\\' || c == ':' || c == '*' || c == '?' ||
           c == '"' || c == '<' || c == '>' || c == '|' || c == '.' || c == ',' ||
           c == '!' || c == '-' || c == '_' || c == '(' || c == ')';
}

/* Case- and punctuation-insensitive equality so sanitized filenames like
 * "A talk.mp3" match episode titles like "A / talk". */
static bool pod_norm_eq(const char *a, const char *b)
{
    if (!a || !b)
        return false;
    uint32_t ia = 0, ib = 0;
    for (;;) {
        uint32_t ca = 0, cb = 0;
        while (a[ia] && pod_is_delim(ca = _lv_txt_encoded_next(a, &ia)))
            ca = 0;
        while (b[ib] && pod_is_delim(cb = _lv_txt_encoded_next(b, &ib)))
            cb = 0;
        if (!ca && !cb)
            return true;
        if (pod_fold(ca) != pod_fold(cb))
            return false;
    }
}

static bool pod_path_stem_eq(const char *path, const char *title)
{
    const char *base = strrchr(path, '/');
    base = base ? base + 1 : path;
    const char *dot = strrchr(base, '.');
    if (!dot || dot == base)
        return pod_norm_eq(base, title);
    char stem[384];
    size_t len = (size_t)(dot - base);
    if (len >= sizeof stem)
        len = sizeof stem - 1;
    memcpy(stem, base, len);
    stem[len] = 0;
    return pod_norm_eq(stem, title);
}

static bool pod_episode_downloaded(const podcast_show *show, const podcast_episode *ep)
{
    if (!ep || !ep->title[0])
        return false;
    for (int i = 0; i < pod_downloaded_count; i++) {
        const podcast_downloaded *d = pod_downloaded + i;
        if (show && show->title[0] && d->show[0] && !pod_norm_eq(show->title, d->show))
            continue;
        if (pod_norm_eq(d->title, ep->title) || pod_path_stem_eq(d->path, ep->title))
            return true;
    }
    return false;
}

/* Snapshot once per batch. Only the UI thread reads this snapshot. */
static void pod_read_progress(void)
{
    pod_progress_count = podcast_dl_progress(pod_progress);
}

/* 1 = available, 2 = downloaded, 3 = queued/downloading. Enclosure URLs
 * distinguish episodes with identical titles from different shows. */
static int pod_episode_state(const podcast_episode *ep, bool on_card, int *percent)
{
    if (percent)
        *percent = 0;
    for (int i = 0; i < pod_progress_count; i++) {
        const podcast_progress *job = pod_progress + i;
        if (strcmp(job->url, ep->url))
            continue;
        if (job->state == PDL_QUEUED || job->state == PDL_DOWNLOADING) {
            if (percent)
                *percent = job->percent;
            return 3;
        }
        if (job->state == PDL_DONE)
            on_card = true;
    }
    return on_card ? 2 : 1;
}

/* Right-side download widget of an episode row. Returns the circular badge;
 * when downloading, *bar_out receives a progress bar under the title. */
static lv_obj_t *pod_dl_widget(lv_obj_t *row, int state, int index, int percent,
                               lv_obj_t **bar_out)
{
    if (bar_out)
        *bar_out = NULL;
    lv_obj_t *badge = lv_obj_create(row);
    lv_obj_remove_style_all(badge);
    lv_obj_set_size(badge, 34, 34);
    lv_obj_align(badge, LV_ALIGN_RIGHT_MID, -12, 0);
    lv_obj_set_style_radius(badge, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(badge, lv_color_hex(COL_CARD), 0);
    lv_obj_set_style_bg_opa(badge, LV_OPA_COVER, 0);
    lv_obj_set_style_shadow_width(badge, 0, 0);
    lv_obj_clear_flag(badge, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_t *ic;
    if (state == 3) {
        lv_obj_clear_flag(badge, LV_OBJ_FLAG_CLICKABLE);
        ic = pod_icon(badge, LV_SYMBOL_DOWNLOAD, COL_ACCENT);
        lv_obj_t *bar = lv_bar_create(row);
        lv_obj_set_size(bar, 150, 3);
        lv_obj_align(bar, LV_ALIGN_BOTTOM_LEFT, 54, -5);
        lv_obj_set_style_bg_color(bar, lv_color_hex(COL_CARD_HI), LV_PART_MAIN);
        lv_obj_set_style_bg_color(bar, lv_color_hex(COL_ACCENT), LV_PART_INDICATOR);
        lv_bar_set_value(bar, percent, LV_ANIM_OFF);
        if (percent <= 0)
            lv_obj_add_flag(bar, LV_OBJ_FLAG_HIDDEN);
        if (bar_out)
            *bar_out = bar;
    } else if (state == 2) {
        lv_obj_clear_flag(badge, LV_OBJ_FLAG_CLICKABLE);
        ic = pod_icon(badge, LV_SYMBOL_OK, COL_ACCENT);
    } else {
        lv_obj_add_flag(badge, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_set_style_bg_color(badge, lv_color_hex(COL_CARD_HI), LV_STATE_PRESSED);
        ic = pod_icon(badge, LV_SYMBOL_DOWNLOAD, COL_ACCENT);
        lv_obj_add_event_cb(badge, pod_download_row, LV_EVENT_CLICKED, (void *)(intptr_t)index);
    }
    lv_obj_center(ic);
    return badge;
}

/* Last right-side widget created by pod_row (and its progress bar). */
static lv_obj_t *pod_row_right, *pod_row_bar;

static lv_obj_t *pod_row(const char *title, const char *detail, const char *icon,
                         const char *cover_url, bool arrow, int dl_state, lv_event_cb_t cb,
                         int index, lv_obj_t **subtitle)
{
    /* Rows without an icon always get a cover badge; when the cover is
     * missing or fails to load the badge keeps its placeholder icon. */
    bool thumb = cover_url || !icon;
    lv_coord_t row_height = detail || thumb ? 47 : 40;
    lv_obj_t *row = updates_row(pod_list, row_height, cb, (void *)(intptr_t)index);
    lv_coord_t x;
    if (thumb) {
        lv_obj_t *cover = podcast_cover_create(row);
        /* Equal small margin on all sides of the row. */
        lv_coord_t inset = (row_height - PODCAST_COVER_SIZE) / 2;
        lv_obj_align(cover, LV_ALIGN_LEFT_MID, inset, 0);
        if (cover_url)
            pod_add_cover(cover, cover_url);
        x = inset + PODCAST_COVER_SIZE + 10;
    } else if (icon) {
        lv_obj_t *mark = pod_icon(row, icon, COL_ACCENT);
        lv_obj_align(mark, LV_ALIGN_LEFT_MID, 15, 0);
        x = 39;
    } else {
        x = 19;
    }
    bool right = arrow || dl_state > 0;
    pod_row_right = NULL;
    pod_row_bar = NULL;
    if (dl_state > 0) {
        pod_row_right = pod_dl_widget(row, dl_state, index, 0, &pod_row_bar);
    } else if (arrow) {
        lv_obj_t *chevron = pod_icon(row, LV_SYMBOL_RIGHT, COL_ACCENT);
        lv_obj_align(chevron, LV_ALIGN_RIGHT_MID, -15, 0);
    }
    lv_coord_t width = (pod_list_w - 8) - x - (right ? 58 : 19);
    /* Single-line title with ellipsis; long-press opens the full text. */
    lv_obj_t *label = pod_text(row, title, font_body, COL_TEXT);
    lv_obj_set_width(label, width);
    lv_label_set_long_mode(label, LV_LABEL_LONG_DOT);
    lv_obj_set_height(label, lv_font_get_line_height(font_body));
    lv_obj_align(label, LV_ALIGN_LEFT_MID, x, detail ? -8 : 0);
    pod_add_title_press(row, title);
    if (detail) {
        label = pod_text(row, detail, font_small, COL_MUTED);
        lv_obj_set_width(label, width);
        lv_label_set_long_mode(label, LV_LABEL_LONG_DOT);
        lv_obj_set_height(label, lv_font_get_line_height(font_small));
        lv_obj_align(label, LV_ALIGN_LEFT_MID, x, 9);
        if (subtitle)
            *subtitle = label;
    }
    return row;
}

/* ------------------------------------------------------------------ */
/* Episode filter (search on the podcast page)                          */
/* ------------------------------------------------------------------ */

static uint32_t pod_fold(uint32_t c)
{
    if ((c >= 'A' && c <= 'Z') || (c >= 0x410 && c <= 0x42f))
        return c + 32;
    return c == 0x401 ? 0x451 : c;
}

static bool pod_contains(const char *text, const char *query)
{
    if (!*query)
        return true;
    for (uint32_t start = 0; text[start]; _lv_txt_encoded_next(text, &start)) {
        uint32_t pos = start, needle = 0;
        while (text[pos] && query[needle]) {
            if (pod_fold(_lv_txt_encoded_next(text, &pos)) !=
                pod_fold(_lv_txt_encoded_next(query, &needle)))
                break;
            if (!query[needle])
                return true;
        }
    }
    return false;
}

static bool pod_episode_matches(const podcast_episode *ep)
{
    return pod_contains(ep->title, pod_filter) ||
           pod_contains(ep->description, pod_filter);
}

static void pod_filter_apply(lv_event_t *e)
{
    (void)e;
    snprintf(pod_filter, sizeof pod_filter, "%s", lv_textarea_get_text(pod_filter_field));
    if (pod_filter_overlay)
        lv_obj_add_flag(pod_filter_overlay, LV_OBJ_FLAG_HIDDEN);
    pod_feed_shown = 0;
    pod_render();
}
static void pod_filter_cancel(lv_event_t *e)
{
    (void)e;
    if (pod_filter_overlay)
        lv_obj_add_flag(pod_filter_overlay, LV_OBJ_FLAG_HIDDEN);
}
static void pod_filter_open(lv_event_t *e)
{
    (void)e;
    text_keyboard_refresh(&pod_filter_keys);
    lv_textarea_set_text(pod_filter_field, pod_filter);
    lv_obj_clear_flag(pod_filter_overlay, LV_OBJ_FLAG_HIDDEN);
}

static void pod_build_filter_overlay(void)
{
    pod_filter_overlay = lv_obj_create(pod_screen);
    lv_obj_remove_style_all(pod_filter_overlay);
    lv_obj_set_size(pod_filter_overlay, 360, 360);
    lv_obj_set_style_bg_color(pod_filter_overlay, lv_color_hex(COL_BG), 0);
    lv_obj_set_style_bg_opa(pod_filter_overlay, LV_OPA_COVER, 0);
    lv_obj_clear_flag(pod_filter_overlay, LV_OBJ_FLAG_SCROLLABLE);
    pod_filter_field = lv_textarea_create(pod_filter_overlay);
    lv_obj_remove_style_all(pod_filter_field);
    lv_obj_set_scrollbar_mode(pod_filter_field, LV_SCROLLBAR_MODE_OFF);
    lv_textarea_set_one_line(pod_filter_field, true);
    lv_textarea_set_max_length(pod_filter_field, POD_FILTER_LENGTH);
    lv_textarea_set_placeholder_text(pod_filter_field, T(FIND_EPISODES));
    lv_obj_set_style_text_font(pod_filter_field, font_body, 0);
    lv_obj_set_style_text_color(pod_filter_field, lv_color_hex(COL_TEXT), 0);
    lv_obj_set_style_text_color(pod_filter_field, lv_color_hex(COL_MUTED),
                                LV_PART_TEXTAREA_PLACEHOLDER);
    lv_obj_set_style_bg_color(pod_filter_field, lv_color_hex(COL_CARD), 0);
    lv_obj_set_style_bg_opa(pod_filter_field, LV_OPA_COVER, 0);
    lv_obj_set_style_radius(pod_filter_field, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_pad_left(pod_filter_field, 18, 0);
    lv_obj_set_style_pad_right(pod_filter_field, 18, 0);
    lv_obj_set_style_text_align(pod_filter_field, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_size(pod_filter_field, 236, 40);
    lv_obj_align(pod_filter_field, LV_ALIGN_TOP_MID, 0, 38);
    text_keyboard_create(&pod_filter_keys, pod_filter_overlay, pod_filter_field, font_body, true);
    lv_obj_align(pod_filter_keys.matrix, LV_ALIGN_TOP_MID, 0, 98);
    lv_obj_t *apply = lv_btn_create(pod_filter_overlay);
    lv_obj_set_size(apply, 154, 42);
    lv_obj_align(apply, LV_ALIGN_TOP_MID, 0, 273);
    lv_obj_set_style_radius(apply, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(apply, lv_color_hex(COL_ACCENT), 0);
    lv_obj_set_style_bg_color(apply, lv_color_hex(COL_ACCENT_HI), LV_STATE_PRESSED);
    lv_obj_set_style_shadow_width(apply, 0, 0);
    lv_obj_set_style_pad_all(apply, 0, 0);
    lv_obj_t *label = pod_text(apply, T(SEARCH), font_body, COL_INK);
    lv_obj_center(label);
    lv_obj_add_event_cb(apply, pod_filter_apply, LV_EVENT_CLICKED, NULL);
    lv_obj_add_event_cb(pod_filter_field, pod_filter_apply, LV_EVENT_READY, NULL);
    lv_obj_add_event_cb(pod_filter_field, pod_filter_cancel, LV_EVENT_CANCEL, NULL);
    lv_obj_add_flag(pod_filter_overlay, LV_OBJ_FLAG_HIDDEN);
}

/* ------------------------------------------------------------------ */
/* Episode list incremental loading + description long-press            */
/* ------------------------------------------------------------------ */

/* Rows of the feed page with their download widgets, so the icons can follow
 * the queue without rebuilding the list. */
typedef struct {
    lv_obj_t *row, *mark, *bar;
    int index, state, percent;
    bool on_card;
} pod_feed_track;
static pod_feed_track pod_feed_tracks[POD_MAX_EPISODES];
static int pod_feed_track_count;
static uint32_t pod_feed_at;

static void pod_add_episode_row(int i)
{
    const podcast_episode *ep = pod_feed.episodes + i;
    char meta[60];
    pod_episode_meta(ep, meta, sizeof meta);
    bool on_card = pod_episode_downloaded(&pod_feed.show, ep);
    int percent = 0;
    int st = pod_episode_state(ep, on_card, &percent);
    lv_obj_t *row = pod_row(ep->title, *meta ? meta : NULL, NULL,
                            ep->image[0] ? ep->image : pod_feed.show.image, true, st,
                            pod_open_episode, i, NULL);
    if (pod_row_bar && percent > 0) {
        lv_bar_set_value(pod_row_bar, percent, LV_ANIM_OFF);
        lv_obj_clear_flag(pod_row_bar, LV_OBJ_FLAG_HIDDEN);
    }
    if (pod_feed_track_count < POD_MAX_EPISODES)
        pod_feed_tracks[pod_feed_track_count++] =
            (pod_feed_track){.row = row, .mark = pod_row_right, .bar = pod_row_bar,
                             .index = i, .state = st, .percent = percent, .on_card = on_card};
}

/* Swaps the right widget of changed rows in place (download started/finished). */
static void pod_refresh_feed_rows(bool files_changed)
{
    pod_read_progress();
    for (int i = 0; i < pod_feed_track_count; i++) {
        pod_feed_track *t = pod_feed_tracks + i;
        int percent = 0;
        const podcast_episode *ep = pod_feed.episodes + t->index;
        if (files_changed)
            t->on_card = pod_episode_downloaded(&pod_feed.show, ep);
        int st = pod_episode_state(ep, t->on_card, &percent);
        if (st == t->state) {
            if (t->bar && percent != t->percent) {
                lv_bar_set_value(t->bar, percent, LV_ANIM_OFF);
                if (percent > 0)
                    lv_obj_clear_flag(t->bar, LV_OBJ_FLAG_HIDDEN);
                t->percent = percent;
            }
            continue;
        }
        t->state = st;
        t->percent = percent;
        if (t->bar)
            lv_obj_del(t->bar);
        if (t->mark)
            lv_obj_del(t->mark);
        t->bar = NULL;
        t->mark = pod_dl_widget(t->row, st, t->index, percent, &t->bar);
    }
}

static void pod_feed_more(int max)
{
    pod_read_progress();
    int added = 0;
    while (pod_feed_shown + added < pod_feed.count && added < max &&
           pod_feed_cursor < pod_feed.count) {
        const podcast_episode *ep = pod_feed.episodes + pod_feed_cursor++;
        if (pod_episode_matches(ep)) {
            pod_add_episode_row(pod_feed_cursor - 1);
            ++added;
        }
    }
    pod_feed_shown += added;
}

static void pod_feed_scroll(lv_event_t *e)
{
    lv_obj_t *list = lv_event_get_target(e);
    if (pod_feed_cursor >= pod_feed.count)
        return;
    if (lv_obj_get_scroll_bottom(list) <= 8)
        pod_feed_more(8);
}

static void pod_desc_event(lv_event_t *e)
{
    lv_event_code_t code = lv_event_get_code(e);
    if (code == LV_EVENT_PRESSED) {
        lv_indev_get_point(lv_indev_get_act(), &pod_desc_press);
        pod_desc_pressed = true;
    } else if (code == LV_EVENT_LONG_PRESSED && pod_desc_pressed) {
        lv_point_t p;
        lv_indev_get_point(lv_indev_get_act(), &p);
        int dx = p.x - pod_desc_press.x, dy = p.y - pod_desc_press.y;
        if (dx * dx + dy * dy <= 100) {
            pod_desc_pressed = false;
            lv_indev_wait_release(lv_indev_get_act());
            const char *full = pod_feed.episodes[pod_episode_index].description;
            pod_full_overlay(*full ? full : T(NO_DESCRIPTION), font_body);
        }
    } else if (code == LV_EVENT_PRESS_LOST || code == LV_EVENT_RELEASED) {
        pod_desc_pressed = false;
    }
}
/* Keep directory traversal and state.json parsing off the LVGL thread.
 * One scan at a time. Only publish a complete snapshot to the UI. */
typedef struct {
    int count;
    podcast_downloaded files[POD_MAX_DOWNLOADED];
} pod_scan_result;
static pod_scan_result *pod_scan_ready;
static bool pod_scanning;

static void *pod_scan_worker(void *arg)
{
    thread_label("podcast-scan");
    pod_scan_result *result = arg;
    result->count = podcast_scan_downloaded(APP_SHARE_ROOT, result->files, POD_MAX_DOWNLOADED);
    pthread_mutex_lock(&pod_request_lock);
    pod_scan_ready = result;
    pod_scanning = false;
    pthread_mutex_unlock(&pod_request_lock);
    return NULL;
}

static void pod_refresh_downloaded(void)
{
#ifdef PREVIEW
    if (pod_demo) {
        pod_downloaded_count = 0;
        return;
    }
#endif
    pod_dl_scan_at = lv_tick_get();
    pthread_mutex_lock(&pod_request_lock);
    if (!pod_scanning) {
        free(pod_scan_ready);
        pod_scan_ready = NULL;
        pthread_t worker;
        pod_scan_result *result = calloc(1, sizeof *result);
        if (result && pthread_create(&worker, NULL, pod_scan_worker, result) == 0) {
            pthread_detach(worker);
            pod_scanning = true;
        } else {
            free(result);
        }
    }
    pthread_mutex_unlock(&pod_request_lock);
}

static bool pod_accept_scan(void)
{
    pthread_mutex_lock(&pod_request_lock);
    pod_scan_result *result = pod_scan_ready;
    pod_scan_ready = NULL;
    pthread_mutex_unlock(&pod_request_lock);
    if (!result)
        return false;
    size_t size = result->count * sizeof *pod_downloaded;
    bool changed = result->count != pod_downloaded_count ||
                   memcmp(pod_downloaded, result->files, size) != 0;
    if (changed) {
        pod_downloaded_count = result->count;
        memcpy(pod_downloaded, result->files, size);
    }
    free(result);
    return changed;
}

static void pod_switch(enum podcast_page page)
{
    pod_cancel();
    pod_page = page;
    pod_message = NULL;
    pod_offset = 0;
    if (page == POD_SUBS)
        pod_read_subs(false);
    else if (page == POD_JOBS || page == POD_FEED)
        pod_refresh_downloaded();
    pod_render();
}
static void pod_tab(lv_event_t *e)
{
    enum podcast_page page = (enum podcast_page)(intptr_t)lv_event_get_user_data(e);
    if (page == POD_JOBS)
        pod_jobs_parent = pod_page;
    pod_switch(page);
}
static void pod_select(lv_event_t *e)
{
    podcast_list *list = pod_page == POD_RESULTS ? &pod_results : &pod_subs;
    int i = (intptr_t)lv_event_get_user_data(e);
    if (i < 0 || i >= list->count)
        return;
#ifdef PREVIEW
    if (pod_demo) {
        pod_parent = pod_page;
        pod_filter[0] = 0;
        pod_demo_feed(list->shows + i);
        pod_switch(POD_FEED);
        return;
    }
#endif
    pod_cancel();
    if (pod_start(REQ_FEED, list->shows[i].url, list->shows + i)) {
        pod_parent = pod_page;
        pod_pending = true;
        pod_message = T(REFRESHING_FEED);
    } else
        pod_message = T(COULD_NOT_START_NETWORK);
    pod_render();
}
static void pod_search(lv_event_t *e)
{
    (void)e;
    const char *q = lv_textarea_get_text(pod_query);
    while (*q == ' ')
        q++;
    if (!*q)
        return;
#ifdef PREVIEW
    if (pod_demo) {
        pod_demo_results();
        pod_switch(POD_RESULTS);
        return;
    }
#endif
    pod_cancel();
    bool started = pod_start(REQ_SEARCH, q, NULL);
    pod_pending = started;
    pod_message = started ? T(SEARCHING_PODCASTS) : T(COULD_NOT_START_SEARCH);
}
static void pod_subscribe(lv_event_t *e)
{
    (void)e;
    pod_message = NULL;
#ifdef PREVIEW
    if (pod_demo) {
        pod_demo_subscribed = !pod_demo_subscribed;
        pod_demo_read_subs();
        pod_render();
        return;
    }
#endif
    pod_read_subs(false);
    if (pod_message) {
        pod_render();
        return;
    }
    enum podcast_action action = pod_subscribed() ? PC_REMOVE : PC_ADD;
    if (podcast_change(APP_SHARE_ROOT, action, &pod_feed, NULL, NULL)) {
        pod_message = NULL;
        pod_read_subs(false);
    } else
        pod_message = T(PODCAST_STATE_ERROR);
    pod_render();
}
static void pod_download(lv_event_t *e)
{
    (void)e;
    int i = pod_episode_index, status = 0;
    if (i < 0 || i >= pod_feed.count)
        return;
    bool ok =
        podcast_change(APP_SHARE_ROOT, PC_DOWNLOAD, &pod_feed, pod_feed.episodes + i, &status);
    if (ok) {
        pod_message = NULL;
        if (status == 200)
            pod_refresh_downloaded();
        pod_render();
    } else {
        pod_message = status == 0 || status == 200 || status == 202 ? T(PODCAST_STATE_ERROR)
                                                                    : T(DOWNLOAD_FAILED);
        pod_render();
    }
}
static void pod_download_row(lv_event_t *e)
{
    int i = (int)(intptr_t)lv_event_get_user_data(e);
    int status = 0;
    if (i < 0 || i >= pod_feed.count)
        return;
    bool ok = podcast_change(APP_SHARE_ROOT, PC_DOWNLOAD, &pod_feed, pod_feed.episodes + i,
                             &status);
    if (ok) {
        /* Stay on the feed; the row icon switches to "downloading" on the
         * next refresh tick. */
        if (status == 200)
            pod_refresh_downloaded();
        pod_feed_at = 0;
    } else {
        pod_message = status == 0 || status == 200 || status == 202 ? T(PODCAST_STATE_ERROR)
                                                                    : T(DOWNLOAD_FAILED);
        pod_render();
    }
}
static void pod_open_episode(lv_event_t *e)
{
    pod_saved_rows = pod_feed_shown;
    pod_saved_scroll = lv_obj_get_scroll_y(pod_list);
    pod_episode_index = (intptr_t)lv_event_get_user_data(e);
    pod_switch(POD_EPISODE);
}
static void pod_turn_page(lv_event_t *e)
{
    pod_offset += (intptr_t)lv_event_get_user_data(e) * POD_PAGE_SIZE;
    pod_render();
}
static lv_obj_t *pod_job_bars[POD_MAX_JOBS_VIEW], *pod_job_marks[POD_MAX_JOBS_VIEW];
static void pod_empty(const char *icon, const char *text)
{
    lv_obj_t *badge = lv_obj_create(pod_list);
    lv_obj_remove_style_all(badge);
    lv_obj_clear_flag(badge, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_size(badge, 52, 52);
    lv_obj_set_style_radius(badge, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(badge, lv_color_hex(COL_CARD_HI), 0);
    lv_obj_set_style_bg_opa(badge, LV_OPA_COVER, 0);
    lv_obj_t *mark = pod_icon(badge, icon, COL_ACCENT);
    lv_obj_set_style_text_font(mark, &lv_font_montserrat_20, 0);
    lv_obj_center(mark);
    lv_obj_t *hint = updates_hint(pod_list, text);
    lv_obj_set_style_pad_top(hint, 6, 0);
}

static bool pod_same_downloaded_file(const char *job_file, const char *vpath)
{
    size_t fl = strlen(job_file), vl = strlen(vpath);
    return fl >= vl && !strcmp(job_file + fl - vl, vpath);
}

static int pod_build_jobs_view(podcast_job out[POD_MAX_JOBS_VIEW])
{
    int active;
#ifdef PREVIEW
    if (pod_demo)
        return pod_demo_snapshot(out);
#endif
    active = podcast_dl_snapshot(out);
    int total = active;
    for (int i = 0; i < pod_downloaded_count && total < POD_MAX_JOBS_VIEW; i++) {
        const podcast_downloaded *d = pod_downloaded + i;
        bool seen = false;
        for (int j = 0; j < active; j++) {
            if (pod_same_downloaded_file(out[j].file, d->path)) {
                /* Enrich active/recent done job cover from state/subscription if empty. */
                if (!out[j].cover[0] && d->cover[0])
                    snprintf(out[j].cover, sizeof out[j].cover, "%s", d->cover);
                seen = true;
                break;
            }
        }
        if (seen)
            continue;
        podcast_job *o = out + total++;
        memset(o, 0, sizeof *o);
        o->id = 0x80000000u + (unsigned)i;
        o->state = PDL_DONE;
        snprintf(o->title, sizeof o->title, "%s", d->title);
        snprintf(o->file, sizeof o->file, "%s", d->path);
        snprintf(o->cover, sizeof o->cover, "%s", d->cover);
    }
    return total;
}

static void pod_render_jobs(bool rebuild)
{
    int count = pod_build_jobs_view(pod_jobs);
    if (!rebuild) {
        if (count != pod_job_count) {
            pod_render();
            return;
        }
        for (int i = 0; i < count; i++)
            if (pod_jobs[i].id != pod_job_ids[i]) {
                pod_render();
                return;
            }
    }
    pod_job_count = count;
    if (!count && rebuild)
        pod_empty(LV_SYMBOL_DOWNLOAD, T(NO_DOWNLOADS));
    const char *states[] = {T(QUEUED), T(DOWNLOADING), T(DOWNLOADED), T(DOWNLOAD_FAILED)};
    const char *icons[] = {LV_SYMBOL_REFRESH, LV_SYMBOL_DOWNLOAD, LV_SYMBOL_OK,
                           LV_SYMBOL_WARNING};
    for (int i = 0; i < count; i++) {
        const podcast_job *job = pod_jobs + i;
        if (rebuild) {
            const char *filename = strrchr(job->file, '/');
            lv_obj_t *row =
                pod_row(*job->title ? job->title : filename ? filename + 1 : job->file, "",
                        NULL, job->cover[0] ? job->cover : NULL, false, false, NULL, 0,
                        &pod_job_labels[i]);
            lv_obj_set_height(row, 52);
            pod_job_marks[i] = pod_icon(row, icons[job->state],
                                         job->state == PDL_ERROR ? COL_ERR : COL_ACCENT);
            lv_obj_align(pod_job_marks[i], LV_ALIGN_RIGHT_MID, -15, 0);
            lv_obj_t *bar = lv_bar_create(row);
            lv_obj_set_size(bar, 150, 3);
            lv_obj_align(bar, LV_ALIGN_BOTTOM_LEFT, 54, -5);
            lv_obj_set_style_bg_color(bar, lv_color_hex(COL_CARD_HI), LV_PART_MAIN);
            lv_obj_set_style_bg_color(bar, lv_color_hex(COL_ACCENT), LV_PART_INDICATOR);
            pod_job_bars[i] = bar;
            pod_job_ids[i] = job->id;
        }
        char text[192];
        bool progress = job->state == PDL_DOWNLOADING && job->total;
        int percent = progress ? (int)LV_MIN(100, 100.0 * job->downloaded / job->total) : 0;
        if (progress)
            snprintf(text, sizeof text, "%s · %d%%", states[job->state], percent);
        else if (job->state == PDL_ERROR && *job->error)
            snprintf(text, sizeof text, "%s · %s", states[job->state], job->error);
        else
            snprintf(text, sizeof text, "%s", states[job->state]);
        if (strcmp(lv_label_get_text(pod_job_labels[i]), text))
            lv_label_set_text(pod_job_labels[i], text);
        lv_obj_t *mark = pod_job_marks[i];
        if (strcmp(lv_label_get_text(mark), icons[job->state])) {
            lv_label_set_text(mark, icons[job->state]);
            lv_obj_set_style_text_color(
                mark, lv_color_hex(job->state == PDL_ERROR ? COL_ERR : COL_ACCENT), 0);
        }
        if (progress) {
            lv_obj_clear_flag(pod_job_bars[i], LV_OBJ_FLAG_HIDDEN);
            lv_bar_set_value(pod_job_bars[i], percent, LV_ANIM_OFF);
        } else {
            lv_obj_add_flag(pod_job_bars[i], LV_OBJ_FLAG_HIDDEN);
        }
    }
}

static lv_obj_t *pod_search_status;

static void pod_heading(const char *title, bool two_lines)
{
    lv_obj_t *label = pod_text(pod_screen, title, font_title, COL_TEXT);
    lv_obj_set_width(label, two_lines ? 184 : 178);
    if (two_lines) {
        lv_obj_set_style_text_line_space(label, -2, 0);
        lv_obj_set_height(label, 2 * lv_font_get_line_height(font_title) - 2);
    }
    lv_label_set_long_mode(label, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_align(label, LV_ALIGN_TOP_MID, 0, 47);
}

/* Single-line podcast/episode title: ellipsis when too long, long-press opens
 * the full text. 168px keeps it clear of the back arrow. */
static void pod_page_heading(const char *title)
{
    enum { w = 168, top = 47 };
    lv_obj_t *label = pod_text(pod_screen, title, font_title, COL_TEXT);
    lv_obj_set_width(label, w);
    lv_obj_set_height(label, lv_font_get_line_height(font_title));
    lv_label_set_long_mode(label, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_align(label, LV_ALIGN_TOP_MID, 0, top);
    lv_obj_add_flag(label, LV_OBJ_FLAG_CLICKABLE);
    pod_add_title_press(label, title);
}

static void pod_list_scrolled(lv_event_t *e)
{
    (void)e;
    pod_covers_dirty = true;
}

static void pod_make_list(int y, int height, int width)
{
    pod_list_w = width;
    pod_list = lv_obj_create(pod_screen);
    lv_obj_add_event_cb(pod_list, pod_list_scrolled, LV_EVENT_SCROLL, NULL);
    lv_obj_remove_style_all(pod_list);
    lv_obj_add_flag(pod_list, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_size(pod_list, width, height);
    lv_obj_align(pod_list, LV_ALIGN_TOP_MID, 0, y);
    lv_obj_set_flex_flow(pod_list, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_flex_align(pod_list, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER,
                          LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_row(pod_list, 6, 0);
    /* Keep rows a touch narrower than the clip box so the pressed highlight's
     * rounded ends are not cut off at the left/right edges. */
    lv_obj_set_style_pad_hor(pod_list, 4, 0);
    lv_obj_set_scroll_dir(pod_list, LV_DIR_VER);
    lv_obj_set_scrollbar_mode(pod_list, LV_SCROLLBAR_MODE_OFF);
}

static void pod_render_search(void)
{
    pod_heading(T(SEARCH), false);
    pod_query = lv_textarea_create(pod_screen);
    lv_obj_remove_style_all(pod_query);
    lv_obj_set_scrollbar_mode(pod_query, LV_SCROLLBAR_MODE_OFF);
    lv_textarea_set_one_line(pod_query, true);
    lv_textarea_set_max_length(pod_query, 500);
    lv_textarea_set_placeholder_text(pod_query, T(TITLE_OR_RSS));
    lv_obj_set_style_text_font(pod_query, font_body, 0);
    lv_obj_set_style_text_color(pod_query, lv_color_hex(COL_TEXT), 0);
    lv_obj_set_style_text_color(pod_query, lv_color_hex(COL_MUTED), LV_PART_TEXTAREA_PLACEHOLDER);
    lv_obj_set_style_bg_color(pod_query, lv_color_hex(COL_CARD), 0);
    lv_obj_set_style_bg_opa(pod_query, LV_OPA_COVER, 0);
    lv_obj_set_style_radius(pod_query, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_pad_left(pod_query, 18, 0);
    lv_obj_set_style_pad_right(pod_query, 18, 0);
    lv_obj_set_style_pad_top(pod_query, 12, 0);
    lv_obj_set_style_text_align(pod_query, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_border_color(pod_query, lv_color_hex(COL_ACCENT), LV_PART_CURSOR);
    lv_obj_set_style_border_width(pod_query, 1, LV_PART_CURSOR);
    lv_obj_set_style_border_side(pod_query, LV_BORDER_SIDE_LEFT, LV_PART_CURSOR);
    lv_obj_set_size(pod_query, 236, 40);
    lv_obj_align(pod_query, LV_ALIGN_TOP_MID, 0, 101);
    text_keyboard_create(&pod_keyboard, pod_screen, pod_query, font_body, true);
    lv_obj_set_size(pod_keyboard.matrix, 280, 144);
    lv_obj_align(pod_keyboard.matrix, LV_ALIGN_TOP_MID, 0, 149);
    lv_obj_t *button = pod_button(T(SEARCH), NULL, 0, 292, 172, true, pod_search, 0);
    lv_obj_set_height(button, 40);
    pod_search_status = pod_text(pod_screen, pod_message ? pod_message : "", font_small, COL_MUTED);
    lv_obj_set_width(pod_search_status, 150);
    lv_obj_set_height(pod_search_status, lv_font_get_line_height(font_small));
    lv_label_set_long_mode(pod_search_status, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_align(pod_search_status, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_align(pod_search_status, LV_ALIGN_TOP_MID, 0, 76);
}

static void pod_episode_meta(const podcast_episode *ep, char *out, size_t cap)
{
    char date[24] = "", duration[24] = "";
    if (ep->published) {
        time_t t = ep->published / 1000;
        struct tm *tm = localtime(&t);
        if (tm)
            strftime(date, sizeof date, "%d.%m.%Y", tm);
    }
    if (ep->seconds >= 3600)
        snprintf(duration, sizeof duration, "%d:%02d:%02d", ep->seconds / 3600,
                 ep->seconds / 60 % 60, ep->seconds % 60);
    else if (ep->seconds)
        snprintf(duration, sizeof duration, "%d:%02d", ep->seconds / 60, ep->seconds % 60);
    snprintf(out, cap, "%s%s%s", date, *date && *duration ? " · " : "", duration);
}

static void pod_refresh_episode_button(void)
{
    const podcast_episode *ep = pod_feed.episodes + pod_episode_index;
    pod_read_progress();
    int st = pod_episode_state(ep, pod_episode_downloaded(&pod_feed.show, ep), NULL);
    if (pod_episode_button && st == pod_button_state)
        return;
    if (pod_episode_button)
        lv_obj_del(pod_episode_button);
    pod_button_state = st;
    if (st == 2)
        pod_episode_button = pod_button(T(DOWNLOADED), LV_SYMBOL_OK, 0, 274, 178, false, NULL, 0);
    else if (st == 3)
        pod_episode_button = pod_button(T(DOWNLOADING), NULL, 0, 274, 178, false, NULL, 0);
    else
        pod_episode_button = pod_button(T(PODCAST_DOWNLOAD), LV_SYMBOL_DOWNLOAD, 0, 274, 178, true, pod_download, 0);
}

static void pod_render_episode(void)
{
    const podcast_episode *ep = pod_feed.episodes + pod_episode_index;
    pod_page_heading(ep->title);
    char meta[60];
    pod_episode_meta(ep, meta, sizeof meta);
    lv_obj_t *details = pod_text(pod_screen, meta, font_small, COL_ACCENT);
    lv_obj_align(details, LV_ALIGN_TOP_MID, 0, 101);
    pod_make_list(126, 132, 236);
    lv_obj_t *text = pod_text(pod_list, *ep->description ? ep->description : T(NO_DESCRIPTION),
                              font_body, COL_MUTED);
    lv_obj_set_width(text, 220);
    lv_label_set_long_mode(text, LV_LABEL_LONG_WRAP);
    lv_obj_set_style_text_line_space(text, 4, 0);
    lv_obj_add_flag(text, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_add_event_cb(text, pod_desc_event, LV_EVENT_PRESSED, NULL);
    lv_obj_add_event_cb(text, pod_desc_event, LV_EVENT_LONG_PRESSED, NULL);
    lv_obj_add_event_cb(text, pod_desc_event, LV_EVENT_PRESS_LOST, NULL);
    lv_obj_add_event_cb(text, pod_desc_event, LV_EVENT_RELEASED, NULL);
    if (pod_message)
        updates_hint(pod_list, pod_message);
    pod_episode_button = NULL;
    pod_refresh_episode_button();
}

static void pod_render(void)
{
    pod_feed_track_count = 0;
    pod_filter_overlay = NULL;
    lv_obj_clean(pod_screen);
    pod_list = NULL;
    pod_search_status = NULL;
    memset(pod_fresh_icons, 0, sizeof pod_fresh_icons);
    pod_cover_count = 0;
    create_back_arrow(pod_screen, navigate_back);
    if (pod_page == POD_SEARCH) {
        pod_render_search();
        return;
    }
    if (pod_page == POD_EPISODE) {
        pod_render_episode();
        return;
    }
    const char *title = T(TAB_SUBSCRIPTIONS);
    if (pod_page == POD_JOBS)
        title = T(TAB_DOWNLOADS);
    else if (pod_page == POD_RESULTS)
        title = T(PODCAST_RESULTS);
    else if (pod_page == POD_FEED)
        title = pod_feed.show.title;
    if (pod_page == POD_FEED)
        pod_page_heading(title);
    else
        pod_heading(title, false);
    if (pod_page == POD_FEED) {
        pod_make_list(105, 159, 270);
        lv_obj_add_event_cb(pod_list, pod_feed_scroll, LV_EVENT_SCROLL, NULL);
        pod_button(T(SEARCH), NULL, -58, 269, 108, true, pod_filter_open, 0);
        pod_button(pod_subscribed() ? T(PODCAST_UNSUBSCRIBE) : T(SUBSCRIBE), NULL, 58, 269, 108,
                   !pod_subscribed(), pod_subscribe, 0);
        pod_build_filter_overlay();
    } else if (pod_page == POD_SUBS) {
        pod_make_list(105, 159, 270);
        pod_button(T(SEARCH), NULL, -58, 269, 108, true, pod_tab, POD_SEARCH);
        pod_button(T(TAB_DOWNLOADS), NULL, 58, 269, 108, false, pod_tab, POD_JOBS);
    } else {
        /* Downloads has no bottom buttons, so let the list run to the screen edge. */
        pod_make_list(105, pod_page == POD_JOBS ? 245 : 156, 270);
    }
    if (pod_message)
        updates_hint(pod_list, pod_message);
    if (pod_pending)
        return;
    if (pod_page == POD_JOBS) {
        pod_render_jobs(true);
        return;
    }
    if (pod_page == POD_FEED) {
        pod_feed_cursor = 0;
        pod_feed_shown = 0;
        pod_feed_more(16);
        if (!pod_feed_shown)
            updates_hint(pod_list, pod_filter[0] ? T(NO_MATCHING_EPISODES) : T(NO_EPISODES));
        return;
    }
    const podcast_list *shows = pod_page == POD_SUBS ? &pod_subs : &pod_results;
    int count = shows->count;
    if (!count) {
        pod_empty(pod_page == POD_SUBS ? LV_SYMBOL_AUDIO : LV_SYMBOL_LIST,
                  pod_page == POD_SUBS ? T(NO_SUBSCRIPTIONS) : T(NO_RESULTS));
    }
    if (pod_offset >= count)
        pod_offset = 0;
    if (pod_offset)
        pod_row(LV_SYMBOL_UP, NULL, NULL, NULL, false, false, pod_turn_page, -1, NULL);
    for (int i = pod_offset; i < count && i < pod_offset + POD_PAGE_SIZE; i++) {
        const podcast_show *show = shows->shows + i;
        lv_obj_t *row = pod_row(*show->title ? show->title : show->url,
                                *show->author ? show->author : NULL, NULL, show->image, true,
                                false, pod_select, i, NULL);
        if (pod_page == POD_SUBS) {
            lv_obj_t *bell = pod_icon(row, LV_SYMBOL_BELL, COL_ACCENT);
            lv_obj_align(bell, LV_ALIGN_RIGHT_MID, -35, 0);
            if (!show->fresh)
                lv_obj_add_flag(bell, LV_OBJ_FLAG_HIDDEN);
            pod_fresh_icons[i - pod_offset] = bell;
        }
    }
    if (count > pod_offset + POD_PAGE_SIZE)
        pod_row(LV_SYMBOL_DOWN, NULL, NULL, NULL, false, false, pod_turn_page, 1, NULL);
}
static void pod_open(void)
{
    if (!pod_screen)
        pod_screen = new_screen();
    podcast_cover_init(APP_SHARE_ROOT);
    on_podcasts_screen = true;
    pod_page = POD_SUBS;
    pod_message = NULL;
    pod_check_index = 0;
    pod_offset = 0;
    pod_read_subs(true);
    pod_render();
    lv_scr_load(pod_screen);
}
static void pod_close(void)
{
    pod_cancel();
    if (pod_overlay) {
        lv_obj_del(pod_overlay);
        pod_overlay = NULL;
    }
    podcast_cover_cancel();
    pod_cover_count = 0;
    pod_filter_overlay = NULL;
    if (!on_podcasts_screen)
        return;
    on_podcasts_screen = false;
    lv_scr_load(main_screen);
    lv_obj_clean(pod_screen);
    free(pod_subs.shows);
    free(pod_results.shows);
    free(pod_feed.episodes);
    pod_subs = (podcast_list){0};
    pod_results = (podcast_list){0};
    pod_feed = (podcast_feed){0};
}
static void pod_back(void)
{
    if (pod_overlay) {
        lv_obj_del(pod_overlay);
        pod_overlay = NULL;
        return;
    }
    if (pod_filter_overlay && !lv_obj_has_flag(pod_filter_overlay, LV_OBJ_FLAG_HIDDEN)) {
        pod_filter_cancel(NULL);
        return;
    }
    if (pod_pending) {
        pod_cancel();
        pod_message = NULL;
        if (pod_page != POD_SEARCH)
            pod_render();
        else
            lv_label_set_text(pod_search_status, "");
        return;
    }
    if (pod_page == POD_SUBS)
        pod_close();
    else if (pod_page == POD_FEED)
        pod_switch(pod_parent);
    else if (pod_page == POD_EPISODE) {
        pod_page = POD_FEED;
        pod_message = NULL;
        pod_render();
        if (pod_saved_rows > pod_feed_shown)
            pod_feed_more(pod_saved_rows - pod_feed_shown);
        lv_obj_update_layout(pod_list);
        lv_obj_scroll_to_y(pod_list, pod_saved_scroll, LV_ANIM_OFF);
    } else if (pod_page == POD_RESULTS)
        pod_switch(POD_SEARCH);
    else if (pod_page == POD_JOBS)
        pod_switch(pod_jobs_parent);
    else
        pod_switch(POD_SUBS);
}
static void pod_refresh_covers(void)
{
    if (!pod_covers_dirty)
        return;
    /* Attaching and detaching cover images deletes and creates children, and
     * LVGL readjusts the list scroll after a layout that lost a child. While
     * the finger drags the list past its bottom edge that readjust fights the
     * elastic scroll and the list rattles instead of stretching smoothly (the
     * top edge never trips it), so keep the dirty flag until the touch is
     * over. The overshoot itself is checked too: the readjust would kill the
     * animated scroll-back with an instant jump, so wait until the list has
     * settled at the boundary before touching children again. */
    if (pod_list && (touch_active || lv_obj_get_scroll_bottom(pod_list) < 0))
        return;
    pod_covers_dirty = false;
    lv_obj_update_layout(pod_screen);
    /* Only visible rows pin cache slots. A long feed can exceed the cache
     * many times over, and off-screen rows need no network requests. */
    for (int i = 0; i < pod_cover_count; i++) {
        pod_cover_binding *binding = pod_covers + i;
        lv_obj_t *cover = binding->cover;
        if (lv_obj_is_visible(cover)) {
            if (!binding->settled) {
                binding->settled = podcast_cover_show(cover, binding->url, 0);
                if (!binding->settled)
                    pod_covers_dirty = true;
            }
        } else if (binding->settled && lv_obj_get_child_cnt(cover) > 1) {
            lv_obj_del(lv_obj_get_child(cover, 1));
            lv_obj_clear_flag(lv_obj_get_child(cover, 0), LV_OBJ_FLAG_HIDDEN);
            binding->settled = false;
        }
    }
}

static void pod_poll(void)
{
    pod_refresh_covers();
    pthread_mutex_lock(&pod_request_lock);
    podcast_request_data *r = pod_ready;
    pod_ready = NULL;
    bool failed = false;
    if (!pod_worker_running && pod_next) {
        podcast_request_data *next = pod_next;
        pod_next = NULL;
        failed = !pod_launch(next);
    }
    bool busy = pod_worker_running;
    pthread_mutex_unlock(&pod_request_lock);
    if (failed) {
        pod_pending = false;
        pod_message = T(COULD_NOT_START_NETWORK);
        if (pod_page != POD_SEARCH)
            pod_render();
    }
    if (r) {
        if (r->kind == REQ_CHECK) {
            bool saved = podcast_change(APP_SHARE_ROOT, r->ok ? PC_CHECK : PC_CHECK_FAILED,
                                        &r->feed, NULL, NULL);
            if (r->ok && saved) {
                // A check only updates the indicator for this row. Keep the current scroll.
                for (int i = 0; i < pod_subs.count; i++)
                    if (!strcmp(pod_subs.shows[i].url, r->query)) {
                        podcast_list latest = {0};
                        if (podcast_load(APP_SHARE_ROOT, &latest, false)) {
                            for (int j = 0; j < latest.count; j++)
                                if (!strcmp(latest.shows[j].url, r->query)) {
                                    pod_subs.shows[i] = latest.shows[j];
                                    int index = i - pod_offset;
                                    if (index >= 0 && index < POD_PAGE_SIZE &&
                                        pod_fresh_icons[index]) {
                                        if (latest.shows[j].fresh)
                                            lv_obj_clear_flag(pod_fresh_icons[index],
                                                              LV_OBJ_FLAG_HIDDEN);
                                        else
                                            lv_obj_add_flag(pod_fresh_icons[index],
                                                            LV_OBJ_FLAG_HIDDEN);
                                    }
                                    break;
                                }
                            free(latest.shows);
                        }
                        break;
                    }
            }
        } else {
            pod_pending = false;
            pod_message = NULL;
            if (!r->ok)
                pod_message = r->kind == REQ_SEARCH ? T(SEARCH_FAILED_WIFI) : T(FEED_UNAVAILABLE);
            else if (r->results.shows) {
                free(pod_results.shows);
                pod_results = r->results;
                r->results = (podcast_list){0};
                pod_page = POD_RESULTS;
                pod_offset = 0;
            } else {
                if (r->kind == REQ_SEARCH)
                    pod_parent = POD_SEARCH;
                free(pod_feed.episodes);
                pod_filter[0] = 0;
                pod_feed = r->feed;
                r->feed.episodes = NULL;
                if (!podcast_change(APP_SHARE_ROOT, PC_OPEN, &pod_feed, NULL, NULL))
                    pod_message = T(PODCAST_STATE_ERROR);
                pod_read_subs(false);
                pod_refresh_downloaded();
                pod_page = POD_FEED;
                pod_offset = 0;
            }
            if (pod_page != POD_SEARCH)
                pod_render();
        }
        pod_free_request(r);
    }
    if (pod_page == POD_SEARCH && pod_search_status) {
        const char *message = pod_message ? pod_message : "";
        if (strcmp(lv_label_get_text(pod_search_status), message))
            lv_label_set_text(pod_search_status, message);
    }
    bool files_changed = pod_accept_scan();
    if ((pod_page == POD_FEED || pod_page == POD_EPISODE) &&
        (files_changed || !pod_feed_at || lv_tick_elaps(pod_feed_at) >= 500)) {
        pod_feed_at = lv_tick_get();
        if (pod_page == POD_FEED)
            pod_refresh_feed_rows(files_changed);
        else
            pod_refresh_episode_button();
    }
    if (pod_page == POD_JOBS && (files_changed || !pod_jobs_at || lv_tick_elaps(pod_jobs_at) >= 500)) {
        pod_jobs_at = lv_tick_get();
        if (lv_tick_elaps(pod_dl_scan_at) >= 10000)
            pod_refresh_downloaded();
        if (files_changed) {
            lv_coord_t scroll = lv_obj_get_scroll_y(pod_list);
            pod_render();
            lv_obj_update_layout(pod_list);
            lv_obj_scroll_to_y(pod_list, scroll, LV_ANIM_OFF);
        } else {
            pod_render_jobs(false);
        }
    }
#ifdef PREVIEW
    if (pod_demo)
        return;
#endif
    if (pod_page == POD_SUBS && !busy && !pod_pending) {
        double now = time(NULL) * 1000.0;
        double cutoff = now - 6 * 60 * 60 * 1000.0;
        while (pod_check_index < pod_subs.count) {
            podcast_show *show = pod_subs.shows + pod_check_index++;
            if (show->checked < cutoff || show->checked > now) {
                pod_start(REQ_CHECK, show->url, show);
                break;
            }
        }
    }
}

#ifdef PREVIEW
#include "../../scripts/preview/podcast_preview.inc"
#endif
