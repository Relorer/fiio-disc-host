#ifndef PREVIEW_WIN_COMPAT_H
#define PREVIEW_WIN_COMPAT_H

#include <errno.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

/* mingw-w64 fcntl.h has no O_CLOEXEC; the preview does not spawn processes. */
#ifndef O_CLOEXEC
#define O_CLOEXEC 0
#endif

/* mingw-w64 has no sys/ioctl.h; keep the Linux-style request encoding. */
#ifndef _IO
#define _IO(type, nr) \
    ((((unsigned int)(type)) << 8) | ((unsigned int)(nr) & 0xffu))
#endif

/* mingw-w64 time.h has no nanosleep; emulate it with usleep(). */
static __inline int nanosleep(const struct timespec *req, struct timespec *rem)
{
    if (!req || req->tv_sec < 0 || req->tv_nsec < 0 ||
        req->tv_nsec >= 1000000000L) {
        errno = EINVAL;
        return -1;
    }
    unsigned long long usec = (unsigned long long)req->tv_sec * 1000000ULL +
        (unsigned long long)req->tv_nsec / 1000ULL;
    if (rem) {
        rem->tv_sec = 0;
        rem->tv_nsec = 0;
    }
    while (usec > 0) {
        unsigned int chunk = usec > 1000000ULL ? 1000000u : (unsigned int)usec;
        if (usleep(chunk) != 0)
            return -1;
        usec -= chunk;
    }
    return 0;
}

#endif /* PREVIEW_WIN_COMPAT_H */
