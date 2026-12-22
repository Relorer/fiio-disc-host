/* Host-side test harness for the HTTP and FTP servers. Not part of the
 * firmware build. Usage: test_servers <root> <http-port> <ftp-port>
 * Starts both servers, prints "READY" and waits for SIGINT/SIGTERM. */
#include "app.h"
#include "ftp_server.h"
#include "http_server.h"
#include "link_settings.h"

#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

void app_request_exit(void) {}
bool app_exiting(void) { return false; }

int main(int argc, char **argv)
{
    if (argc != 4) {
        fprintf(stderr, "usage: %s <root> <http-port> <ftp-port>\n", argv[0]);
        return 2;
    }

    signal(SIGPIPE, SIG_IGN);
    link_settings_init();

    char error[256];
    http_server *http = http_server_start(argv[1], atoi(argv[2]), error, sizeof(error));
    if (!http) {
        fprintf(stderr, "http: %s\n", error);
        return 1;
    }
    ftp_server *ftp = ftp_server_start(argv[1], atoi(argv[3]), error, sizeof(error));
    if (!ftp) {
        fprintf(stderr, "ftp: %s\n", error);
        http_server_stop(http);
        return 1;
    }

    printf("READY %s %s %s\n", argv[1], argv[2], argv[3]);
    fflush(stdout);

    for (;;)
        pause();
    return 0;
}