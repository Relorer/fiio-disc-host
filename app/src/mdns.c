/* Minimal mDNS responder (RFC 6762 subset): advertises the HTTP service so
 * the player appears on the LAN as "FiiO Host" (fiio-host.local)
 * in Bonjour-aware apps and OS service browsers.
 *
 * Scope kept small on purpose: answer PTR/SRV/TXT/A/ANY queries for our own
 * names, re-announce when the address changes, ignore everything else. */
#include "thread_label.h"
#include "mdns.h"

#ifdef _WIN32
/* The Windows preview has no multicast sockets; the responder is a no-op. */
void mdns_start(mdns_get_addr_fn get_addr, mdns_get_port_fn get_port)
{
    (void)get_addr;
    (void)get_port;
}

void mdns_stop(void)
{
}

void mdns_set_enabled(bool enabled)
{
    (void)enabled;
}

void mdns_announce(void)
{
}

#else /* !_WIN32 */

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <net/if.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#define MDNS_GROUP "224.0.0.251"
#define MDNS_PORT 5353
#define MDNS_TTL 4500

static const char HOST_NAME[] = "fiio-host";
static const char INSTANCE_NAME[] = "FiiO Host";
static const char SERVICE_NAME[] = "_http._tcp.local";

/* ------------------------------------------------------------------ */
/* Growable output buffer                                              */
/* ------------------------------------------------------------------ */

struct obuf {
    unsigned char *data;
    size_t length;
    size_t capacity;
    bool failed;
};

static void obuf_reserve(struct obuf *buffer, size_t extra)
{
    if (buffer->failed || buffer->length + extra <= buffer->capacity)
        return;
    size_t capacity = buffer->capacity ? buffer->capacity : 512;
    while (capacity < buffer->length + extra)
        capacity *= 2;
    unsigned char *grown = realloc(buffer->data, capacity);
    if (!grown) {
        buffer->failed = true;
        return;
    }
    buffer->data = grown;
    buffer->capacity = capacity;
}

static void obuf_bytes(struct obuf *buffer, const void *data, size_t length)
{
    obuf_reserve(buffer, length);
    if (buffer->failed)
        return;
    memcpy(buffer->data + buffer->length, data, length);
    buffer->length += length;
}

static void obuf_u16(struct obuf *buffer, unsigned value)
{
    unsigned char bytes[2] = {(unsigned char)(value >> 8), (unsigned char)value};
    obuf_bytes(buffer, bytes, sizeof(bytes));
}

static void obuf_u32(struct obuf *buffer, unsigned value)
{
    unsigned char bytes[4] = {(unsigned char)(value >> 24), (unsigned char)(value >> 16),
                              (unsigned char)(value >> 8), (unsigned char)value};
    obuf_bytes(buffer, bytes, sizeof(bytes));
}

/* Appends a dotted name as DNS labels (uncompressed). */
static void obuf_name(struct obuf *buffer, const char *dotted)
{
    const char *cursor = dotted;
    while (*cursor) {
        const char *dot = strchr(cursor, '.');
        size_t label = dot ? (size_t)(dot - cursor) : strlen(cursor);
        if (label > 63)
            label = 63;
        obuf_bytes(buffer, &label, 1);
        obuf_bytes(buffer, cursor, label);
        cursor += label;
        if (*cursor == '.')
            ++cursor;
    }
    obuf_bytes(buffer, "", 1);
}

static void obuf_record(struct obuf *buffer, const char *name, unsigned type,
                        const unsigned char *rdata, size_t rdata_length)
{
    obuf_name(buffer, name);
    obuf_u16(buffer, type);
    obuf_u16(buffer, 0x8001); /* cache-flush + IN */
    obuf_u32(buffer, MDNS_TTL);
    obuf_u16(buffer, (unsigned)rdata_length);
    obuf_bytes(buffer, rdata, rdata_length);
}

/* ------------------------------------------------------------------ */
/* Query parsing                                                       */
/* ------------------------------------------------------------------ */

/* Reads one (uncompressed) question name; returns the new offset or 0. */
static size_t read_question_name(const unsigned char *message, size_t length, size_t offset,
                                 char *name, size_t name_size)
{
    size_t used = 0;
    name[0] = '\0';
    for (;;) {
        if (offset >= length)
            return 0;
        unsigned char label = message[offset];
        if ((label & 0xC0) != 0)
            return offset + 2; /* compressed pointer: skip past it */
        ++offset;
        if (label == 0)
            break;
        if (offset + label > length)
            return 0;
        if (used) {
            if (used + 1 >= name_size)
                return 0;
            name[used++] = '.';
        }
        if (used + label >= name_size)
            return 0;
        memcpy(name + used, message + offset, label);
        used += label;
        name[used] = '\0';
        offset += label;
    }
    return offset;
}

