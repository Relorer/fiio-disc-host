#ifndef FIO_DISC_HOST_EXTERNAL_POWER_H
#define FIO_DISC_HOST_EXTERNAL_POWER_H

#include <stdbool.h>
#include <stddef.h>

/* Detects external power the same way the transfer worker does
 * (torrent/main.go power()): any non-battery supply with online=1, or
 * otherwise a positive charging current from the fuel gauge. */
#ifdef __linux__

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define EXTERNAL_POWER_PATH_MAX 4096
#define EXTERNAL_POWER_READ_MAX 64

static inline char *external_power_trim(char *s)
{
    size_t len;
    while (*s == ' ' || *s == '\t' || *s == '\n' || *s == '\r' || *s == '\v' || *s == '\f')
        s++;
    len = strlen(s);
    while (len && (s[len - 1] == ' ' || s[len - 1] == '\t' || s[len - 1] == '\n' ||
                   s[len - 1] == '\r' || s[len - 1] == '\v' || s[len - 1] == '\f'))
        s[--len] = '\0';
    return s;
}

static inline bool external_power_join(char *out, size_t capacity, const char *root, const char *name)
{
    int written;
    size_t len = strlen(root);
    if (!len)
        return false;
    if (root[len - 1] == '/')
        written = snprintf(out, capacity, "%s%s", root, name);
    else
        written = snprintf(out, capacity, "%s/%s", root, name);
    return written >= 0 && (size_t)written < capacity;
}

static inline bool external_power_read(const char *path, char *buf, size_t capacity)
{
    size_t used = 0;
    int fd;
    if (capacity < 2)
        return false;
    fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0)
        return false;
    while (used + 1 < capacity) {
        ssize_t n = read(fd, buf + used, capacity - 1 - used);
        if (n < 0) {
            if (errno == EINTR)
                continue;
            close(fd);
            return false;
        }
        if (n == 0)
            break;
        used += (size_t)n;
    }
    close(fd);
    buf[used] = '\0';
    return true;
}

static inline bool external_power_positive(const char *s)
{
    char *end;
    long value;
    if (!*s)
        return false;
    errno = 0;
    value = strtol(s, &end, 10);
    if (errno || end == s || *end != '\0')
        return false;
    return value > 0;
}

/* root is the sysfs power_supply directory ("/sys/class/power_supply" on
 * the device); tests point it at a temporary tree. */
static inline bool external_power_detect(const char *root)
{
    char dir_path[EXTERNAL_POWER_PATH_MAX];
    char file_path[EXTERNAL_POWER_PATH_MAX];
    char buf[EXTERNAL_POWER_READ_MAX];
    struct dirent *entry;
    DIR *dir;
    bool found = false;

    if (!root || !*root)
        return false;
    dir = opendir(root);
    if (dir) {
        while (!found && (entry = readdir(dir)) != NULL) {
            if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..") ||
                !strcmp(entry->d_name, "cw221X-bat"))
                continue;
            if (!external_power_join(dir_path, sizeof(dir_path), root, entry->d_name))
                continue;
            if (external_power_join(file_path, sizeof(file_path), dir_path, "type") &&
                external_power_read(file_path, buf, sizeof(buf)) &&
                !strcmp(external_power_trim(buf), "Battery"))
                continue;
            if (external_power_join(file_path, sizeof(file_path), dir_path, "online") &&
                external_power_read(file_path, buf, sizeof(buf)) &&
                !strcmp(external_power_trim(buf), "1"))
                found = true;
        }
        closedir(dir);
    }
    if (!found && external_power_join(dir_path, sizeof(dir_path), root, "cw221X-bat") &&
        external_power_join(file_path, sizeof(file_path), dir_path, "current_now") &&
        external_power_read(file_path, buf, sizeof(buf)) &&
        external_power_positive(external_power_trim(buf)))
        found = true;
    return found;
}

#else

static inline bool external_power_detect(const char *root)
{
    (void)root;
    return false;
}

#endif

#endif
