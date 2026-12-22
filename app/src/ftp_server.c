#include "ftp_server.h"

#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <strings.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include "app.h"
#include "link_settings.h"
#include "pathutil.h"
#include "transfer_stats.h"

#define FTP_MAX_WORKERS 4
#define FTP_LINE_LIMIT 2048
#define FTP_COPY_SIZE (32 * 1024)
#define FTP_IDLE_TIMEOUT_SEC 300
#define FTP_DATA_TIMEOUT_SEC 60
#define FTP_LISTING_LIMIT (256 * 1024)

struct ftp_server {
    int listen_fd;
    volatile bool stopping;
    pthread_t accept_thread;
    pthread_mutex_t lock;
    int workers;
    char root[PATH_MAX];
};

/* One client connection. */
typedef struct {
    int control_fd;
    const char *root;
    char cwd[PATH_MAX];      /* virtual path, always starts with '/' */
    char user[64];
    bool user_given;
    bool logged_in;
    int data_listen_fd;      /* passive mode */
    bool active_mode;        /* PORT mode */
    struct sockaddr_in active_addr;
    char pending_rename[PATH_MAX];
    bool rename_pending;
} ftp_session;

/* ------------------------------------------------------------------ */
/* Low-level socket helpers                                            */
/* ------------------------------------------------------------------ */

static void set_timeouts(int fd, int seconds)
{
    struct timeval timeout = {.tv_sec = seconds, .tv_usec = 0};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));
}

static long send_all(int fd, const void *data, size_t length)
{
    const char *cursor = (const char *)data;
    size_t remaining = length;
    while (remaining) {
        ssize_t sent = send(fd, cursor, remaining, MSG_NOSIGNAL);
        if (sent <= 0) {
            if (sent < 0 && errno == EINTR)
                continue;
            return -1;
        }
        cursor += sent;
        remaining -= (size_t)sent;
    }
    return (long)length;
}

static void reply(ftp_session *session, const char *format, ...)
{
    char line[1024];
    va_list args;
    va_start(args, format);
    int written = vsnprintf(line, sizeof(line) - 2, format, args);
    va_end(args);
    if (written < 0)
        return;
    if ((size_t)written >= sizeof(line) - 2)
        written = (int)sizeof(line) - 3;
    line[written] = '\r';
    line[written + 1] = '\n';
    send_all(session->control_fd, line, (size_t)written + 2);
}

/* ------------------------------------------------------------------ */
/* Growing text buffer                                                 */
/* ------------------------------------------------------------------ */

typedef struct {
    char *data;
    size_t length;
    size_t capacity;
    bool failed;
} text_buffer;

static void buffer_append(text_buffer *buffer, const char *text, size_t length)
{
    if (buffer->failed || buffer->length + length + 1 > buffer->capacity) {
        size_t capacity = buffer->capacity ? buffer->capacity : 8192;
        while (capacity < buffer->length + length + 1) {
            if (capacity > FTP_LISTING_LIMIT * 4) {
                buffer->failed = true;
                return;
            }
            capacity *= 2;
        }
        char *grown = realloc(buffer->data, capacity);
        if (!grown) {
            buffer->failed = true;
            return;
        }
        buffer->data = grown;
        buffer->capacity = capacity;
    }
    memcpy(buffer->data + buffer->length, text, length);
    buffer->length += length;
    buffer->data[buffer->length] = '\0';
}

static void buffer_printf(text_buffer *buffer, const char *format, ...)
{
    char piece[512];
    va_list args;
    va_start(args, format);
    int written = vsnprintf(piece, sizeof(piece), format, args);
    va_end(args);
    if (written < 0)
        return;
    if ((size_t)written >= sizeof(piece))
        written = (int)sizeof(piece) - 1;
    buffer_append(buffer, piece, (size_t)written);
}

/* ------------------------------------------------------------------ */
/* Virtual paths                                                       */
/* ------------------------------------------------------------------ */

/* Applies one FTP argument to a virtual base path, lexically. ".." above
 * the share root is clamped. out receives the normalized virtual path. */
