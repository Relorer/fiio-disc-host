#ifndef FIO_DISC_PODCASTS_LOCALIZATION_H
#define FIO_DISC_PODCASTS_LOCALIZATION_H

#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    LANG_ZH_CN = 0,
    LANG_ZH_TW,
    LANG_EN,
    LANG_JA,
    LANG_KO,
    LANG_ES,
    LANG_IT,
    LANG_DE,
    LANG_FR,
    LANG_RU,
    LANG_COUNT
} language_t;

typedef enum {
#define X(id, ...) STR_##id,
#include "localization_strings.inc"
#undef X
    STR_COUNT
} string_id;

void localization_init(void);
language_t localization_language(void);
language_t localization_system_language(void);
bool localization_set_language(language_t language, bool persist);
bool localization_set_language_code(const char *code, bool persist);
bool localization_parse_language(const char *text, language_t *out);
const char *localization_locale_code(language_t language);
const char *localization_native_name(language_t language);
const char *localization_text(string_id id);
const char *localization_status(const char *canonical);

#ifndef __cplusplus
#define T(id) localization_text(STR_##id)
#endif

#ifdef __cplusplus
}
#endif

#endif
