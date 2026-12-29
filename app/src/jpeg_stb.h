#pragma once

/* Returns malloc-owned RGB at 1/8 resolution, or NULL for unsupported scans. */
unsigned char *jpeg_dc_preview(const unsigned char *data, int length, int *width, int *height);
