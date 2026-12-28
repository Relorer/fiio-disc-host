#pragma once
#include <stdbool.h>
#include <stdio.h>
typedef enum { JV_NULL, JV_BOOL, JV_NUM, JV_STR, JV_ARR, JV_OBJ } json_type;

typedef struct json_val json_val;
struct json_val {
    json_type type;
    char *str;
    double num;
    bool boolean;
    json_val *children;
    char **keys;
    int count;
    const char *start, *end;
};

const char *json_value(json_val *, const char *);
const json_val *json_get(const json_val *, const char *);
void json_free(json_val *);
void json_write(FILE *, const json_val *);