/* ------------------------------------------------------------------ */
/* Responder                                                           */
/* ------------------------------------------------------------------ */

static struct {
    int socket_fd;
    int wake_pipe[2];
    pthread_t thread;
    volatile bool running;
    volatile bool announce_requested;
    mdns_get_addr_fn get_addr;
    mdns_get_port_fn get_port;
} responder = {.socket_fd = -1, .wake_pipe = {-1, -1}};

static void full_instance_name(char *out, size_t out_size)
{
    snprintf(out, out_size, "%s.%s", INSTANCE_NAME, SERVICE_NAME);
}

static void full_host_name(char *out, size_t out_size)
{
    snprintf(out, out_size, "%s.local", HOST_NAME);
}

/* Records for our service; returns the record count (for the header). */
static unsigned build_answers(struct obuf *answers, const char *ip)
{
    char instance[160];
    char host[64];
    full_instance_name(instance, sizeof(instance));
    full_host_name(host, sizeof(host));

    struct obuf ptr = {0};
    obuf_name(&ptr, instance);
    obuf_record(answers, SERVICE_NAME, 12, ptr.data, ptr.length);
    free(ptr.data);

    struct obuf srv = {0};
    obuf_u16(&srv, 0);
    obuf_u16(&srv, 0);
    obuf_u16(&srv, (unsigned)responder.get_port());
    obuf_name(&srv, host);
    obuf_record(answers, instance, 33, srv.data, srv.length);
    free(srv.data);

    struct obuf txt = {0};
    static const char path[] = "path=/";
    unsigned char length_byte = (unsigned char)(sizeof(path) - 1);
    obuf_bytes(&txt, &length_byte, 1);
    obuf_bytes(&txt, path, sizeof(path) - 1);
    obuf_record(answers, instance, 16, txt.data, txt.length);
    free(txt.data);

    unsigned count = 3;
    if (ip && ip[0]) {
        unsigned char packed[4];
        if (inet_pton(AF_INET, ip, packed) == 1) {
            obuf_record(answers, host, 1, packed, sizeof(packed));
            ++count;
        }
    }
    return count;
}

static void patch_ancount(struct obuf *message, unsigned count)
{
    if (!message->data || message->length < 8)
        return;
    message->data[6] = (unsigned char)(count >> 8);
    message->data[7] = (unsigned char)count;
}

static void send_message(int socket_fd, const struct sockaddr_in *destination,
                         struct obuf *message)
{
    if (message->failed) {
        free(message->data);
        return;
    }
    sendto(socket_fd, message->data, message->length, 0,
           (const struct sockaddr *)destination, sizeof(*destination));
    free(message->data);
}

/* One response for a single question; echoes the question back. */
static void send_response(int socket_fd, const struct sockaddr_in *source,
                          const char *question_name, unsigned question_type,
                          const char *ip)
{
    struct obuf message = {0};
    obuf_u16(&message, 0);         /* id: queries use 0, echo 0 back */
    obuf_u16(&message, 0x8400);    /* response, authoritative */
    obuf_u16(&message, 1);         /* qdcount */
    obuf_u16(&message, 0);         /* ancount: patched below */
    obuf_u16(&message, 0);         /* nscount */
    obuf_u16(&message, 0);         /* arcount */
    obuf_name(&message, question_name);
    obuf_u16(&message, question_type);
    obuf_u16(&message, 1);         /* qclass IN */

    struct obuf answers = {0};
    unsigned count = build_answers(&answers, ip);
    obuf_bytes(&message, answers.data, answers.length);
    free(answers.data);
    patch_ancount(&message, count);
    send_message(socket_fd, source, &message);
}

/* Unsolicited announcement with cache-flush records. */
static void send_announcement(int socket_fd, const char *ip)
{
    struct sockaddr_in group;
    memset(&group, 0, sizeof(group));
    group.sin_family = AF_INET;
    group.sin_port = htons(MDNS_PORT);
    inet_pton(AF_INET, MDNS_GROUP, &group.sin_addr);

    struct obuf message = {0};
    obuf_u16(&message, 0);
    obuf_u16(&message, 0x8400);
    obuf_u16(&message, 1);
    obuf_u16(&message, 0);
    obuf_u16(&message, 0);
    obuf_u16(&message, 0);
    obuf_name(&message, SERVICE_NAME);
    obuf_u16(&message, 12); /* PTR */
    obuf_u16(&message, 1);  /* IN */

    struct obuf answers = {0};
    unsigned count = build_answers(&answers, ip);
    obuf_bytes(&message, answers.data, answers.length);
    free(answers.data);
    patch_ancount(&message, count);
    send_message(socket_fd, &group, &message);
}

