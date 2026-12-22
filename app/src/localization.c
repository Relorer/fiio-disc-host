#include "localization.h"

#include <ctype.h>
#include <locale.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef _WIN32
#include <errno.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

#include "app.h"

#define LANGUAGE_SETTING_FILE APP_DATA_ROOT "/language"

static const char *const localized[STR_COUNT][LANG_COUNT] = {
#define X(id, ...) [STR_##id] = { __VA_ARGS__ },
#include "localization_strings.inc"
#undef X
};

static const char *const locale_codes[LANG_COUNT] = {
    "zh-CN", "zh-TW", "en", "ja", "ko", "es", "it", "de", "fr", "ru"
};

static const char *const native_names[LANG_COUNT] = {
    "简体中文", "繁體中文", "English", "日本語", "한국어",
    "Español", "Italiano", "Deutsch", "Français", "Русский"
};

typedef struct {
    const char *canonical;
    string_id id;
} status_translation;

static const status_translation status_translations[] = {
    {"Search failed. Check Wi-Fi.", STR_SEARCH_FAILED_WIFI},
    {"Podcast storage is full.", STR_STORAGE_FULL},
    {"Checking for updates...", STR_CHECKING_UPDATES},
    {"Waiting to download...", STR_WAITING_DOWNLOAD},
    {"Check failed. Check Wi-Fi.", STR_CHECK_FAILED_WIFI},
    {"No releases found.", STR_NO_RELEASES},
    {"Installed. Close and reopen Transmitter.", STR_INSTALLED_RESTART},
    {"Update failed. Check Wi-Fi and card space.", STR_UPDATE_FAILED},
    {"Cannot start update.", STR_CANNOT_START_UPDATE},
    {"Downloading", STR_DOWNLOADING},
    {"Could not start search.", STR_COULD_NOT_START_SEARCH},
    {"Could not start networking.", STR_COULD_NOT_START_NETWORK},
    {"Searching podcasts…", STR_SEARCHING_PODCASTS},
    {"Refreshing feed…", STR_REFRESHING_FEED},
    {"Feed unavailable. Check Wi-Fi.", STR_FEED_UNAVAILABLE},
    {"Queued", STR_QUEUED},
    {"Downloaded", STR_DOWNLOADED},
    {"Download failed", STR_DOWNLOAD_FAILED},
    {"Not downloaded", STR_NOT_DOWNLOADED},
    {"No saved Wi-Fi networks", STR_NO_SAVED_WIFI},
    {"Connecting to saved Wi-Fi", STR_CONNECTING_SAVED_WIFI},
    {"Saved Wi-Fi not available", STR_SAVED_WIFI_UNAVAILABLE},
    {"Using system Wi-Fi", STR_USING_SYSTEM_WIFI},
    {"Wi-Fi managed by DISC", STR_WIFI_MANAGED_BY_DISC},
    {"Wi-Fi service failed to start.", STR_WIFI_SERVICE_FAILED},
    {"Wi-Fi control interface unavailable.", STR_WIFI_CONTROL_UNAVAILABLE},
    {"Wi-Fi scan failed", STR_WIFI_SCAN_FAILED},
    {"Wi-Fi scan results unavailable", STR_WIFI_RESULTS_UNAVAILABLE},
    {"Invalid Wi-Fi network", STR_INVALID_WIFI_NETWORK},
    {"Wi-Fi managed by DISC. Connect in system settings.", STR_WIFI_MANAGED_SYSTEM_SETTINGS},
    {"Unable to get an IPv4 address", STR_UNABLE_IPV4},
    {"Connection failed. Check the password.", STR_CONNECTION_FAILED_PASSWORD},
    {"Disconnect Wi-Fi in the system settings.", STR_DISCONNECT_WIFI_SYSTEM},
    {"DISC Bluetooth firmware missing.", STR_BT_FIRMWARE_MISSING},
    {"Bluetooth is already managed by another process.", STR_BT_MANAGED_OTHER},
    {"Cannot prepare Bluetooth control.", STR_CANNOT_PREPARE_BT},
    {"Bluetooth power control unavailable.", STR_BT_POWER_UNAVAILABLE},
    {"Cannot reset Bluetooth power.", STR_CANNOT_RESET_BT},
    {"Cannot power on Bluetooth.", STR_CANNOT_POWER_BT},
    {"Bluetooth firmware loader exited.", STR_BT_FIRMWARE_EXITED},
    {"Bluetooth controller did not start.", STR_BT_CONTROLLER_FAILED},
    {"Cannot enable Bluetooth adapter.", STR_CANNOT_ENABLE_BT},
    {"Bluetooth service failed to start.", STR_BT_SERVICE_FAILED},
    {"Bluetooth adapter not found.", STR_BT_ADAPTER_NOT_FOUND},
    {"Bluetooth discovery failed", STR_BT_DISCOVERY_FAILED},
    {"Bluetooth device list unavailable", STR_BT_LIST_UNAVAILABLE},
    {"Pairing failed. Check pairing mode.", STR_PAIRING_FAILED},
    {"Paired, but connection failed", STR_PAIRED_CONNECTION_FAILED},
    {"Bluetooth disconnect failed", STR_BT_DISCONNECT_FAILED},
    {"Cannot create temporary directory.", STR_CANNOT_CREATE_TEMP_DIR},
    {"Connected", STR_CONNECTED},
    {"Disconnected", STR_DISCONNECTED},
    {"Open", STR_OPEN},
    {"Paired", STR_PAIRED},
    {"WPA/WPA2 Personal", STR_WPA_PERSONAL},
    {"Unsupported security", STR_UNSUPPORTED_SECURITY},
    {"Searching...", STR_SEARCHING},
    {"Starting...", STR_STARTING},
    {"Off", STR_OFF},
    {"Turning off...", STR_TURNING_OFF},
    {"Wireless service unavailable", STR_WIRELESS_SERVICE_UNAVAILABLE},
    {"Wireless operation timed out", STR_WIRELESS_TIMEOUT},
    {"Wireless service failed to start", STR_WIRELESS_START_FAILED},
    {"Connecting…", STR_CONNECTING},
    {"Disconnecting…", STR_DISCONNECTING},
    {"Pairing / connecting...", STR_PAIRING_CONNECTING},
    {"Switching...", STR_SWITCHING},
    {"Cannot bring wlan0 up.", STR_CANNOT_BRING_WLAN_UP},
    {"Select a device", STR_SELECT_DEVICE},
    {"Select a network", STR_SELECT_NETWORK},
    {"Unsupported security type", STR_UNSUPPORTED_SECURITY_TYPE},
    {"Wireless request too long", STR_WIRELESS_REQUEST_TOO_LONG},
    {"No Bluetooth devices found", STR_NO_BT_DEVICES},
    {"No Wi-Fi networks found", STR_NO_WIFI_NETWORKS}
};

