#include "app.h"

#include <signal.h>

static volatile sig_atomic_t exit_requested;

void app_request_exit(void)
{
    exit_requested = 1;
}

bool app_exiting(void)
{
    return exit_requested != 0;
}