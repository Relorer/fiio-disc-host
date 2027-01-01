#ifndef PREVIEW_WIN_SYS_IOCTL_H
#define PREVIEW_WIN_SYS_IOCTL_H

#include "../preview_win_compat.h"

/* The preview does not talk to the device nodes; report ENOTTY like a
 * missing driver ioctl would. */
static __inline int ioctl(int fd, unsigned long request, ...)
{
    (void)fd;
    (void)request;
    errno = ENOTTY;
    return -1;
}

#endif /* PREVIEW_WIN_SYS_IOCTL_H */