static void virtual_join(const char *base, const char *arg, char *out, size_t out_size)
{
    size_t used = 0;
    if (arg && *arg == '/') {
        out[0] = '\0';
    } else {
        snprintf(out, out_size, "%s", base);
        used = strlen(out);
    }
    if (!arg)
        return;
    const char *cursor = arg;
    while (*cursor) {
        while (*cursor == '/')
            ++cursor;
        if (!*cursor)
            break;
        const char *slash = strchr(cursor, '/');
        size_t part = slash ? (size_t)(slash - cursor) : strlen(cursor);
        if (part == 1 && cursor[0] == '.') {
            cursor += part;
            continue;
        }
        if (part == 2 && cursor[0] == '.' && cursor[1] == '.') {
            if (used > 1) {
                char *last = strrchr(out, '/');
                if (last)
                    used = (size_t)(last - out);
                out[used] = '\0';
            }
            cursor += part;
            continue;
        }
        if (used + part + 2 > out_size) {
            /* Does not fit: skip the rest; the resolve step fails on the
             * truncated path. */
            return;
        }
        out[used++] = '/';
        memcpy(out + used, cursor, part);
        used += part;
        out[used] = '\0';
        cursor += part;
    }
    if (used == 0) {
        /* Only "/" (the share root) is left: joining the root with "/" or
         * ".." above it must stay at the root, not become an empty path. */
        snprintf(out, out_size, "/");
    }
}

/* ------------------------------------------------------------------ */
/* Listings                                                            */
/* ------------------------------------------------------------------ */

static void permission_string(mode_t mode, char *out)
{
    out[0] = S_ISDIR(mode) ? 'd' : (S_ISLNK(mode) ? 'l' : '-');
    out[1] = mode & S_IRUSR ? 'r' : '-';
    out[2] = mode & S_IWUSR ? 'w' : '-';
    out[3] = mode & S_IXUSR ? 'x' : '-';
    out[4] = mode & S_IRGRP ? 'r' : '-';
    out[5] = mode & S_IWGRP ? 'w' : '-';
    out[6] = mode & S_IXGRP ? 'x' : '-';
    out[7] = mode & S_IROTH ? 'r' : '-';
    out[8] = mode & S_IWOTH ? 'w' : '-';
    out[9] = mode & S_IXOTH ? 'x' : '-';
    out[10] = '\0';
}

static void append_list_line(text_buffer *out, const char *name, const struct stat *info,
                             time_t now)
{
    char perms[11];
    permission_string(info->st_mode, perms);
    char date[32];
    struct tm broken;
    if (localtime_r(&info->st_mtime, &broken) &&
            difftime(info->st_mtime, now) < 6 * 30 * 86400 &&
            difftime(now, info->st_mtime) < 86400) {
        strftime(date, sizeof(date), "%b %e %H:%M", &broken);
    } else if (localtime_r(&info->st_mtime, &broken)) {
        strftime(date, sizeof(date), "%b %e  %Y", &broken);
    } else {
        snprintf(date, sizeof(date), "??? ?? ??:??");
    }
    buffer_printf(out, "%s  1 %s %s %10lld %s %s\r\n", perms, "root", "root",
                  (long long)info->st_size, date, name);
}

static void append_mlsd_line(text_buffer *out, const char *name, const struct stat *info)
{
    char modified[24];
    struct tm broken;
    if (gmtime_r(&info->st_mtime, &broken))
        strftime(modified, sizeof(modified), "%Y%m%d%H%M%S", &broken);
    else
        snprintf(modified, sizeof(modified), "19700101000000");
    if (S_ISDIR(info->st_mode))
        buffer_printf(out, "type=dir;modify=%s; %s\r\n", modified, name);
    else
        buffer_printf(out, "type=file;size=%lld;modify=%s; %s\r\n",
                      (long long)info->st_size, modified, name);
}

/* Builds a directory listing. kind: 0 = LIST (unix), 1 = NLST, 2 = MLSD. */
static bool build_listing(const char *full_path, int kind, text_buffer *out)
{
    DIR *directory = opendir(full_path);
    if (!directory)
        return false;
    time_t now = time(NULL);
    struct dirent *item;
    while ((item = readdir(directory)) != NULL) {
        if (strcmp(item->d_name, ".") == 0 || strcmp(item->d_name, "..") == 0)
            continue;
        char child[PATH_MAX];
        if (snprintf(child, sizeof(child), "%s/%s", full_path, item->d_name)
                >= (int)sizeof(child))
            continue;
        struct stat info;
        if (stat(child, &info) != 0)
            continue;
        switch (kind) {
        case 1:
            buffer_append(out, item->d_name, strlen(item->d_name));
            buffer_append(out, "\r\n", 2);
            break;
        case 2:
            append_mlsd_line(out, item->d_name, &info);
            break;
        default:
            append_list_line(out, item->d_name, &info, now);
        }
        if (out->failed)
            break;
    }
    closedir(directory);
    return !out->failed;
}

