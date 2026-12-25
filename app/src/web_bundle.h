#ifndef FIO_DISC_HOST_WEB_BUNDLE_H
#define FIO_DISC_HOST_WEB_BUNDLE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>

/* The web UI of a release: a plain ustar archive of the app's web/ folder
 * (index.html, cardmode-sw.js, theme.js, assets/...). A release ships it next
 * to the bare binary so an in-app update replaces both at once: the HTTP
 * server reads web/ on every request, so swapping the folder is enough, the
 * running server needs no restart (only the page reloads).
 *
 * web_bundle_install() unpacks the archive into "<root>.new", validating every
 * entry first, and only then renames the folders: the live folder becomes
 * "<root>.old" (kept for web_bundle_rollback()) and the new one takes its
 * place. A failed archive never touches the live folder. web_bundle_prune()
 * drops the backup once the whole update succeeded.
 *
 * The archive comes from the network, so it is read strictly: ustar headers
 * with a matching checksum, regular files and directories only, relative
 * names made of the characters the app-bundle rules allow, and the same caps
 * the release is checked with (4 MiB a file, 32 MiB a bundle, 512 entries,
 * depth 6). The bundle must contain index.html at its top level. */

/* why receives a short reason when the call fails; it may be NULL. */
bool web_bundle_install(FILE *archive, const char *root, char *why, size_t why_len);
bool web_bundle_rollback(const char *root, char *why, size_t why_len);
void web_bundle_prune(const char *root);

#endif