static language_t current_language = LANG_EN;
static language_t system_language = LANG_EN;
static bool initialized;

static int ascii_lower(int c)
{
    return c >= 'A' && c <= 'Z' ? c + ('a' - 'A') : c;
}

static bool starts_with_ci(const char *text, const char *prefix)
{
    while (*prefix) {
        if (ascii_lower((unsigned char)*text++) != ascii_lower((unsigned char)*prefix++))
            return false;
    }
    return true;
}

static const char *skip_space(const char *text)
{
    while (*text && isspace((unsigned char)*text))
        ++text;
    return text;
}

bool localization_parse_language(const char *text, language_t *out)
{
    if (!text || !out)
        return false;
    text = skip_space(text);
    while (*text == '"' || *text == '\'')
        ++text;
    if (!*text)
        return false;

    char value[96];
    size_t length = 0;
    while (text[length] && length + 1 < sizeof(value) &&
           text[length] != '"' && text[length] != '\'' &&
           text[length] != '\r' && text[length] != '\n' &&
           text[length] != '<' && text[length] != ';' &&
           text[length] != ',' && text[length] != '}' && !isspace((unsigned char)text[length]))
        ++length;
    if (!length)
        return false;
    for (size_t i = 0; i < length; ++i) {
        unsigned char c = (unsigned char)text[i];
        value[i] = (char)(c == '_' ? '-' : ascii_lower(c));
    }
    value[length] = '\0';

    if (strstr(value, "简体") || strstr(value, "hans") || strstr(value, "zh-cn") ||
        strstr(value, "zh-sg") || starts_with_ci(value, "zh-hans"))
        *out = LANG_ZH_CN;
    else if (strstr(value, "繁體") || strstr(value, "繁体") || strstr(value, "hant") ||
             strstr(value, "zh-tw") || strstr(value, "zh-hk") || strstr(value, "zh-mo") ||
             strstr(value, "traditional"))
        *out = LANG_ZH_TW;
    else if (starts_with_ci(value, "zh"))
        *out = LANG_ZH_CN;
    else if (starts_with_ci(value, "ja") || strstr(value, "japanese") || strstr(value, "日本語"))
        *out = LANG_JA;
    else if (starts_with_ci(value, "ko") || strstr(value, "korean") || strstr(value, "한국"))
        *out = LANG_KO;
    else if (starts_with_ci(value, "es") || strstr(value, "spanish") || strstr(value, "español") ||
             strstr(value, "espanol"))
        *out = LANG_ES;
    else if (starts_with_ci(value, "it") || strstr(value, "italian") || strstr(value, "italiano"))
        *out = LANG_IT;
    else if (starts_with_ci(value, "de") || strstr(value, "german") || strstr(value, "deutsch"))
        *out = LANG_DE;
    else if (starts_with_ci(value, "fr") || strstr(value, "french") || strstr(value, "français") ||
             strstr(value, "francais"))
        *out = LANG_FR;
    else if (starts_with_ci(value, "ru") || strstr(value, "russian") || strstr(value, "русск"))
        *out = LANG_RU;
    else if (starts_with_ci(value, "en") || strstr(value, "english"))
        *out = LANG_EN;
    else
        return false;

    return true;
}