/* ------------------------------------------------------------------ */
/* Data connections                                                    */
/* ------------------------------------------------------------------ */

static void close_data(ftp_session *session)
{
    if (session->data_listen_fd >= 0) {
        close(session->data_listen_fd);
        session->data_listen_fd = -1;
    }
    session->active_mode = false;
}

static int open_data(ftp_session *session)
{
    if (session->data_listen_fd >= 0) {
        struct pollfd poll_fd = {.fd = session->data_listen_fd, .events = POLLIN, .revents = 0};
        int ready = poll(&poll_fd, 1, FTP_DATA_TIMEOUT_SEC * 1000);
        int fd = ready > 0 ? accept(session->data_listen_fd, NULL, NULL) : -1;
        close_data(session);
        return fd;
    }
    if (session->active_mode) {
        int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
        if (fd < 0)
            return -1;
        int flags = fcntl(fd, F_GETFL, 0);
        fcntl(fd, F_SETFL, flags | O_NONBLOCK);
        int result = connect(fd, (struct sockaddr *)&session->active_addr,
                             sizeof(session->active_addr));
        if (result < 0 && errno != EINPROGRESS) {
            close(fd);
            return -1;
        }
        if (result < 0) {
            struct pollfd poll_fd = {.fd = fd, .events = POLLOUT, .revents = 0};
            int ready = poll(&poll_fd, 1, FTP_DATA_TIMEOUT_SEC * 1000);
            int socket_error = 0;
            socklen_t length = sizeof(socket_error);
            getsockopt(fd, SOL_SOCKET, SO_ERROR, &socket_error, &length);
            if (ready <= 0 || socket_error) {
                close(fd);
                return -1;
            }
        }
        fcntl(fd, F_SETFL, flags);
        session->active_mode = false;
        return fd;
    }
    return -1;
}

/* ------------------------------------------------------------------ */
/* Commands                                                            */
/* ------------------------------------------------------------------ */

static bool require_login(ftp_session *session)
{
    if (session->logged_in)
        return true;
    reply(session, "530 Please log in with a username and password.");
    return false;
}

/* Resolves the command argument against the session cwd. Returns false and
 * answers 550 when the path is invalid or escapes the share. */
static bool resolve_command_path(ftp_session *session, const char *arg, char *vpath,
                                 size_t vpath_size, char *full, size_t full_size)
{
    virtual_join(session->cwd, arg, vpath, vpath_size);
    if (!vpath[0]) {
        reply(session, "550 Invalid path.");
        return false;
    }
    if (!pathutil_resolve(session->root, vpath, full, full_size)) {
        reply(session, "550 Path outside the share.");
        return false;
    }
    return true;
}

/* Strips LIST-style option flags ("-la /dir") and returns the path or NULL. */
static const char *skip_options(const char *arg)
{
    while (arg) {
        while (*arg == ' ' || *arg == '\t')
            ++arg;
        if (!*arg)
            return NULL;
        const char *space = strpbrk(arg, " \t");
        size_t length = space ? (size_t)(space - arg) : strlen(arg);
        if (*arg != '-' || length == 1)
            return arg;
        arg = space ? space + 1 : arg + length;
    }
    return NULL;
}

static void command_list(ftp_session *session, const char *arg, int kind, const char *success)
{
    if (!require_login(session))
        return;
    const char *path = skip_options(arg);
    char vpath[PATH_MAX];
    char full[PATH_MAX];
    /* LIST/NLST without an argument lists the current directory (the Windows
     * shell relies on this: it sends CWD first, then a bare LIST). */
    if (!path || !*path)
        path = session->cwd;
    if (!resolve_command_path(session, path, vpath, sizeof(vpath), full,
                              sizeof(full)))
        return;
    struct stat info;
    if (stat(full, &info) != 0 || !S_ISDIR(info.st_mode)) {
        reply(session, "550 Not a directory.");
        return;
    }

    text_buffer listing = {0};
    bool ok = build_listing(full, kind, &listing);
    int data_fd = open_data(session);
    if (data_fd < 0) {
        free(listing.data);
        reply(session, "425 Can't open data connection. Use PASV first.");
        return;
    }
    set_timeouts(data_fd, FTP_DATA_TIMEOUT_SEC);
    reply(session, "150 Here comes the directory listing.");
    if (ok && listing.data)
        send_all(data_fd, listing.data, listing.length);
    free(listing.data);
    close(data_fd);
    close_data(session);
    reply(session, "%s", success);
}

