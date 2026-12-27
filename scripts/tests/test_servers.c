/* Host-side test harness for the HTTP server. Not part of the firmware
 * build. Usage: test_servers <root> <http-port>
 * Starts the server, prints "READY" and waits for SIGINT/SIGTERM. */
#include "app.h"
#include "http_server.h"
#include "link_settings.h"

#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

void app_request_exit(void) {}
bool app_exiting(void) { return false; }

int main(int argc, char **argv)
{
    if (argc != 3) {
        fprintf(stderr, "usage: %s <root> <http-port>\n", argv[0]);
        return 2;
    }

    signal(SIGPIPE, SIG_IGN);
    link_settings_init();
    share_set_base(argv[1]);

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