/* True when the query targets one of our names with a type we answer. */
static bool answers_question(const char *question_name, unsigned question_type)
{
    if (question_type != 12 && question_type != 1 && question_type != 16 &&
        question_type != 33 && question_type != 255)
        return false;
    char instance[160];
    char host[64];
    full_instance_name(instance, sizeof(instance));
    full_host_name(host, sizeof(host));
    return strcasecmp(question_name, SERVICE_NAME) == 0 ||
           strcasecmp(question_name, instance) == 0 ||
           strcasecmp(question_name, host) == 0;
}

static void *mdns_thread(void *unused)
{
    thread_label("mdns");
    (void)unused;
    char ip[48] = {0};
    char iface[16] = {0};
    bool had_ip = responder.get_addr(ip, sizeof(ip), iface, sizeof(iface));

    send_announcement(responder.socket_fd, had_ip ? ip : NULL);
    usleep(200 * 1000);
    send_announcement(responder.socket_fd, had_ip ? ip : NULL);

    unsigned char buffer[1500];
    time_t last_refresh = time(NULL);
    while (responder.running) {
        /* Wait on the multicast socket and the shutdown pipe so stop() returns
         * immediately without burning CPU on a 250 ms timer. When already
         * linked, refresh the IP every 30 s; while waiting for an address,
         * check every 5 s so a Wi-Fi connect re-announces promptly. */
        int poll_timeout_ms = had_ip ? 30000 : 5000;
        struct pollfd fds[2];
        nfds_t nfds = 0;
        fds[nfds].fd = responder.socket_fd;
        fds[nfds].events = POLLIN;
        fds[nfds].revents = 0;
        ++nfds;
        int wake_idx = -1;
        if (responder.wake_pipe[0] >= 0) {
            wake_idx = (int)nfds;
            fds[nfds].fd = responder.wake_pipe[0];
            fds[nfds].events = POLLIN;
            fds[nfds].revents = 0;
            ++nfds;
        }
        int ready = poll(fds, nfds, poll_timeout_ms);
        if (ready < 0) {
            if (errno != EINTR) usleep(250000);
            continue;
        }
        if (wake_idx >= 0 && fds[wake_idx].revents) {
            char drain[16];
            while (read(responder.wake_pipe[0], drain, sizeof(drain)) > 0) {
            }
        }
        if (!responder.running)
            break;
        if (responder.announce_requested) {
            responder.announce_requested = false;
            char current[48] = {0};
            char current_iface[16] = {0};
            if (responder.get_addr(current, sizeof(current), current_iface,
                                   sizeof(current_iface))) {
                snprintf(ip, sizeof(ip), "%s", current);
                snprintf(iface, sizeof(iface), "%s", current_iface);
                had_ip = true;
            } else {
                had_ip = false;
            }
            send_announcement(responder.socket_fd, had_ip ? ip : NULL);
            last_refresh = time(NULL);
        }
        time_t now = time(NULL);
        int refresh_interval = had_ip ? 30 : 5;
        if (now - last_refresh >= refresh_interval) {
            last_refresh = now;
            char current[48] = {0};
            char current_iface[16] = {0};
            if (responder.get_addr(current, sizeof(current), current_iface,
                                   sizeof(current_iface))) {
                if (!had_ip || strcmp(current, ip) != 0) {
                    snprintf(ip, sizeof(ip), "%s", current);
                    snprintf(iface, sizeof(iface), "%s", current_iface);
                    had_ip = true;
                    send_announcement(responder.socket_fd, ip);
                }
            } else {
                had_ip = false;
            }
        }
        /* A pending UDP error is level-triggered. Clear it before
         * polling again, otherwise a quiet network can spin a core. */
        if (ready > 0 && (fds[0].revents & POLLERR)) {
            int error;
            socklen_t len = sizeof(error);
            getsockopt(responder.socket_fd, SOL_SOCKET, SO_ERROR, &error, &len);
        }
        if (ready > 0 && (fds[0].revents & (POLLHUP | POLLNVAL))) break;
        if ((fds[0].revents & POLLERR) && !(fds[0].revents & POLLIN))
            usleep(250000);
        if (ready <= 0 || !(fds[0].revents & POLLIN))
            continue;
        struct sockaddr_in source;
        socklen_t source_length = sizeof(source);
        ssize_t got = recvfrom(responder.socket_fd, buffer, sizeof(buffer), 0,
                               (struct sockaddr *)&source, &source_length);
        /* Multicast loopback delivers our own announcements. Responses can
         * echo the question, so parsing them as queries creates an endless
         * local UDP reply loop on port 5353. Require QR=0, opcode=QUERY
         * and at least one question. Queries may include known answers. */
        if (got < 12 || (buffer[2] & 0xf8) || !(buffer[4] || buffer[5]))
            continue;
        char question_name[256];
        size_t offset = read_question_name(buffer, (size_t)got, 12, question_name,
                                           sizeof(question_name));
        if (!offset || offset + 4 > (size_t)got)
            continue;
        unsigned question_type = (unsigned)((buffer[offset] << 8) | buffer[offset + 1]);
        if (!answers_question(question_name, question_type))
            continue;
        send_response(responder.socket_fd, &source, question_name, question_type,
                      had_ip ? ip : NULL);
    }
    return NULL;
}

