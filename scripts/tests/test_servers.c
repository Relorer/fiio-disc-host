/* Host-side test harness for the HTTP server. Not part of the firmware
 * build. Usage: test_servers <root> <http-port> [soundcloud-fixtures-dir]
 * Starts the server, prints "READY" and waits for SIGINT/SIGTERM.
 *
 * With a fixtures directory the SoundCloud module uses the offline mock
 * transport with allow_test_hosts=true; no network request leaves the process.
 * The harness also writes the number of upstream transport calls to
 * <root>/.sc-test-mock-calls (test instrumentation only) and understands two
 * marker files in <root>:
 *   .sc-test-part-410       -> 410 for the 160k data001 segment
 *   .sc-test-part-truncate  -> 200 with 8 bytes then a transport error for the
 *                              160k data000 segment */
#include "app.h"
#include "http_server.h"
#include "link_settings.h"
#include "soundcloud_http.h"
#include "soundcloud_mock_transport.h"

#include <limits.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

void app_request_exit(void) {}
bool app_exiting(void) { return false; }

static sc_mock_transport *test_mock;
static const char *test_root;
static pthread_mutex_t test_mock_lock = PTHREAD_MUTEX_INITIALIZER;
static int test_mock_calls;

static bool test_marker(const char *name)
{
    char path[PATH_MAX];
    if (!test_root || snprintf(path, sizeof(path), "%s/%s", test_root, name) >= (int)sizeof(path))
        return false;
    return access(path, F_OK) == 0;
}

static void test_mock_write_calls_locked(void)
{
    if (!test_root)
        return;
    char path[PATH_MAX];
    if (snprintf(path, sizeof(path), "%s/.sc-test-mock-calls", test_root) >= (int)sizeof(path))
        return;
    FILE *file = fopen(path, "w");
    if (file) {
        fprintf(file, "%d\n", test_mock_calls);
        fclose(file);
    }
}

static void test_mock_note_call(void)
{
    pthread_mutex_lock(&test_mock_lock);
    test_mock_calls++;
    test_mock_write_calls_locked();
    pthread_mutex_unlock(&test_mock_lock);
}

static void test_mock_reset_calls(void)
{
    pthread_mutex_lock(&test_mock_lock);
    test_mock_calls = 0;
    test_mock_write_calls_locked();
    pthread_mutex_unlock(&test_mock_lock);
}

static sc_http_result test_transport_perform(void *ctx, const sc_http_request *request,
                                             const char *url, const sc_http_sink *sink,
                                             sc_http_transport_response *out)
{
    (void)ctx;
    (void)request;
    memset(out, 0, sizeof(*out));
    out->content_length = -1;
    test_mock_note_call();

    bool is_160k = strstr(url, "/synthetic-fixture/aac_160k/") != NULL;
    if (is_160k && strstr(url, "/data001.m4s") && test_marker(".sc-test-part-410")) {
        out->status = 410;
        out->content_length = 0;
        return SC_HTTP_OK;
    }
    if (is_160k && strstr(url, "/data000.m4s") && test_marker(".sc-test-part-truncate")) {
        static const unsigned char partial[8] = {'p', 'a', 'r', 't', 'i', 'a', 'l', '\n'};
        out->status = 200;
        out->content_length = -1;
        snprintf(out->content_type, sizeof(out->content_type), "application/octet-stream");
        if (sink && sink->write) {
            if (sink->write(sink->userdata, partial, sizeof(partial)) != 0)
                return SC_HTTP_ERR_ABORTED;
            out->bytes = sizeof(partial);
        }
        return SC_HTTP_ERR_TRANSPORT;
    }

    sc_mock_response resp;
    memset(&resp, 0, sizeof(resp));
    if (!test_mock || sc_mock_transport_get(test_mock, url, &resp) == SC_MOCK_UNMATCHED) {
        sc_mock_response_free(&resp);
        return SC_HTTP_ERR_TRANSPORT;
    }
    out->status = resp.status;
    out->retry_after = resp.retry_after;
    snprintf(out->content_type, sizeof(out->content_type), "%s", resp.content_type);
    out->content_length = (long long)resp.body_len;
    if (resp.status >= 200 && resp.status < 300 && sink && sink->write && resp.body_len > 0) {
        size_t offset = 0;
        const size_t chunk = 4096;
        while (offset < resp.body_len) {
            size_t take = resp.body_len - offset;
            if (take > chunk)
                take = chunk;
            if (sink->write(sink->userdata, (const unsigned char *)resp.body + offset, take) != 0) {
                sc_mock_response_free(&resp);
                return SC_HTTP_ERR_ABORTED;
            }
            offset += take;
            out->bytes += take;
        }
    }
    sc_mock_response_free(&resp);
    return SC_HTTP_OK;
}

static sc_http_transport test_transport = {
    .perform = test_transport_perform,
    .ctx = NULL,
    .allow_test_hosts = true,
    .resolve = NULL,
};

int main(int argc, char **argv)
{
    if (argc != 3 && argc != 4) {
        fprintf(stderr, "usage: %s <root> <http-port> [soundcloud-fixtures]\n", argv[0]);
        return 2;
    }

    signal(SIGPIPE, SIG_IGN);
    link_settings_init();
    share_set_base(argv[1]);

    if (argc >= 4) {
        test_mock = sc_mock_transport_load(argv[3]);
        if (!test_mock) {
            fprintf(stderr, "cannot load soundcloud fixtures from %s\n", argv[3]);
            return 1;
        }
        test_root = argv[1];
        sc_http_set_default_transport(&test_transport);
        test_mock_reset_calls();
    }

    char error[256];
    http_server *http = http_server_start(argv[1], atoi(argv[2]), error, sizeof(error));
    if (!http) {
        fprintf(stderr, "http: %s\n", error);
        return 1;
    }

    printf("READY %s %s\n", argv[1], argv[2]);
    fflush(stdout);

    for (;;)
        pause();
    return 0;
}
