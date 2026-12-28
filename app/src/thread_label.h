#pragma once

#ifdef __linux__
#include <sys/prctl.h>
#endif

/* Linux exposes up to 15 bytes in /proc/self/task/<tid>/stat. */
static inline void thread_label(const char *label)
{
#ifdef __linux__
    (void)prctl(PR_SET_NAME, label, 0UL, 0UL, 0UL);
#else
    (void)label;
#endif
}
