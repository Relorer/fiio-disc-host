/* Host-side harness for smb_server.c: starts the SMB server on a temporary
 * share and stays alive until killed. Used by scripts/tests/run_smb_tests.sh
 * and for manual checks against a real Windows/macOS SMB client. */
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

#include "link_settings.h"
#include "smb_server.h"

int main(int argc, char **argv)
{
    if (argc < 3) {
        fprintf(stderr, "usage: test_smb <root> <port>\n");
        return 2;
    }
    link_settings_init();
    smb_server *server = smb_server_start(argv[1], atoi(argv[2]));
    if (!server) {
        fprintf(stderr, "smb server failed to start\n");
        return 1;
    }
    printf("READY\n");
    fflush(stdout);
    for (;;)
        sleep(3600);
    return 0;
}