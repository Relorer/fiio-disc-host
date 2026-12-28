/* gcc -D_GNU_SOURCE -pthread -Iapp/src scripts/tests/test_wifi_power.c -o build/test_wifi_power */
#include <assert.h>
#include <errno.h>
#include <stdbool.h>
#include <string.h>
#include <stdlib.h>
#include <unistd.h>
#include <sys/ioctl.h>
#include <linux/wireless.h>

static int writes, reads;
static bool enabled, reject, ignore, unreadable;

static int fake_ioctl(int fd, unsigned long op, struct iwreq *req)
{
    assert(fd >= 0 && !strcmp(req->ifr_name, "wlan0"));
    if (op == SIOCGIWPOWER) {
        ++reads;
        if (unreadable) {
            errno = ENODEV;
            return -1;
        }
        req->u.power.disabled = !enabled;
        req->u.power.flags = IW_POWER_TIMEOUT;
        return 0;
    }
    assert(op == SIOCSIWPOWER && req->u.power.flags == IW_POWER_ON);
    ++writes;
    if (reject) {
        errno = EPERM;
        return -1;
    }
    if (!ignore) enabled = !req->u.power.disabled;
    return 0;
}

#define ioctl fake_ioctl
#define access(path, mode) (-1)
#define system(command) (abort(), -1)
#include "power_manager.c"

int main(void)
{
    power_manager_init();
    power_manager_set_screen(false);
    for (int i = 0; i < 100; ++i) power_manager_next_timeout(false);
    assert(wifi_native && !enabled && reads == 0 && writes == 0);
    power_manager_set_mode(POWER_MODE_ECO);
    assert(enabled && wifi_ps_applied && wifi_original == 0 && writes == 1);
    int before = reads;
    for (int i = 0; i < 100; ++i) power_manager_next_timeout(false);
    assert(reads == before);
    power_manager_transfer_begin();
    assert(enabled && writes == 1);
    power_manager_transfer_end();
    assert(enabled);
    last_transfer_ms = 0;
    power_manager_next_timeout(false);
    assert(enabled && writes == 1);
    enabled = false; /* Reassociation reset the driver. */
    wifi_verify_ms = 0;
    power_manager_next_timeout(false);
    assert(enabled && writes == 2);
    power_manager_set_mode(POWER_MODE_BALANCED);
    assert(wifi_native && !enabled && writes == 3 && !wifi_changed);
    power_manager_shutdown();
    assert(!enabled && writes == 3);
    power_manager_next_timeout(false);
    assert(writes == 3);

    enabled = true;
    power_manager_init();
    power_manager_set_screen(true);
    assert(enabled && wifi_native);
    power_manager_set_mode(POWER_MODE_PERFORMANCE);
    assert(!enabled && wifi_original == 1);
    power_manager_shutdown();
    assert(enabled);

    enabled = false;
    power_manager_init();
    unreadable = true;
    before = writes;
    power_manager_set_screen(false);
    power_manager_set_mode(POWER_MODE_ECO);
    assert(wifi_error == ENODEV && writes == before && wifi_original == -1);
    unreadable = false;
    reject = true;
    wifi_retry_ms = 0;
    power_manager_next_timeout(false);
    assert(wifi_error == EPERM && !wifi_ps_applied && writes == before + 1);
    power_manager_next_timeout(false);
    assert(writes == before + 1);
    reject = false;
    ignore = true;
    wifi_retry_ms = 0;
    power_manager_next_timeout(false);
    assert(wifi_error == EIO && !wifi_ps_applied);
    power_manager_shutdown();
    assert(!enabled);

    ignore = false;
    power_manager_init();
    power_manager_set_screen(false);
    power_manager_set_mode(POWER_MODE_ECO);
    assert(enabled);
    reject = true;
    power_manager_set_mode(POWER_MODE_BALANCED);
    assert(wifi_changed && wifi_error == EPERM && wifi_retry_ms);
    before = writes;
    power_manager_next_timeout(false);
    assert(writes == before);
    reject = false;
    wifi_retry_ms = 0;
    power_manager_next_timeout(false);
    assert(!enabled && !wifi_changed && !wifi_error && writes == before + 1);
    power_manager_shutdown();
    return 0;
}
