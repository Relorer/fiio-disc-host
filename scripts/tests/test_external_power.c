/* gcc -Wall -Werror -Iapp/src scripts/tests/test_external_power.c -o /tmp/test_external_power */
#include "external_power.h"

#include <dirent.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

typedef struct {
    char root[PATH_MAX];
} fixture;

static void fixture_init(fixture *f)
{
    char tmpl[] = "/tmp/external_power_test.XXXXXX";
    char *path = mkdtemp(tmpl);
    if (!path) {
        perror("mkdtemp");
        exit(1);
    }
    snprintf(f->root, sizeof(f->root), "%s", path);
}

static void fixture_remove(const char *path)
{
    struct stat st;
    if (lstat(path, &st) != 0)
        return;
    if (S_ISDIR(st.st_mode)) {
        DIR *dir = opendir(path);
        if (dir) {
            struct dirent *entry;
            while ((entry = readdir(dir)) != NULL) {
                char child[PATH_MAX];
                if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, ".."))
                    continue;
                if (snprintf(child, sizeof(child), "%s/%s", path, entry->d_name) >= (int)sizeof(child)) {
                    fprintf(stderr, "path too long\n");
                    exit(1);
                }
                fixture_remove(child);
            }
            closedir(dir);
        }
        rmdir(path);
    } else {
        unlink(path);
    }
}

static void fixture_cleanup(fixture *f)
{
    fixture_remove(f->root);
}

static void make_dir(const fixture *f, const char *rel)
{
    char path[PATH_MAX];
    if (snprintf(path, sizeof(path), "%s/%s", f->root, rel) >= (int)sizeof(path)) {
        fprintf(stderr, "path too long\n");
        exit(1);
    }
    if (mkdir(path, 0700) != 0) {
        perror(path);
        exit(1);
    }
}

static void make_file(const fixture *f, const char *rel, const char *text)
{
    char path[PATH_MAX];
    int fd;
    size_t len = strlen(text);
    ssize_t written;
    if (snprintf(path, sizeof(path), "%s/%s", f->root, rel) >= (int)sizeof(path)) {
        fprintf(stderr, "path too long\n");
        exit(1);
    }
    fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (fd < 0) {
        perror(path);
        exit(1);
    }
    written = write(fd, text, len);
    if (written != (ssize_t)len || close(fd) != 0) {
        perror(path);
        exit(1);
    }
}

static void check_detect(const fixture *f, bool linux_expected, const char *name)
{
    bool result = external_power_detect(f->root);
#ifdef __linux__
    if (result != linux_expected) {
        fprintf(stderr, "FAIL %s: expected %s, got %s\n", name,
                linux_expected ? "true" : "false", result ? "true" : "false");
        exit(1);
    }
#else
    (void)linux_expected;
    if (result) {
        fprintf(stderr, "FAIL %s: non-Linux build returned true\n", name);
        exit(1);
    }
#endif
}

