#ifdef __linux__
#include <signal.h>
#include <sys/wait.h>

/* One private request stream shared by HTTP and HTTPS. Never expose a separate
 * torrent control port. Closing the socket tells the child to checkpoint. */
static pthread_mutex_t torrent_lock = PTHREAD_MUTEX_INITIALIZER;
static int torrent_fd = -1;
static pid_t torrent_pid;
static char torrent_root[PATH_MAX];

static void torrent_close(void)
{
    if (torrent_fd < 0)
        return;
    close(torrent_fd);
    torrent_fd = -1;
    for (int i = 0; i < 40; ++i) {
        pid_t rc = waitpid(torrent_pid, NULL, WNOHANG);
        if (rc == torrent_pid || (rc < 0 && errno == ECHILD))
            return;
        usleep(50000);
    }
    kill(torrent_pid, SIGKILL);
    while (waitpid(torrent_pid, NULL, 0) < 0 && errno == EINTR) {}
}

static bool torrent_open(const char *root)
{
    if (torrent_fd >= 0)
        return strcmp(root, torrent_root) == 0;
    char exe[PATH_MAX];
    ssize_t n = readlink("/proc/self/exe", exe, sizeof(exe)-1);
    if (n <= 0)
        return false;
    exe[n] = 0;
    char *base = strrchr(exe, '/');
    if (!base || (size_t)(base-exe) + sizeof("/transfer") > sizeof(exe))
        return false;
    strcpy(base, "/transfer");
    int pair[2];
    if (access(exe, X_OK) || socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair))
        return false;
    long limit = sysconf(_SC_OPEN_MAX);
    int activity = power_activity_writer();
    pid_t pid = fork();
    if (!pid) {
        if (dup2(pair[1], STDIN_FILENO) < 0 || dup2(pair[1], STDOUT_FILENO) < 0)
            _exit(126);
        if (activity >= 0 && (dup2(activity, 3) < 0 || fcntl(3, F_SETFD, 0) < 0))
            _exit(126);
        for (int i = activity >= 0 ? 4 : 3; i < limit; ++i)
            close(i);
        execl(exe, exe, root, activity >= 0 ? "activity" : "", (char *)NULL);
        _exit(127);
    }
    close(pair[1]);
    if (pid < 0) {
        close(pair[0]);
        return false;
    }
    struct timeval timeout = {15, 0};
    setsockopt(pair[0], SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
    setsockopt(pair[0], SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));
    torrent_fd = pair[0];
    torrent_pid = pid;
    snprintf(torrent_root, sizeof(torrent_root), "%s", root);
    return true;
}

static bool torrent_exchange(char *buf, size_t length, size_t cap)
{
    buf[length++] = '\n';
    for (size_t pos = 0; pos < length;) {
        ssize_t n = send(torrent_fd, buf + pos, length - pos, MSG_NOSIGNAL);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        pos += (size_t)n;
    }
    for (size_t pos = 0; pos < cap;) {
        ssize_t n = recv(torrent_fd, buf + pos, cap - pos, 0);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        pos += (size_t)n;
        if (buf[pos-1] == '\n') {
            buf[pos-1] = 0;
            return true;
        }
    }
    return false;
}

static bool torrent_request(int fd, const char *root, long long length,
                            const char *body, size_t buffered)
{
    const size_t cap = 4 * 1024 * 1024;
    if (length <= 0 || length >= (long long)cap) {
        send_simple_conn(fd, 400, "Bad Request", "Invalid request.", false);
        return false;
    }
    char *buf = malloc(cap);
    if (buf) {
        size_t used = buffered < (size_t)length ? buffered : (size_t)length;
        memcpy(buf, body, used);
        while (used < (size_t)length) {
            ssize_t n = host_recv(fd, buf + used, (size_t)length - used, 0);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) break;
            used += (size_t)n;
        }
        bool ok = false;
        if (used == (size_t)length && !memchr(buf, '\n', used)) {
            pthread_mutex_lock(&torrent_lock);
            if (torrent_open(root)) {
                ok = torrent_exchange(buf, used, cap);
                if (!ok) torrent_close();
            }
            pthread_mutex_unlock(&torrent_lock);
        }
        if (ok) send_json_buf(fd, 200, "OK", buf, false, false);
        free(buf);
        if (ok) return false;
    }
    send_simple_conn(fd, 503, "Unavailable", "Torrent service unavailable.", false);
    return false;
}
#endif
