/* Persisted on/off state for the three transports (see link_settings.h).
 * The file is plain "key=0/1" lines under APP_DATA_ROOT, matching how the
 * language and keyboard layout settings are stored. When the TF card is not
 * mounted the defaults (everything on) apply again, which is intentional. */
#include "link_settings.h"

#include "app.h"

#include <stdio.h>
#include <string.h>
#include <sys/stat.h>

#define LINK_SETTINGS_FILE APP_DATA_ROOT "/link_settings"

static const char *keys[LINK_COUNT] = {"http", "ftp", "mdns"};
static bool enabled[LINK_COUNT] = {true, true, true};
static bool loaded;

static void load_settings(void)
{
    FILE *file = fopen(LINK_SETTINGS_FILE, "r");
    if (!file)
        return;
    char line[32];
    while (fgets(line, sizeof(line), file)) {
        char *eq = strchr(line, '=');
        if (!eq)
            continue;
        *eq = '\0';
        for (int i = 0; i < LINK_COUNT; ++i) {
            if (!strcmp(keys[i], line)) {
                enabled[i] = eq[1] != '0';
                break;
            }
        }
    }
    fclose(file);
}

static void save_settings(void)
{
#ifdef _WIN32
    /* The Windows preview does not persist settings (mirrors localization.c). */
    return;
#else
    mkdir(APP_DATA_ROOT, 0755);
    FILE *file = fopen(LINK_SETTINGS_FILE, "w");
    if (!file)
        return;
    for (int i = 0; i < LINK_COUNT; ++i)
        fprintf(file, "%s=%d\n", keys[i], enabled[i] ? 1 : 0);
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