int main(void)
{
    fixture f;

    /* online=1 wins even when the gauge reports zero or negative current. */
    fixture_init(&f);
    make_dir(&f, "AC");
    make_dir(&f, "cw221X-bat");
    make_file(&f, "AC/online", "1\n");
    make_file(&f, "cw221X-bat/current_now", "0\n");
    check_detect(&f, true, "online one with zero current");
    fixture_cleanup(&f);

    fixture_init(&f);
    make_dir(&f, "AC");
    make_dir(&f, "cw221X-bat");
    make_file(&f, "AC/online", "1");
    make_file(&f, "cw221X-bat/current_now", "-500\n");
    check_detect(&f, true, "online one with negative current");
    fixture_cleanup(&f);

    fixture_init(&f);
    make_dir(&f, "AC");
    make_file(&f, "AC/online", " 1\r\n");
    check_detect(&f, true, "online one with surrounding whitespace");
    fixture_cleanup(&f);

    /* Several supplies: zeros and batteries do not hide a real online supply. */
    fixture_init(&f);
    make_dir(&f, "AC");
    make_dir(&f, "DC");
    make_dir(&f, "cw221X-bat");
    make_file(&f, "AC/online", "0\n");
    make_file(&f, "DC/type", "Mains\n");
    make_file(&f, "DC/online", "1\n");
    make_file(&f, "cw221X-bat/online", "1\n");
    make_file(&f, "cw221X-bat/current_now", "-10\n");
    check_detect(&f, true, "several supplies");
    fixture_cleanup(&f);

    /* Fuel-gauge directory is skipped by name, as is any supply typed Battery. */
    fixture_init(&f);
    make_dir(&f, "cw221X-bat");
    make_file(&f, "cw221X-bat/online", "1\n");
    make_file(&f, "cw221X-bat/current_now", "-1\n");
    check_detect(&f, false, "gauge online ignored");
    fixture_cleanup(&f);

    fixture_init(&f);
    make_dir(&f, "cw221X-bat");
    make_file(&f, "cw221X-bat/online", "1\n");
    make_file(&f, "cw221X-bat/current_now", "1500\n");
    check_detect(&f, true, "positive gauge fallback");
    fixture_cleanup(&f);

    fixture_init(&f);
    make_dir(&f, "BAT0");
    make_file(&f, "BAT0/type", "Battery \n");
    make_file(&f, "BAT0/online", "1\n");
    check_detect(&f, false, "type Battery skipped");
    fixture_cleanup(&f);

    fixture_init(&f);
    make_dir(&f, "BAT0");
    make_dir(&f, "cw221X-bat");
    make_file(&f, "BAT0/type", "Battery\n");
    make_file(&f, "BAT0/online", "1\n");
    make_file(&f, "cw221X-bat/current_now", "100\n");
    check_detect(&f, true, "type Battery falls back to current");
    fixture_cleanup(&f);

    /* Missing type is not a battery; lowercase "battery" is not "Battery". */
    fixture_init(&f);
    make_dir(&f, "CHG");
    make_file(&f, "CHG/online", "1\n");
    check_detect(&f, true, "missing type with online one");
    fixture_cleanup(&f);

    fixture_init(&f);
    make_dir(&f, "CHG");
    make_file(&f, "CHG/type", "battery\n");
    make_file(&f, "CHG/online", "1\n");
    check_detect(&f, true, "lowercase battery type not skipped");
    fixture_cleanup(&f);

    fixture_init(&f);
    make_dir(&f, "CHG");
    make_file(&f, "CHG/online", "2\n");
    check_detect(&f, false, "online value not one");
    fixture_cleanup(&f);

    /* Fallback when online is absent or zero. */
    fixture_init(&f);
    make_dir(&f, "CHG");
    make_dir(&f, "cw221X-bat");
    make_file(&f, "CHG/type", "Mains\n");
    make_file(&f, "cw221X-bat/current_now", "250\n");
    check_detect(&f, true, "fallback when online missing");
    fixture_cleanup(&f);

    fixture_init(&f);
    make_dir(&f, "CHG");
    make_dir(&f, "cw221X-bat");
    make_file(&f, "CHG/online", "0\n");
    make_file(&f, "cw221X-bat/current_now", "120\n");
    check_detect(&f, true, "fallback when online zero");
    fixture_cleanup(&f);

    fixture_init(&f);
    make_dir(&f, "CHG");
    make_file(&f, "CHG/online", "0\n");
    check_detect(&f, false, "online zero and no gauge current");
    fixture_cleanup(&f);

    /* Current checks: zero, negative, corrupt and missing all mean no power. */
    fixture_init(&f);
    make_dir(&f, "cw221X-bat");
    make_file(&f, "cw221X-bat/current_now", "0\n");
    check_detect(&f, false, "zero current");
    fixture_cleanup(&f);

    fixture_init(&f);
    make_dir(&f, "cw221X-bat");
    make_file(&f, "cw221X-bat/current_now", "-42\n");
    check_detect(&f, false, "negative current");
    fixture_cleanup(&f);

    fixture_init(&f);
    make_dir(&f, "cw221X-bat");
    make_file(&f, "cw221X-bat/current_now", "abc\n");
    check_detect(&f, false, "corrupt current");
    fixture_cleanup(&f);

    fixture_init(&f);
    make_dir(&f, "cw221X-bat");
    make_file(&f, "cw221X-bat/current_now", "12abc\n");
    check_detect(&f, false, "partially corrupt current");
    fixture_cleanup(&f);

    fixture_init(&f);
    make_dir(&f, "cw221X-bat");
    make_file(&f, "cw221X-bat/current_now", "");
    check_detect(&f, false, "empty current");
    fixture_cleanup(&f);

    fixture_init(&f);
    make_dir(&f, "cw221X-bat");
    check_detect(&f, false, "missing current");
    fixture_cleanup(&f);

    fixture_init(&f);
    check_detect(&f, false, "empty tree");
    fixture_cleanup(&f);

    /* Errors on individual nodes are skipped. */
    fixture_init(&f);
    make_dir(&f, "AC");
    make_dir(&f, "AC/online");
    make_dir(&f, "DC");
    make_file(&f, "DC/online", "1\n");
    check_detect(&f, true, "unreadable online node skipped");
    fixture_cleanup(&f);

    fixture_init(&f);
    make_dir(&f, "CHG");
    make_dir(&f, "CHG/type");
    make_dir(&f, "CHG/online");
    make_dir(&f, "cw221X-bat");
    make_file(&f, "cw221X-bat/current_now", "50\n");
    check_detect(&f, true, "bad type and online nodes fall back");
    fixture_cleanup(&f);

    fixture_init(&f);
    make_dir(&f, "CHG");
    make_dir(&f, "CHG/type");
    make_dir(&f, "CHG/online");
    check_detect(&f, false, "only unusable nodes");
    fixture_cleanup(&f);

    /* Missing, empty and overlong roots yield false. */
    fixture_init(&f);
    {
        char missing[PATH_MAX];
        if (snprintf(missing, sizeof(missing), "%s/no-such-dir", f.root) >= (int)sizeof(missing)) {
            fprintf(stderr, "path too long\n");
            exit(1);
        }
        if (external_power_detect(missing)) {
            fprintf(stderr, "FAIL missing root returned true\n");
            return 1;
        }
    }
    fixture_cleanup(&f);
    if (external_power_detect(NULL) || external_power_detect("")) {
        fprintf(stderr, "FAIL null/empty root returned true\n");
        return 1;
    }
    {
        char long_root[5000];
        memset(long_root, 'a', sizeof(long_root) - 1);
        long_root[0] = '/';
        long_root[sizeof(long_root) - 1] = '\0';
        if (external_power_detect(long_root)) {
            fprintf(stderr, "FAIL overlong root returned true\n");
            return 1;
        }
    }
    return 0;
}