static void command_retr(ftp_session *session, const char *arg)
{
    if (!require_login(session))
        return;
    char vpath[PATH_MAX];
    char full[PATH_MAX];
    if (!resolve_command_path(session, arg, vpath, sizeof(vpath), full, sizeof(full)))
        return;
    struct stat info;
    if (stat(full, &info) != 0 || !S_ISREG(info.st_mode)) {
        reply(session, "550 Failed to open file.");
        return;
    }
    int data_fd = open_data(session);
    if (data_fd < 0) {
        reply(session, "425 Can't open data connection.");
        return;
    }
    set_timeouts(data_fd, FTP_DATA_TIMEOUT_SEC);
    int file = open(full, O_RDONLY | O_CLOEXEC);
    if (file < 0) {
        close(data_fd);
        close_data(session);
        reply(session, "550 Failed to open file.");
        return;
    }
    reply(session, "150 Opening BINARY mode data connection.");

    char *chunk = malloc(FTP_COPY_SIZE);
    bool complete = chunk != NULL;
    if (chunk) {
        for (;;) {
            ssize_t got = read(file, chunk, FTP_COPY_SIZE);
            if (got < 0) {
                if (errno == EINTR)
                    continue;
                complete = false;
                break;
            }
            if (got == 0)
                break;
            if (send_all(data_fd, chunk, (size_t)got) < 0) {
                complete = false;
                break;
            }
            transfer_stats_add_download((uint64_t)got);
        }
        free(chunk);
    }
    close(file);
    close(data_fd);
    close_data(session);
    reply(session, complete ? "226 Transfer Complete." : "426 Connection closed; "
                    "transfer aborted.");
}

static void command_stor(ftp_session *session, const char *arg)
{
    if (!require_login(session))
        return;
    char vpath[PATH_MAX];
    char full[PATH_MAX];
    if (!resolve_command_path(session, arg, vpath, sizeof(vpath), full, sizeof(full)))
        return;
    struct stat info;
    if (stat(full, &info) == 0 && S_ISDIR(info.st_mode)) {
        reply(session, "550 That name is a directory.");
        return;
    }
    char part_path[PATH_MAX + 8];
    if (snprintf(part_path, sizeof(part_path), "%s.part", full) >= (int)sizeof(part_path)) {
        reply(session, "550 Path too long.");
        return;
    }
    int data_fd = open_data(session);
    if (data_fd < 0) {
        reply(session, "425 Can't open data connection.");
        return;
    }
    set_timeouts(data_fd, FTP_DATA_TIMEOUT_SEC);
    int file = open(part_path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (file < 0) {
        close(data_fd);
        close_data(session);
        reply(session, "550 Failed to open file.");
        return;
    }
    reply(session, "150 Opening BINARY mode data connection.");

    char *chunk = malloc(FTP_COPY_SIZE);
    bool complete = chunk != NULL;
    if (chunk) {
        for (;;) {
            ssize_t got = recv(data_fd, chunk, FTP_COPY_SIZE, 0);
            if (got < 0) {
                if (errno == EINTR)
                    continue;
                complete = false;
                break;
            }
            if (got == 0)
                break;
            ssize_t written = write(file, chunk, (size_t)got);
            if (written != got) {
                complete = false;
                break;
            }
            transfer_stats_add_upload((uint64_t)written);
        }
        free(chunk);
    }
    close(file);
    close(data_fd);
    close_data(session);

    if (!complete) {
        unlink(part_path);
        reply(session, "426 Connection closed; transfer aborted.");
        return;
    }
    if (rename(part_path, full) != 0) {
        unlink(part_path);
        reply(session, "550 Cannot finish the upload.");
        return;
    }
    reply(session, "226 Transfer Complete.");
}

static void command_pasv(ftp_session *session)
{
    if (!require_login(session))
        return;
    close_data(session);
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        reply(session, "425 Can't open data connection.");
        return;
    }
    int yes = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
    struct sockaddr_in address = {0};
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_ANY);
    address.sin_port = 0;
    if (bind(fd, (struct sockaddr *)&address, sizeof(address)) != 0 || listen(fd, 1) != 0) {
        close(fd);
        reply(session, "425 Can't open data connection.");
        return;
    }
    socklen_t length = sizeof(address);
    if (getsockname(fd, (struct sockaddr *)&address, &length) != 0) {
        close(fd);
        reply(session, "425 Can't open data connection.");
        return;
    }
    unsigned short port = ntohs(address.sin_port);

    /* Report the address the client actually connected to. */
    struct sockaddr_in local = {0};
    length = sizeof(local);
    unsigned char host[4] = {127, 0, 0, 1};
    if (getsockname(session->control_fd, (struct sockaddr *)&local, &length) == 0 &&
        local.sin_family == AF_INET)
        memcpy(host, &local.sin_addr.s_addr, 4);

    session->data_listen_fd = fd;
    reply(session, "227 Entering Passive Mode (%u,%u,%u,%u,%u,%u).",
          host[0], host[1], host[2], host[3], port >> 8, port & 0xFF);
}

