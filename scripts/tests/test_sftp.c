/* Host-side test harness for the SFTP server. Not part of the firmware
 * build. Usage: test_sftp <root> <port>. Starts the server, prints "READY"
 * and waits for SIGINT/SIGTERM. */
#include "app.h"
#include "link_settings.h"
#include "sftp_server.h"

#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv)
{
    if (argc != 3) {
        fprintf(stderr, "usage: %s <root> <port>\n", argv[0]);
        return 2;
    }
    signal(SIGPIPE, SIG_IGN);
    link_settings_init();
    char error[256];
    sftp_server *server = sftp_server_start(argv[1], atoi(argv[2]), error, sizeof(error));
    if (!server) {
        fprintf(stderr, "sftp: %s\n", error);
        return 1;
    }
    printf("READY %s %s\n", argv[1], argv[2]);
    fflush(stdout);
    for (;;)
        pause();
    return 0;
}
