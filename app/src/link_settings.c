/* Persisted connection and access settings (see link_settings.h).
 * The file is plain "key=value" lines under APP_DATA_ROOT, matching how the
 * language and keyboard layout settings are stored. When the TF card is not
 * mounted the defaults apply, which is intentional. */
#include "link_settings.h"

#include "app.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define LINK_SETTINGS_FILE APP_DATA_ROOT "/link_settings"
#define PIN_MAX 64

static const char *keys[LINK_COUNT] = {"http", "ftp", "mdns", "smb", "sftp"};
/* FTP is off by default (plaintext); SFTP replaces it for remote file access. */
static bool enabled[LINK_COUNT] = {true, false, true, false, true};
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
