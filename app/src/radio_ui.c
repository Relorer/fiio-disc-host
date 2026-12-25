#include "radio_ui.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define RADIO_TIMEOUT_MS 65000
#define RADIO_STOP_MS 5000

static char connected[18];
static bool busy;
static bool stopping;
static pid_t child_pid;
static int channel = -1;
static uint32_t operation_at;
static char line[768];
static size_t line_length;
static bool oversized_line;

static uint32_t now_ms(void)
{
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (uint32_t)((uint64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000);
}

static void set_busy(bool active)
{
    busy = active;
    operation_at = now_ms();
}

static void stop_radio(void)
{
    if (!child_pid || stopping)
        return;
    kill(child_pid, SIGTERM);
    stopping = true;
    set_busy(true);
}

static bool launch_radio(void)
{
    char script[PATH_MAX];
    const char filename[] = "disc-demo.sh";
    ssize_t length = readlink("/proc/self/exe", script, sizeof(script) - 1);
    if (length < 0 || (size_t)length == sizeof(script) - 1)
        return false;
    script[length] = '\0';
    char *basename = strrchr(script, '/');
    if (!basename || (size_t)(basename + 1 - script) + sizeof(filename) > sizeof(script))
        return false;
    memcpy(basename + 1, filename, sizeof(filename));
    if (access(script, R_OK) < 0)
        return false;

    int sockets[2];
    if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sockets) < 0)
        return false;
    if (fcntl(sockets[0], F_SETFL, O_NONBLOCK) < 0) {
        close(sockets[0]);
        close(sockets[1]);
        return false;
    }
    pid_t pid = fork();
    if (pid == 0) {
        if (setpgid(0, 0) < 0 || dup2(sockets[1], STDIN_FILENO) < 0 ||
            dup2(sockets[1], STDOUT_FILENO) < 0)
            _exit(127);
        execl("/bin/sh", "sh", script, "wifi", (char *)NULL);
        _exit(127);
    }
    close(sockets[1]);
    if (pid < 0) {
        close(sockets[0]);
        return false;
    }
    setpgid(pid, pid);
    child_pid = pid;
    channel = sockets[0];
    stopping = false;
    line_length = 0;
    oversized_line = false;
    return true;
}

static bool helper_ready(void)
{
    return access("/usr/data/wpa_supplicant.conf", R_OK) == 0;
}

void radio_ui_restore_wifi(void)
{
    if (child_pid || !helper_ready())
        return;
    launch_radio();
}

/* Home-screen Wi-Fi row: try again while nothing is linked. A healthy
 * (linked) helper is left alone. */
void radio_ui_retry(void)
{
    if (child_pid && (stopping || connected[0]))
        return;
    if (child_pid)
        stop_radio();
    if (!helper_ready())
        return;
    launch_radio();
}

static void handle_line(void)
{
    char *payload = strchr(line, '\t');
    if (!payload || stopping)
        return;
    *payload++ = '\0';
    if (strcmp(line, "READY") == 0 || strcmp(line, "DONE") == 0)
        set_busy(false);
    else if (strcmp(line, "LINK") == 0)
        snprintf(connected, sizeof(connected), "%s", payload);
}

static void read_channel(void)
{
    char buffer[1024];
    ssize_t length;
    while ((length = recv(channel, buffer, sizeof(buffer), 0)) > 0) {
        for (ssize_t index = 0; index < length; ++index) {
            if (buffer[index] == '\n') {
                line[line_length] = '\0';
                if (!oversized_line)
                    handle_line();
                line_length = 0;
                oversized_line = false;
            } else if (line_length < sizeof(line) - 1) {
                line[line_length++] = buffer[index];
            } else {
                oversized_line = true;
            }
        }
    }
}

void radio_ui_poll(void)
{
    if (!child_pid)
        return;
    read_channel();
    uint32_t elapsed = now_ms() - operation_at;
    if (stopping && elapsed >= RADIO_STOP_MS) {
        kill(-child_pid, SIGKILL);
    } else if (!stopping && busy && elapsed >= RADIO_TIMEOUT_MS) {
        stop_radio();
    }

    pid_t finished = waitpid(child_pid, NULL, WNOHANG);
    if (!finished || (finished < 0 && errno == EINTR))
        return;
    read_channel();
    close(channel);
    channel = -1;
    child_pid = 0;
    connected[0] = '\0';
    busy = false;
}

int radio_ui_fd(void)
{
    return channel;
}

uint32_t radio_ui_next_timeout_ms(void)
{
    if (!child_pid)
        return UINT32_MAX;
    uint32_t elapsed = now_ms() - operation_at;
    if (stopping)
        return elapsed >= RADIO_STOP_MS ? 0 : (RADIO_STOP_MS - elapsed);
    if (busy)
        return elapsed >= RADIO_TIMEOUT_MS ? 0 : (RADIO_TIMEOUT_MS - elapsed);
    return UINT32_MAX;
}

int radio_ui_mode(void)
{
    if (!child_pid || stopping)
        return 0;
    return 1;
}

bool radio_ui_linked(void)
{
    return child_pid != 0 && !stopping && connected[0] != '\0';
}

bool radio_ui_connecting(void)
{
    return child_pid && !stopping && busy && !connected[0];
}

void radio_ui_close(void)
{
    stop_radio();
    while (child_pid) {
        radio_ui_poll();
        usleep(10000);
    }
}
