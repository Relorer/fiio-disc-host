#ifndef PREVIEW_WIN_COMPAT_H
#define PREVIEW_WIN_COMPAT_H

#include <errno.h>

/* mingw-w64 UCRT64 provides nanosleep via <time.h>/<pthread_time.h>, so the
 * compat layer must not redefine it. This header only fills the gaps that
 * mingw-w64 lacks. */

/* mingw-w64 fcntl.h has no O_CLOEXEC; the preview does not spawn processes. */
#ifndef O_CLOEXEC
#define O_CLOEXEC 0
#endif

/* mingw-w64 has no sys/ioctl.h; keep the Linux-style request encoding. */
#ifndef _IO
#define _IO(type, nr) \
    ((((unsigned int)(type)) << 8) | ((unsigned int)(nr) & 0xffu))
#endif

#endif /* PREVIEW_WIN_COMPAT_H */
