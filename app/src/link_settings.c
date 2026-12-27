/* Persisted connection and access settings (see link_settings.h).
 * The file is plain "key=value" lines under APP_DATA_ROOT, matching how the
 * language and keyboard layout settings are stored. When the TF card is not
 * mounted the defaults apply, which is intentional. */
#include "link_settings.h"

#include "app.h"
#include "pathutil.h"
#include <pthread.h>

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define LINK_SETTINGS_FILE APP_DATA_ROOT "/link_settings"
#define PIN_MAX 64

static const char *keys[LINK_COUNT] = {"http", "mdns"
#ifdef DISC_USB
    , "usb_https", "usb_wifi_off"
#endif
};
static _Atomic bool enabled[LINK_COUNT] = {true, true
#ifdef DISC_USB
    , true, false
#endif
};
static char secret[PIN_MAX + 1] = "0000";
static bool secret_required = true;
static bool loaded;

static void save_settings(void);

/* Four random digits from /dev/urandom, rand() as the fallback. */
static void generate_secret(void)
{
    unsigned char raw[4];
    bool got = false;
    FILE *urandom = fopen("/dev/urandom", "rb");
    if (urandom) {
        got = fread(raw, 1, sizeof(raw), urandom) == sizeof(raw);
        fclose(urandom);
    }
    if (!got) {
        srand((unsigned)time(NULL) ^ (unsigned)getpid());
        for (int i = 0; i < 4; ++i)
            raw[i] = (unsigned char)rand();
    }
    for (int i = 0; i < 4; ++i)
        secret[i] = (char)('0' + raw[i] % 10);
    secret[4] = '\0';
}

static void load_settings(void)
{
    bool have_secret = false;
    FILE *file = fopen(LINK_SETTINGS_FILE, "r");
    if (file) {
        char line[160];
        while (fgets(line, sizeof(line), file)) {
            char *eq = strchr(line, '=');
            if (!eq)
                continue;
            *eq = '\0';
            ++eq;
            eq[strcspn(eq, "\r\n")] = '\0';
            for (int i = 0; i < LINK_COUNT; ++i) {
                if (!strcmp(keys[i], line)) {
                    enabled[i] = eq[0] != '0';
                    break;
                }
            }
            if (!strcmp(line, "pin") && eq[0]) {
                snprintf(secret, sizeof(secret), "%s", eq);
                have_secret = true;
            } else if (!strcmp(line, "pin_on")) {
                secret_required = eq[0] != '0';
            }
        }
        fclose(file);
    }
    if (!have_secret) {
        generate_secret();
        save_settings();
    }
}

static void save_settings(void)
{
#ifdef _WIN32
    /* The Windows preview does not persist settings (mirrors localization.c). */
    (void)0;
#else
    mkdir(APP_DATA_ROOT, 0755);
    FILE *file = fopen(LINK_SETTINGS_FILE, "w");
    if (!file)
        return;
    for (int i = 0; i < LINK_COUNT; ++i)
        fprintf(file, "%s=%d\n", keys[i], enabled[i] ? 1 : 0);
    fprintf(file, "pin=%s\n", secret);
    fprintf(file, "pin_on=%d\n", secret_required ? 1 : 0);
    fclose(file);
#endif
}

void link_settings_init(void)
{
    if (loaded)
        return;
    loaded = true;
    load_settings();
}

bool link_settings_enabled(int which)
{
    if (which < 0 || which >= LINK_COUNT)
        return true;
    return enabled[which];
}

void link_settings_set(int which, bool value)
{
    if (which < 0 || which >= LINK_COUNT || enabled[which] == value)
        return;
    enabled[which] = value;
    save_settings();
}

bool access_required(void)
{
    return secret_required;
}

void access_set_required(bool required)
{
    if (secret_required == required)
        return;
    secret_required = required;
    save_settings();
}

const char *access_secret(void)
{
    return secret;
}

bool access_set_secret(const char *value)
{
    if (!value)
        return false;
    size_t length = strlen(value);
    if (!length || length > PIN_MAX)
        return false;
    for (size_t i = 0; i < length; ++i)
        if ((unsigned char)value[i] < 0x20 || (unsigned char)value[i] > 0x7E)
            return false;
    if (!strcmp(secret, value))
        return true;
    snprintf(secret, sizeof(secret), "%s", value);
    save_settings();
    return true;
}

#define SHARES_FILE APP_DATA_ROOT "/shares"
static pthread_mutex_t shares_lock = PTHREAD_MUTEX_INITIALIZER;

bool share_root(const char *base, const char *path, char *out, unsigned size)
{
    struct stat st;
    return path[0] == '/' && !strpbrk(path, "\r\n\"\\") &&
           !strstr(path, "/.") && !strstr(path, "//") &&
           pathutil_resolve(base, path, out, size) &&
           stat(out, &st) == 0 && S_ISDIR(st.st_mode);
}

void share_load(share_settings *cfg)
{
    *cfg = (share_settings){{"/", "/", "/", "/"}, 8200, 22};
    pthread_mutex_lock(&shares_lock);
    FILE *file = fopen(SHARES_FILE, "r");
    if (file) {
        share_settings saved;
        if (fscanf(file, "%d %d\n%255[^\n]\n%255[^\n]\n%255[^\n]\n%255[^\n]",
                   &saved.dlna_port, &saved.sftp_port, saved.folder[0], saved.folder[1],
                   saved.folder[2], saved.folder[3]) == 6)
            *cfg = saved;
        else
            memset(cfg->folder, 0, sizeof(cfg->folder));
        fclose(file);
    }
    pthread_mutex_unlock(&shares_lock);
}

/* Set before any listener starts, including when --root overrides the card. */
static char share_base[4096] = APP_SHARE_ROOT;

void share_set_base(const char *root)
{
    snprintf(share_base, sizeof(share_base), "%s", root);
}

bool share_save(const share_settings *cfg)
{
    if (cfg->dlna_port < 1 || cfg->dlna_port > 65535 ||
        cfg->sftp_port < 1 || cfg->sftp_port > 65535)
        return false;
    char resolved[4096];
    for (int i = 0; i < 4; ++i)
        if (!share_root(share_base, cfg->folder[i], resolved, sizeof(resolved)))
            return false;
    pthread_mutex_lock(&shares_lock);
#ifdef _WIN32
    mkdir(APP_DATA_ROOT);
#else
    mkdir(APP_DATA_ROOT, 0755);
#endif
    FILE *file = fopen(SHARES_FILE ".new", "w");
    bool ok = false;
    if (file) {
        int n = fprintf(file, "%d %d\n%s\n%s\n%s\n%s\n", cfg->dlna_port, cfg->sftp_port,
                        cfg->folder[0], cfg->folder[1], cfg->folder[2], cfg->folder[3]);
        ok = fclose(file) == 0 && n > 0 && rename(SHARES_FILE ".new", SHARES_FILE) == 0;
    }
    pthread_mutex_unlock(&shares_lock);
    return ok;
}