static void command_port(ftp_session *session, const char *arg)
{
    if (!require_login(session))
        return;
    unsigned int numbers[6] = {0};
    int parsed = sscanf(arg, "%u,%u,%u,%u,%u,%u", &numbers[0], &numbers[1], &numbers[2],
                        &numbers[3], &numbers[4], &numbers[5]);
    bool valid = parsed == 6;
    for (int i = 0; valid && i < 6; ++i)
        valid = numbers[i] <= 255;
    if (!valid) {
        reply(session, "501 Syntax error in PORT argument.");
        return;
    }
    close_data(session);
    struct sockaddr_in address = {0};
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl((numbers[0] << 24) | (numbers[1] << 16) |
                                    (numbers[2] << 8) | numbers[3]);
    address.sin_port = htons((unsigned short)((numbers[4] << 8) | numbers[5]));
    session->active_addr = address;
    session->active_mode = true;
    reply(session, "200 PORT command successful.");
}

static void command_cwd(ftp_session *session, const char *arg)
{
    if (!require_login(session))
        return;
    char vpath[PATH_MAX];
    char full[PATH_MAX];
    virtual_join(session->cwd, arg, vpath, sizeof(vpath));
    if (!vpath[0])
        snprintf(vpath, sizeof(vpath), "/");
    if (!pathutil_resolve(session->root, vpath, full, sizeof(full))) {
        reply(session, "550 Path outside the share.");
        return;
    }
    struct stat info;
    if (stat(full, &info) != 0 || !S_ISDIR(info.st_mode)) {
        reply(session, "550 Failed to change directory.");
        return;
    }
    snprintf(session->cwd, sizeof(session->cwd), "%s", vpath);
    reply(session, "250 Directory changed to %s.", session->cwd);
}

static void command_pwd(ftp_session *session)
{
    if (!require_login(session))
        return;
    reply(session, "257 \"%s\"", session->cwd);
}

static void command_cdup(ftp_session *session)
{
    if (!require_login(session))
        return;
    char vpath[PATH_MAX];
    virtual_join(session->cwd, "..", vpath, sizeof(vpath));
    if (!vpath[0])
        snprintf(vpath, sizeof(vpath), "/");
    snprintf(session->cwd, sizeof(session->cwd), "%s", vpath);
    reply(session, "250 Directory changed to %s.", session->cwd);
}

static void command_size(ftp_session *session, const char *arg)
{
    if (!require_login(session))
        return;
    char vpath[PATH_MAX];
    char full[PATH_MAX];
    if (!resolve_command_path(session, arg, vpath, sizeof(vpath), full, sizeof(full)))
        return;
    struct stat info;
    if (stat(full, &info) != 0 || !S_ISREG(info.st_mode)) {
        reply(session, "550 Could not get file size.");
        return;
    }
    reply(session, "213 %lld", (long long)info.st_size);
}

static void command_mdtm(ftp_session *session, const char *arg)
{
    if (!require_login(session))
        return;
    char vpath[PATH_MAX];
    char full[PATH_MAX];
    if (!resolve_command_path(session, arg, vpath, sizeof(vpath), full, sizeof(full)))
        return;
    struct stat info;
    if (stat(full, &info) != 0) {
        reply(session, "550 Could not get file modification date.");
        return;
    }
    char stamp[24];
    struct tm broken;
    if (gmtime_r(&info.st_mtime, &broken))
        strftime(stamp, sizeof(stamp), "%Y%m%d%H%M%S", &broken);
    else
        snprintf(stamp, sizeof(stamp), "19700101000000");
    reply(session, "213 %s", stamp);
}

static void command_dele(ftp_session *session, const char *arg)
{
    if (!require_login(session))
        return;
    char vpath[PATH_MAX];
    char full[PATH_MAX];
    if (!resolve_command_path(session, arg, vpath, sizeof(vpath), full, sizeof(full)))
        return;
    struct stat info;
    if (stat(full, &info) != 0 || !S_ISREG(info.st_mode)) {
        reply(session, "550 Deletion failed.");
        return;
    }
    if (unlink(full) != 0) {
        reply(session, "550 Deletion failed: %s", strerror(errno));
        return;
    }
    reply(session, "250 Deleted.");
}

