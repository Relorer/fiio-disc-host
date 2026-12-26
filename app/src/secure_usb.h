#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <sys/types.h>

#ifdef DISC_USB
void secure_usb_enable(bool on);
bool secure_usb_storage_active(void);
void secure_usb_storage_set(bool on);
const char *secure_usb_display(void);
bool secure_usb_status(char *out, size_t size, bool secure);
int secure_usb_cert(const unsigned char **data);
int usb_receiver(const char *token);
int usb_mtp_receiver(const char *work_dir);
bool tls_accept_client(int fd);
void tls_finish(void);
bool tls_active(void);
ssize_t host_recv(int fd, void *data, size_t size, int flags);
ssize_t host_send(int fd, const void *data, size_t size, int flags);
#else
#define host_recv recv
#define host_send send
#define tls_active() false
#endif