static bool parse_config_text(const char *text, language_t *out)
{
    if (!text || !*text)
        return false;
    if (localization_parse_language(text, out))
        return true;

    static const char *const keys[] = {
        "system_language", "ui_language", "language", "locale", "lang"
    };
    for (size_t k = 0; k < sizeof(keys) / sizeof(keys[0]); ++k) {
        const size_t key_length = strlen(keys[k]);
        for (const char *cursor = text; *cursor; ++cursor) {
            if (!starts_with_ci(cursor, keys[k]))
                continue;
            if (cursor > text && (isalnum((unsigned char)cursor[-1]) || cursor[-1] == '_'))
                continue;
            const char *after = cursor + key_length;
            if (isalnum((unsigned char)*after) || *after == '_')
                continue;
            after = skip_space(after);
            if (*after == '=' || *after == ':' || *after == '>')
                ++after;
            after = skip_space(after);
            if (localization_parse_language(after, out))
                return true;
        }
    }
    return false;
}

static bool language_from_file(const char *path, language_t *out)
{
    FILE *file = fopen(path, "rb");
    if (!file)
        return false;
    char buffer[4096];
    size_t length = fread(buffer, 1, sizeof(buffer) - 1, file);
    fclose(file);
    if (!length)
        return false;
    buffer[length] = '\0';
    return parse_config_text(buffer, out);
}

