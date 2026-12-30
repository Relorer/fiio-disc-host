#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <sys/types.h>

#ifdef DISC_USB
#define USB_TRANSFER_FLAG "/tmp/disc-usb-transfer"
bool secure_usb_authorized(int fd, const char *value);
void secure_usb_enable(bool on, const char *root, int port);
void secure_usb_display(const char *ip, char *out, size_t size);
bool secure_usb_status(char *out, size_t size, bool secure);
int secure_usb_cert(int fd, const char *host, unsigned char *data, size_t capacity);
int secure_usb_events_init(void);
int usb_receiver(const char *token, int notify_fd);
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