static void command_mkd(ftp_session *session, const char *arg)
{
    if (!require_login(session))
        return;
    char vpath[PATH_MAX];
    char full[PATH_MAX];
    if (!resolve_command_path(session, arg, vpath, sizeof(vpath), full, sizeof(full)))
        return;
    if (mkdir(full, 0755) != 0) {
        reply(session, "550 Creation failed: %s", strerror(errno));
        return;
    }
    reply(session, "257 \"%s\" Directory created.", vpath);
}

static void command_rmd(ftp_session *session, const char *arg)
{
    if (!require_login(session))
        return;
    char vpath[PATH_MAX];
    char full[PATH_MAX];
    if (!resolve_command_path(session, arg, vpath, sizeof(vpath), full, sizeof(full)))
        return;
    struct stat info;
    if (stat(full, &info) != 0 || !S_ISDIR(info.st_mode)) {
        reply(session, "550 Removal failed.");
        return;
    }
    if (rmdir(full) != 0) {
        reply(session, "550 Removal failed: %s", strerror(errno));
        return;
    }
    reply(session, "250 Directory removed.");
}

static void command_rnfr(ftp_session *session, const char *arg)
{
    if (!require_login(session))
        return;
    char vpath[PATH_MAX];
    char full[PATH_MAX];
    if (!resolve_command_path(session, arg, vpath, sizeof(vpath), full, sizeof(full)))
        return;
    struct stat info;
    if (stat(full, &info) != 0) {
        reply(session, "550 Could not find the object.");
        return;
    }
    session->rename_pending = true;
    snprintf(session->pending_rename, sizeof(session->pending_rename), "%s", full);
    reply(session, "350 Ready for destination name.");
}

static void command_rnto(ftp_session *session, const char *arg)
{
    if (!require_login(session))
        return;
    if (!session->rename_pending) {
        reply(session, "503 Bad sequence of commands.");
        return;
    }
    char vpath[PATH_MAX];
    char full[PATH_MAX];
    if (!resolve_command_path(session, arg, vpath, sizeof(vpath), full, sizeof(full))) {
        session->rename_pending = false;
        return;
    }
    if (rename(session->pending_rename, full) != 0) {
        session->rename_pending = false;
        reply(session, "550 Rename failed: %s", strerror(errno));
        return;
    }
    session->rename_pending = false;
    reply(session, "250 Rename successful.");
}

/* ------------------------------------------------------------------ */
/* Session loop                                                        */
/* ------------------------------------------------------------------ */

