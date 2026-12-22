#ifndef FIO_DISC_TRANSMITTER_PATHUTIL_H
#define FIO_DISC_TRANSMITTER_PATHUTIL_H

#include <stdbool.h>
#include <stddef.h>

/* Maps a virtual path ("/Music/track.mp3", as used by HTTP URLs and FTP
 * commands) to an on-disk path inside root. ".." components are resolved
 * lexically and can never leave root; a realpath() check on the target or
 * its nearest existing ancestor rejects symlink escapes as well. On
 * success out holds the absolute on-disk path (root itself included).
 * Returns false for anything that would escape the share or for paths
 * that do not fit. */
bool pathutil_resolve(const char *root, const char *vpath, char *out, size_t out_size);

#endif