#ifndef FIO_DISC_HOST_MODELS_BUNDLE_H
#define FIO_DISC_HOST_MODELS_BUNDLE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>

/* Wave classifier model package: unpack and verify a release's
 * fiio-disc-host-models.tar before it is published under MODELS_ROOT.
 *
 * The archive is network input: a plain ustar with the single root
 * wave-classifiers/v1/. models_bundle_unpack() creates a fresh private staging
 * folder "<root>.new" next to the models root (0700, same filesystem so the
 * publish step can rename it atomically), streams the members into it in small
 * blocks, and finally checks the package manifest (schema v1, full profile,
 * required models and metadata, every declared file and its byte size) against
 * the extracted tree. On any error the staging folder is removed and the
 * models root is never touched; on success the staging folder stays for the
 * publish step.
 *
 * Models policy: only regular files and folders under wave-classifiers/v1/,
 * no links, devices, extended headers or duplicates, at most 64 entries, a
 * file up to 1 GiB (MMS q8 is 973,919,443 bytes) and 1.25 GiB in total (the
 * full package is 1,173,037,127 bytes). */
bool models_bundle_unpack(FILE *archive, const char *root, char *why, size_t why_len);

#endif