static void run_session(int control_fd, const char *root)
{
    ftp_session session = {0};
    session.control_fd = control_fd;
    session.root = root;
    session.data_listen_fd = -1;
    snprintf(session.cwd, sizeof(session.cwd), "/");
    set_timeouts(control_fd, FTP_IDLE_TIMEOUT_SEC);

    reply(&session, "220 FiiO Disc Transmitter FTP server (ready)");

    char line[FTP_LINE_LIMIT + 1];
    size_t used = 0;
    for (;;) {
        /* Accumulate one command line. */
        bool have_line = false;
        while (used < FTP_LINE_LIMIT) {
            char byte;
            ssize_t got = recv(control_fd, &byte, 1, 0);
            if (got < 0) {
                if (errno == EINTR)
                    continue;
                goto cleanup;
            }
            if (got == 0)
                goto cleanup;
            if (byte == '\n') {
                line[used] = '\0';
                have_line = true;
                ++used;
                break;
            }
            if (byte != '\r')
                line[used++] = byte;
        }
        if (!have_line) {
            reply(&session, "500 Line too long.");
            used = 0;
            continue;
        }
        used = 0;
        if (!line[0])
            continue;

        char *space = strpbrk(line, " \t");
        char argument[FTP_LINE_LIMIT];
        char command[32];
        if (space) {
            size_t length = (size_t)(space - line);
            if (length >= sizeof(command))
                length = sizeof(command) - 1;
            memcpy(command, line, length);
            command[length] = '\0';
            const char *value = space;
            while (*value == ' ' || *value == '\t')
                ++value;
            snprintf(argument, sizeof(argument), "%s", value);
        } else {
            snprintf(command, sizeof(command), "%.31s", line);
            argument[0] = '\0';
        }
        for (size_t i = 0; command[i]; ++i)
            command[i] = (char)toupper((unsigned char)command[i]);
#ifdef FTP_DEBUG_LOG
        fprintf(stderr, "FTP[%d] CMD %s [%s]\n", (int)(control_fd & 0xff), command, argument);
#endif

        if (strcmp(command, "USER") == 0) {
            if (session.logged_in) {
                reply(&session, "230 Already logged in.");
            } else {
                session.user_given = true;
                snprintf(session.user, sizeof(session.user), "%.63s", argument);
                reply(&session, "331 Password required for %s.",
                      session.user[0] ? session.user : "anonymous");
            }
        } else if (strcmp(command, "PASS") == 0) {
            if (session.logged_in || session.user_given) {
                /* Any username is fine; with an access password set it has
                 * to match the configured secret. */
                if (access_required() && strcmp(argument, access_secret()) != 0) {
                    explicit_bzero(argument, sizeof(argument));
                    reply(&session, "530 Login incorrect.");
                } else {
                    session.logged_in = true;
                    reply(&session, "230 Login successful.");
                }
            } else {
                reply(&session, "503 Send USER first.");
            }
        } else if (strcmp(command, "QUIT") == 0) {
            reply(&session, "221 Goodbye.");
            break;
        } else if (strcmp(command, "FEAT") == 0) {
            reply(&session,
                  "211-Extensions supported:\r\n"
                  " UTF8\r\n"
                  " MDTM\r\n"
                  " SIZE\r\n"
                  " MLSD\r\n"
                  " LIST\r\n"
                  " NLST\r\n"
                  " PASV\r\n"
                  " PORT\r\n"
                  "211 End");
        } else if (strcmp(command, "SYST") == 0) {
            reply(&session, "215 UNIX Type: L8");
        } else if (strcmp(command, "NOOP") == 0) {
            reply(&session, "200 NOOP ok.");
        } else if (strcmp(command, "TYPE") == 0) {
            if (argument[0] == 'A' || argument[0] == 'I' || argument[0] == 'L' ||
                argument[0] == 'N')
                reply(&session, "200 Switching to binary mode.");
            else
                reply(&session, "504 Unsupported type.");
        } else if (strcmp(command, "MODE") == 0 && strcasecmp(argument, "S") == 0) {
            reply(&session, "200 Switching to stream mode.");
        } else if (strcmp(command, "STRU") == 0 && strcasecmp(argument, "F") == 0) {
            reply(&session, "200 File structure accepted.");
        } else if (strcmp(command, "OPTS") == 0) {
            /* Windows sends "OPTS UTF8 ON" right after login; accept it so
             * clients keep their UTF-8 handling enabled. */
            if (strcasecmp(argument, "UTF8 ON") == 0 ||
                strcasecmp(argument, "UTF8 OFF") == 0)
                reply(&session, "200 OPTS reply.");
            else
                reply(&session, "502 Command not implemented.");
        } else if (strcmp(command, "PWD") == 0) {
            command_pwd(&session);
        } else if (strcmp(command, "CWD") == 0) {
            command_cwd(&session, argument);
        } else if (strcmp(command, "CDUP") == 0) {
            command_cdup(&session);
        } else if (strcmp(command, "LIST") == 0) {
            command_list(&session, argument, 0, "226 Directory send OK.");
        } else if (strcmp(command, "NLST") == 0) {
            command_list(&session, argument, 1, "226 Done.");
        } else if (strcmp(command, "MLSD") == 0) {
            command_list(&session, argument, 2, "226 Closing data connection.");
        } else if (strcmp(command, "RETR") == 0) {
            command_retr(&session, argument);
        } else if (strcmp(command, "STOR") == 0) {
            command_stor(&session, argument);
        } else if (strcmp(command, "SIZE") == 0) {
            command_size(&session, argument);
        } else if (strcmp(command, "MDTM") == 0) {
            command_mdtm(&session, argument);
        } else if (strcmp(command, "DELE") == 0) {
            command_dele(&session, argument);
        } else if (strcmp(command, "MKD") == 0) {
            command_mkd(&session, argument);
        } else if (strcmp(command, "RMD") == 0) {
            command_rmd(&session, argument);
        } else if (strcmp(command, "RNFR") == 0) {
            command_rnfr(&session, argument);
        } else if (strcmp(command, "RNTO") == 0) {
            command_rnto(&session, argument);
        } else if (strcmp(command, "PASV") == 0) {
            command_pasv(&session);
        } else if (strcmp(command, "PORT") == 0) {
            command_port(&session, argument);
        } else if (strcmp(command, "ABOR") == 0) {
            close_data(&session);
            reply(&session, "226 No transfer to abort.");
        } else {
            reply(&session, "500 Unrecognized command.");
        }
    }

cleanup:
    close_data(&session);
}