static language_t detect_system_language(void)
{
    language_t parsed;
    static const char *const env_names[] = {
        "PODCASTS_LANGUAGE", "LANGUAGE", "LC_ALL", "LC_MESSAGES", "LANG"
    };
    for (size_t i = 0; i < sizeof(env_names) / sizeof(env_names[0]); ++i) {
        const char *value = getenv(env_names[i]);
        if (!value || !*value)
            continue;
        /* LANGUAGE and some other variables can contain a colon-separated list. */
        char item[96];
        const char *start = value;
        while (*start) {
            const char *end = strchr(start, ':');
            size_t length = end ? (size_t)(end - start) : strlen(start);
            if (length && length < sizeof(item)) {
                memcpy(item, start, length);
                item[length] = '\0';
                if (localization_parse_language(item, &parsed))
                    return parsed;
            }
            if (!end)
                break;
            start = end + 1;
        }
    }

    const char *locale = setlocale(LC_ALL, NULL);
    if (locale && localization_parse_language(locale, &parsed))
        return parsed;

    static const char *const config_paths[] = {
        "/usr/data/system.conf",
        "/usr/data/system.ini",
        "/usr/data/system.json",
        "/usr/data/config.conf",
        "/usr/data/config.ini",
        "/usr/data/settings.conf",
        "/usr/data/settings.ini",
        "/usr/data/settings.json",
        "/usr/data/language",
        "/usr/data/language.conf",
        "/usr/data/lang",
        "/usr/data/fiio/config",
        "/usr/data/fiio/config.json",
        "/usr/data/fiio/settings.conf",
        "/usr/data/fiio/settings.json",
        "/usr/project/config/language",
        "/usr/project/config/system.conf",
        "/etc/default/locale",
        "/etc/locale.conf",
        "/etc/language"
    };
    for (size_t i = 0; i < sizeof(config_paths) / sizeof(config_paths[0]); ++i)
        if (language_from_file(config_paths[i], &parsed))
            return parsed;

    return LANG_EN;
}

static bool load_saved_language(language_t *out)
{
#ifdef _WIN32
    (void)out;
    return false;
#else
    FILE *file = fopen(LANGUAGE_SETTING_FILE, "r");
    if (!file)
        return false;
    char line[64];
    bool found = fgets(line, sizeof(line), file) && localization_parse_language(line, out);
    fclose(file);
    return found;
#endif
}

static bool save_language(language_t language)
{
#ifdef _WIN32
    (void)language;
    return true;
#else
    mkdir(APP_DATA_ROOT, 0755);
    char temporary[sizeof(LANGUAGE_SETTING_FILE) + 8];
    snprintf(temporary, sizeof(temporary), "%s.tmp", LANGUAGE_SETTING_FILE);
    FILE *file = fopen(temporary, "w");
    if (!file)
        return false;
    bool ok = fprintf(file, "%s\n", locale_codes[language]) > 0;
    if (fclose(file) != 0)
        ok = false;
    if (ok)
        ok = rename(temporary, LANGUAGE_SETTING_FILE) == 0;
    if (!ok)
        remove(temporary);
    return ok;
#endif
}

void localization_init(void)
{
    if (initialized)
        return;
    initialized = true;
    const char *preview = getenv("PODCASTS_PREVIEW_LANGUAGE");
    language_t language;
    if (preview && localization_parse_language(preview, &language)) {
        system_language = language;
        current_language = language;
    } else {
        system_language = detect_system_language();
        if (!load_saved_language(&language))
            current_language = system_language;
        else
            current_language = language;
    }
}

language_t localization_system_language(void)
{
    if (!initialized)
        localization_init();
    return system_language;
}

language_t localization_language(void)
{
    if (!initialized)
        localization_init();
    return current_language;
}

bool localization_set_language(language_t language, bool persist)
{
    if (language < 0 || language >= LANG_COUNT)
        return false;
    initialized = true;
    current_language = language;
    return persist ? save_language(language) : true;
}

bool localization_set_language_code(const char *code, bool persist)
{
    language_t language;
    if (!localization_parse_language(code, &language))
        return false;
    return localization_set_language(language, persist);
}

const char *localization_locale_code(language_t language)
{
    if (language < 0 || language >= LANG_COUNT)
        return "en";
    return locale_codes[language];
}

const char *localization_native_name(language_t language)
{
    if (language < 0 || language >= LANG_COUNT)
        return native_names[LANG_EN];
    return native_names[language];
}

const char *localization_text(string_id id)
{
    if (id < 0 || id >= STR_COUNT)
        return "";
    const char *text = localized[id][current_language];
    if (!text || !*text)
        text = localized[id][LANG_EN];
    return text ? text : "";
}

const char *localization_status(const char *canonical)
{
    if (!canonical || !*canonical)
        return canonical ? canonical : "";
    for (size_t i = 0; i < sizeof(status_translations) / sizeof(status_translations[0]); ++i) {
        if (strcmp(canonical, status_translations[i].canonical) == 0)
            return localization_text(status_translations[i].id);
    }
    return canonical;
}