void mdns_start(mdns_get_addr_fn get_addr, mdns_get_port_fn get_port)
{
    if (responder.running)
        return;
    responder.get_addr = get_addr;
    responder.get_port = get_port;

    int socket_fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (socket_fd < 0)
        return;
    int one = 1;
    setsockopt(socket_fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    unsigned char ttl = 2;
    setsockopt(socket_fd, IPPROTO_IP, IP_MULTICAST_TTL, &ttl, sizeof(ttl));

    struct sockaddr_in bind_addr;
    memset(&bind_addr, 0, sizeof(bind_addr));
    bind_addr.sin_family = AF_INET;
    bind_addr.sin_addr.s_addr = htonl(INADDR_ANY);
    bind_addr.sin_port = htons(MDNS_PORT);
    if (bind(socket_fd, (struct sockaddr *)&bind_addr, sizeof(bind_addr)) != 0) {
        close(socket_fd);
        return;
    }

    /* Join the multicast group on the interface that owns the address. */
    char iface[16] = {0};
    char ip[48] = {0};
    struct ip_mreqn request;
    memset(&request, 0, sizeof(request));
    inet_pton(AF_INET, MDNS_GROUP, &request.imr_multiaddr);
    if (get_addr(ip, sizeof(ip), iface, sizeof(iface)) && iface[0]) {
        unsigned index = if_nametoindex(iface);
        if (index)
            request.imr_ifindex = index;
    }
    setsockopt(socket_fd, IPPROTO_IP, IP_ADD_MEMBERSHIP, &request, sizeof(request));

    responder.wake_pipe[0] = -1;
    responder.wake_pipe[1] = -1;
    if (pipe2(responder.wake_pipe, O_CLOEXEC | O_NONBLOCK) != 0) {
        responder.wake_pipe[0] = -1;
        responder.wake_pipe[1] = -1;
    }

    responder.socket_fd = socket_fd;
    responder.running = true;
    if (pthread_create(&responder.thread, NULL, mdns_thread, NULL) != 0) {
        responder.running = false;
        close(socket_fd);
        responder.socket_fd = -1;
        if (responder.wake_pipe[0] >= 0) {
            close(responder.wake_pipe[0]);
            responder.wake_pipe[0] = -1;
        }
        if (responder.wake_pipe[1] >= 0) {
            close(responder.wake_pipe[1]);
            responder.wake_pipe[1] = -1;
        }
    }
}

void mdns_stop(void)
{
    if (!responder.running)
        return;
    responder.running = false;
    if (responder.wake_pipe[1] >= 0) {
        char byte = 1;
        ssize_t ignored = write(responder.wake_pipe[1], &byte, 1);
        (void)ignored;
    }
    pthread_join(responder.thread, NULL);
    if (responder.socket_fd >= 0) {
        close(responder.socket_fd);
        responder.socket_fd = -1;
    }
    if (responder.wake_pipe[0] >= 0) {
        close(responder.wake_pipe[0]);
        responder.wake_pipe[0] = -1;
    }
    if (responder.wake_pipe[1] >= 0) {
        close(responder.wake_pipe[1]);
        responder.wake_pipe[1] = -1;
    }
}

void mdns_set_enabled(bool enabled)
{
    if (!enabled) {
        mdns_stop();
        return;
    }
    if (responder.running || !responder.get_addr)
        return;
    mdns_start(responder.get_addr, responder.get_port);
}

void mdns_announce(void)
{
    if (!responder.running)
        return;
    responder.announce_requested = true;
    if (responder.wake_pipe[1] >= 0) {
        char byte = 1;
        ssize_t ignored = write(responder.wake_pipe[1], &byte, 1);
        (void)ignored;
    }
}
#endif /* !_WIN32 */