/* ------------------------------------------------------------------ */
/* Server lifecycle                                                    */
/* ------------------------------------------------------------------ */

typedef struct {
    struct ftp_server *server;
    int fd;
} ftp_worker_arg;

static void *worker_thread(void *argument)
{
    ftp_worker_arg *arg = (ftp_worker_arg *)argument;
    struct ftp_server *server = arg->server;
    run_session(arg->fd, server->root);
    close(arg->fd);
    free(arg);
    pthread_mutex_lock(&server->lock);
    --server->workers;
    pthread_mutex_unlock(&server->lock);
    return NULL;
}

static void *accept_thread(void *argument)
{
    struct ftp_server *server = (struct ftp_server *)argument;
    while (!server->stopping) {
        struct pollfd poll_fd = {.fd = server->listen_fd, .events = POLLIN, .revents = 0};
        int ready = poll(&poll_fd, 1, 400);
        if (ready <= 0)
            continue;
        int fd = accept(server->listen_fd, NULL, NULL);
        if (fd < 0) {
            if (errno == EINTR || errno == EAGAIN)
                continue;
            break;
        }
        pthread_mutex_lock(&server->lock);
        bool overloaded = server->workers >= FTP_MAX_WORKERS;
        if (!overloaded)
            ++server->workers;
        pthread_mutex_unlock(&server->lock);
        if (overloaded) {
            close(fd);
            continue;
        }
        ftp_worker_arg *arg = malloc(sizeof(*arg));
        if (!arg) {
            pthread_mutex_lock(&server->lock);
            --server->workers;
            pthread_mutex_unlock(&server->lock);
            close(fd);
            continue;
        }
        arg->server = server;
        arg->fd = fd;
        pthread_attr_t attributes;
        pthread_attr_init(&attributes);
        pthread_attr_setstacksize(&attributes, 256 * 1024);
        pthread_attr_setdetachstate(&attributes, PTHREAD_CREATE_DETACHED);
        pthread_t thread;
        if (pthread_create(&thread, &attributes, worker_thread, arg) != 0) {
            pthread_attr_destroy(&attributes);
            pthread_mutex_lock(&server->lock);
            --server->workers;
            pthread_mutex_unlock(&server->lock);
            free(arg);
            close(fd);
            continue;
        }
        pthread_attr_destroy(&attributes);
    }
    return NULL;
}

ftp_server *ftp_server_start(const char *root, int port, char *error, size_t error_size)
{
    if (error && error_size)
        error[0] = '\0';

    char root_real[PATH_MAX];
    if (!realpath(root, root_real)) {
        if (error && error_size)
            snprintf(error, error_size, "Share root %s is missing", root);
        return NULL;
    }

    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        if (error && error_size)
            snprintf(error, error_size, "socket: %s", strerror(errno));
        return NULL;
    }
    int yes = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));

    struct sockaddr_in address = {0};
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_ANY);
    address.sin_port = htons((unsigned short)port);
    if (bind(fd, (struct sockaddr *)&address, sizeof(address)) != 0) {
        if (error && error_size)
            snprintf(error, error_size, "port %d: %s", port, strerror(errno));
        close(fd);
        return NULL;
    }
    if (listen(fd, 4) != 0) {
        if (error && error_size)
            snprintf(error, error_size, "listen: %s", strerror(errno));
        close(fd);
        return NULL;
    }

    struct ftp_server *server = calloc(1, sizeof(*server));
    if (!server) {
        if (error && error_size)
            snprintf(error, error_size, "out of memory");
        close(fd);
        return NULL;
    }
    server->listen_fd = fd;
    snprintf(server->root, sizeof(server->root), "%s", root_real);
    pthread_mutex_init(&server->lock, NULL);

    if (pthread_create(&server->accept_thread, NULL, accept_thread, server) != 0) {
        if (error && error_size)
            snprintf(error, error_size, "thread: %s", strerror(errno));
        pthread_mutex_destroy(&server->lock);
        free(server);
        close(fd);
        return NULL;
    }
    return server;
}

void ftp_server_stop(ftp_server *server)
{
    if (!server)
        return;
    server->stopping = true;
    shutdown(server->listen_fd, SHUT_RDWR);
    pthread_join(server->accept_thread, NULL);
    close(server->listen_fd);
    pthread_mutex_destroy(&server->lock);
    free(server);
}