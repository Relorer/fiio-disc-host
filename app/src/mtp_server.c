#ifdef DISC_USB
#include "secure_usb.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/usb/functionfs.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <unistd.h>

#ifndef CARD
#define CARD "/tmp/sdcard"
#endif

#define MTP_STORAGE_ID  0x00010001u
#define MTP_ROOT_PARENT 0xFFFFFFFFu

/* MTP container types */
#define MTP_TYPE_CMD   1u
#define MTP_TYPE_DATA  2u
#define MTP_TYPE_RESP  3u
#define MTP_TYPE_EVENT 4u

/* MTP operation codes */
#define OP_GET_DEVICE_INFO        0x1001u
#define OP_OPEN_SESSION           0x1002u
#define OP_CLOSE_SESSION          0x1003u
#define OP_GET_STORAGE_IDS        0x1004u
#define OP_GET_STORAGE_INFO       0x1005u
#define OP_GET_NUM_OBJECTS        0x1006u
#define OP_GET_OBJECT_HANDLES     0x1007u
#define OP_GET_OBJECT_INFO        0x1008u
#define OP_GET_OBJECT             0x1009u
#define OP_DELETE_OBJECT          0x100Bu
#define OP_SEND_OBJECT_INFO       0x100Cu
#define OP_SEND_OBJECT            0x100Du
#define OP_GET_PARTIAL_OBJECT     0x101Bu
#define OP_GET_OBJ_PROPS_SUPP     0x9801u
#define OP_GET_OBJ_PROP_DESC      0x9802u
#define OP_GET_OBJ_PROP_VALUE     0x9803u

/* MTP response codes */
#define RC_OK                     0x2001u
#define RC_GENERAL_ERROR          0x2002u
#define RC_SESSION_NOT_OPEN       0x2003u
#define RC_OP_NOT_SUPPORTED       0x2005u
#define RC_PARAM_NOT_SUPPORTED    0x2006u
#define RC_INVALID_STORAGE_ID     0x2008u
#define RC_INVALID_OBJECT_HANDLE  0x2009u
#define RC_INVALID_PARENT_OBJECT  0x201Au
#define RC_INVALID_PARAM          0x201Du
#define RC_SESSION_ALREADY_OPEN   0x201Eu

/* MTP object formats */
#define FMT_UNDEFINED 0x3000u
#define FMT_ASSOC     0x3001u
#define FMT_MP3       0x3009u
#define FMT_EXIF_JPEG 0x3801u

/* MTP object properties */
#define PROP_STORAGE_ID       0xDC01u
#define PROP_OBJECT_FORMAT    0xDC02u
#define PROP_PROTECTION       0xDC03u
#define PROP_OBJECT_SIZE      0xDC04u
#define PROP_OBJECT_FILENAME  0xDC07u
#define PROP_DATE_MODIFIED    0xDC09u
#define PROP_PARENT_OBJECT    0xDC0Bu
#define PROP_PERSIST_UID      0xDC41u
#define PROP_NAME             0xDC44u

#define IO_CHUNK (64u * 1024u)

static volatile sig_atomic_t mtp_stop;
static void on_sig(int sig) { (void)sig; mtp_stop = 1; }

/* ---------- Minimal byte helpers ---------- */
static void put_u16(unsigned char *p, uint16_t v)
{
    p[0] = (unsigned char)(v & 0xFFu);
    p[1] = (unsigned char)((v >> 8) & 0xFFu);
}

static void put_u32(unsigned char *p, uint32_t v)
{
    p[0] = (unsigned char)(v & 0xFFu);
    p[1] = (unsigned char)((v >> 8) & 0xFFu);
    p[2] = (unsigned char)((v >> 16) & 0xFFu);
    p[3] = (unsigned char)((v >> 24) & 0xFFu);
}

static void put_u64(unsigned char *p, uint64_t v)
{
    put_u32(p, (uint32_t)(v & 0xFFFFFFFFu));
    put_u32(p + 4, (uint32_t)(v >> 32));
}

static uint16_t get_u16(const unsigned char *p)
{
    return (uint16_t)((uint16_t)p[0] | ((uint16_t)p[1] << 8));
}

static uint32_t get_u32(const unsigned char *p)
{
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) |
           ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

typedef struct {
    unsigned char *data;
    size_t len;
    size_t cap;
} mtp_buf;

static void mb_reserve(mtp_buf *b, size_t extra)
{
    if (b->len + extra <= b->cap)
        return;
    size_t ncap = b->cap ? b->cap * 2 : 512;
    while (ncap < b->len + extra)
        ncap *= 2;
    unsigned char *nd = realloc(b->data, ncap);
    if (!nd)
        return;
    b->data = nd;
    b->cap = ncap;
}

static void mb_u8(mtp_buf *b, uint8_t v)
{
    mb_reserve(b, 1);
    if (b->len < b->cap) b->data[b->len++] = v;
}

static void mb_u16(mtp_buf *b, uint16_t v)
{
    mb_reserve(b, 2);
    if (b->len + 2 <= b->cap) { put_u16(b->data + b->len, v); b->len += 2; }
}

static void mb_u32(mtp_buf *b, uint32_t v)
{
    mb_reserve(b, 4);
    if (b->len + 4 <= b->cap) { put_u32(b->data + b->len, v); b->len += 4; }
}

static void mb_u64(mtp_buf *b, uint64_t v)
{
    mb_reserve(b, 8);
    if (b->len + 8 <= b->cap) { put_u64(b->data + b->len, v); b->len += 8; }
}

/* MTP UTF-16LE length-prefixed string (includes trailing NUL). */
static void mb_str(mtp_buf *b, const char *s)
{
    if (!s || !*s) {
        mb_u8(b, 0);
        return;
    }
    uint16_t utf16[255];
    size_t count = 0;
    const unsigned char *p = (const unsigned char *)s;
    while (*p && count < 254) {
        uint32_t cp = 0;
        if (*p < 0x80) {
            cp = *p++;
        } else if ((*p & 0xE0) == 0xC0 && (p[1] & 0xC0) == 0x80) {
            cp = ((uint32_t)(*p & 0x1F) << 6) | (uint32_t)(p[1] & 0x3F);
            p += 2;
        } else if ((*p & 0xF0) == 0xE0 && (p[1] & 0xC0) == 0x80 && (p[2] & 0xC0) == 0x80) {
            cp = ((uint32_t)(*p & 0x0F) << 12) | ((uint32_t)(p[1] & 0x3F) << 6) | (uint32_t)(p[2] & 0x3F);
            p += 3;
        } else {
            p++;
            cp = '?';
        }
        if (cp <= 0xFFFF)
            utf16[count++] = (uint16_t)cp;
        else
            utf16[count++] = '?';
    }
    mb_u8(b, (uint8_t)(count + 1));
    for (size_t i = 0; i < count; ++i)
        mb_u16(b, utf16[i]);
    mb_u16(b, 0);
}

static size_t read_mtp_str(const unsigned char *src, size_t max_len, char *out, size_t out_cap)
{
    if (!max_len || !out_cap) {
        if (out_cap) out[0] = '\0';
        return 0;
    }
    size_t nchars = src[0];
    size_t used = 1;
    size_t o = 0;
    for (size_t i = 0; i < nchars && used + 2 <= max_len; ++i) {
        uint16_t ch = get_u16(src + used);
        used += 2;
        if (ch == 0) continue;
        if (ch < 0x80) {
            if (o + 1 < out_cap) out[o++] = (char)ch;
        } else if (ch < 0x800) {
            if (o + 2 < out_cap) {
                out[o++] = (char)(0xC0 | (ch >> 6));
                out[o++] = (char)(0x80 | (ch & 0x3F));
            }
        } else {
            if (o + 3 < out_cap) {
                out[o++] = (char)(0xE0 | (ch >> 12));
                out[o++] = (char)(0x80 | ((ch >> 6) & 0x3F));
                out[o++] = (char)(0x80 | (ch & 0x3F));
            }
        }
    }
    out[o] = '\0';
    return used;
}

/* ---------- Object handle table ---------- */
typedef struct {
    uint32_t handle;
    uint32_t parent;
    uint8_t is_dir;
    uint8_t listed;
    char *rel_path; /* relative to CARD, no leading slash */
    char *name;
} mtp_obj;

static mtp_obj *objs;
static size_t objs_len;
static size_t objs_cap;
static uint32_t next_handle = 1;

static void free_objects(void)
{
    for (size_t i = 0; i < objs_len; ++i) {
        free(objs[i].rel_path);
        free(objs[i].name);
    }
    free(objs);
    objs = NULL;
    objs_len = 0;
    objs_cap = 0;
    next_handle = 1;
}

static mtp_obj *find_obj(uint32_t handle)
{
    for (size_t i = 0; i < objs_len; ++i)
        if (objs[i].handle == handle)
            return &objs[i];
    return NULL;
}

static mtp_obj *find_obj_by_path(const char *rel)
{
    for (size_t i = 0; i < objs_len; ++i)
        if (strcmp(objs[i].rel_path, rel) == 0)
            return &objs[i];
    return NULL;
}

static mtp_obj *add_obj(uint32_t parent, uint8_t is_dir, const char *rel, const char *name)
{
    mtp_obj *existing = find_obj_by_path(rel);
    if (existing) {
        existing->parent = parent;
        existing->is_dir = is_dir;
        return existing;
    }
    if (objs_len == objs_cap) {
        size_t ncap = objs_cap ? objs_cap * 2 : 256;
        mtp_obj *n = realloc(objs, ncap * sizeof(*n));
        if (!n) return NULL;
        objs = n;
        objs_cap = ncap;
    }
    mtp_obj *o = &objs[objs_len++];
    o->handle = next_handle++;
    o->parent = parent;
    o->is_dir = is_dir;
    o->listed = 0;
    o->rel_path = strdup(rel);
    o->name = strdup(name);
    if (!o->rel_path || !o->name) {
        free(o->rel_path);
        free(o->name);
        objs_len--;
        return NULL;
    }
    return o;
}

static void obj_full_path(const mtp_obj *o, char *out, size_t cap)
{
    if (!o || !o->rel_path[0])
        snprintf(out, cap, "%s", CARD);
    else
        snprintf(out, cap, "%s/%s", CARD, o->rel_path);
}

static void scan_dir_handles(uint32_t parent_handle)
{
    char dir_path[PATH_MAX];
    const char *parent_rel = "";
    if (parent_handle == MTP_ROOT_PARENT || parent_handle == 0) {
        snprintf(dir_path, sizeof(dir_path), "%s", CARD);
    } else {
        mtp_obj *po = find_obj(parent_handle);
        if (!po || !po->is_dir)
            return;
        if (po->listed)
            return;
        po->listed = 1;
        parent_rel = po->rel_path;
        snprintf(dir_path, sizeof(dir_path), "%s/%s", CARD, parent_rel);
    }

    DIR *d = opendir(dir_path);
    if (!d) return;
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        if (de->d_name[0] == '.' && (de->d_name[1] == '\0' || (de->d_name[1] == '.' && de->d_name[2] == '\0')))
            continue;
        if (strcmp(de->d_name, "System Volume Information") == 0)
            continue;
        char full[PATH_MAX + 256];
        snprintf(full, sizeof(full), "%s/%s", dir_path, de->d_name);
        struct stat st;
        if (stat(full, &st) != 0)
            continue;
        uint8_t is_dir = S_ISDIR(st.st_mode) ? 1 : 0;
        if (!is_dir && !S_ISREG(st.st_mode))
            continue;
        char rel[PATH_MAX + 256];
        if (parent_rel[0])
            snprintf(rel, sizeof(rel), "%s/%s", parent_rel, de->d_name);
        else
            snprintf(rel, sizeof(rel), "%s", de->d_name);
        add_obj(parent_handle == 0 ? MTP_ROOT_PARENT : parent_handle, is_dir, rel, de->d_name);
    }
    closedir(d);
}

static uint16_t guess_format(const mtp_obj *o)
{
    if (o->is_dir) return FMT_ASSOC;
    const char *dot = strrchr(o->name, '.');
    if (dot) {
        if (strcasecmp(dot, ".mp3") == 0) return FMT_MP3;
        if (strcasecmp(dot, ".jpg") == 0 || strcasecmp(dot, ".jpeg") == 0) return FMT_EXIF_JPEG;
    }
    return FMT_UNDEFINED;
}

/* ---------- FunctionFS I/O ---------- */
static int rw_all(int fd, void *buf, size_t len, int is_write)
{
    unsigned char *p = (unsigned char *)buf;
    size_t done = 0;
    while (done < len && !mtp_stop) {
        ssize_t n = is_write ? write(fd, p + done, len - done) : read(fd, p + done, len - done);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0)
            return -1;
        done += (size_t)n;
    }
    return (done == len) ? 0 : -1;
}

static int send_container(int ep_in, uint16_t type, uint16_t code, uint32_t txid,
                          const void *payload, size_t payload_len)
{
    unsigned char hdr[12];
    uint32_t total = (uint32_t)(12u + payload_len);
    put_u32(hdr, total);
    put_u16(hdr + 4, type);
    put_u16(hdr + 6, code);
    put_u32(hdr + 8, txid);
    if (rw_all(ep_in, hdr, 12, 1) != 0)
        return -1;
    if (payload_len && rw_all(ep_in, (void *)payload, payload_len, 1) != 0)
        return -1;
    return 0;
}

static int send_resp(int ep_in, uint16_t code, uint32_t txid, const uint32_t *params, size_t nparams)
{
    unsigned char buf[20];
    for (size_t i = 0; i < nparams && i < 5; ++i)
        put_u32(buf + i * 4, params[i]);
    return send_container(ep_in, MTP_TYPE_RESP, code, txid, buf, nparams * 4);
}

/* ---------- FunctionFS descriptors (MTP + MS OS Descriptor) ---------- */
struct mtp_fs_descs {
    struct usb_functionfs_descs_head_v2 header;
    uint32_t fs_count;
    uint32_t hs_count;
    uint32_t os_count;
    struct {
        struct usb_interface_descriptor intf;
        struct usb_endpoint_descriptor_no_audio out;
        struct usb_endpoint_descriptor_no_audio in;
        struct usb_endpoint_descriptor_no_audio intr;
    } __attribute__((packed)) fs, hs;
    struct usb_os_desc_header os_head;
    struct usb_ext_compat_desc os_compat;
} __attribute__((packed));

static const struct mtp_fs_descs descriptors = {
    .header = {
        .magic = FUNCTIONFS_DESCRIPTORS_MAGIC_V2,
        .length = sizeof(descriptors),
        .flags = FUNCTIONFS_HAS_FS_DESC | FUNCTIONFS_HAS_HS_DESC | FUNCTIONFS_HAS_MS_OS_DESC,
    },
    .fs_count = 4,
    .hs_count = 4,
    .os_count = 1,
    .fs = {
        .intf = {
            .bLength = sizeof(descriptors.fs.intf),
            .bDescriptorType = USB_DT_INTERFACE,
            .bInterfaceNumber = 0,
            .bNumEndpoints = 3,
            .bInterfaceClass = 0x06,    /* Still Image */
            .bInterfaceSubClass = 0x01, /* PTP */
            .bInterfaceProtocol = 0x01, /* MTP */
            .iInterface = 1,
        },
        .out = {
            .bLength = sizeof(descriptors.fs.out),
            .bDescriptorType = USB_DT_ENDPOINT,
            .bEndpointAddress = 1 | USB_DIR_OUT,
            .bmAttributes = USB_ENDPOINT_XFER_BULK,
            .wMaxPacketSize = 64,
        },
        .in = {
            .bLength = sizeof(descriptors.fs.in),
            .bDescriptorType = USB_DT_ENDPOINT,
            .bEndpointAddress = 2 | USB_DIR_IN,
            .bmAttributes = USB_ENDPOINT_XFER_BULK,
            .wMaxPacketSize = 64,
        },
        .intr = {
            .bLength = sizeof(descriptors.fs.intr),
            .bDescriptorType = USB_DT_ENDPOINT,
            .bEndpointAddress = 3 | USB_DIR_IN,
            .bmAttributes = USB_ENDPOINT_XFER_INT,
            .wMaxPacketSize = 28,
            .bInterval = 6,
        },
    },
    .hs = {
        .intf = {
            .bLength = sizeof(descriptors.hs.intf),
            .bDescriptorType = USB_DT_INTERFACE,
            .bInterfaceNumber = 0,
            .bNumEndpoints = 3,
            .bInterfaceClass = 0x06,
            .bInterfaceSubClass = 0x01,
            .bInterfaceProtocol = 0x01,
            .iInterface = 1,
        },
        .out = {
            .bLength = sizeof(descriptors.hs.out),
            .bDescriptorType = USB_DT_ENDPOINT,
            .bEndpointAddress = 1 | USB_DIR_OUT,
            .bmAttributes = USB_ENDPOINT_XFER_BULK,
            .wMaxPacketSize = 512,
        },
        .in = {
            .bLength = sizeof(descriptors.hs.in),
            .bDescriptorType = USB_DT_ENDPOINT,
            .bEndpointAddress = 2 | USB_DIR_IN,
            .bmAttributes = USB_ENDPOINT_XFER_BULK,
            .wMaxPacketSize = 512,
        },
        .intr = {
            .bLength = sizeof(descriptors.hs.intr),
            .bDescriptorType = USB_DT_ENDPOINT,
            .bEndpointAddress = 3 | USB_DIR_IN,
            .bmAttributes = USB_ENDPOINT_XFER_INT,
            .wMaxPacketSize = 28,
            .bInterval = 6,
        },
    },
    .os_head = {
        .interface = 0,
        .dwLength = sizeof(struct usb_os_desc_header) + sizeof(struct usb_ext_compat_desc),
        .bcdVersion = 1, /* Linux 4.4 FunctionFS expects bcdVersion=1 (not 0x0100) */
        .wIndex = 4,     /* Extended Compat ID */
        .bCount = 1,
    },
    .os_compat = {
        .bFirstInterfaceNumber = 0,
        .Reserved1 = 0,  /* Linux 4.4 expects 0; fallback retries with 1 below */
        .CompatibleID = {'M', 'T', 'P', 0, 0, 0, 0, 0},
        .SubCompatibleID = {0},
    },
};

static const struct {
    struct usb_functionfs_strings_head header;
    uint16_t code;
    char str1[4];
} __attribute__((packed)) strings = {
    .header = {
        .magic = FUNCTIONFS_STRINGS_MAGIC,
        .length = sizeof(strings),
        .str_count = 1,
        .lang_count = 1,
    },
    .code = 0x0409,
    .str1 = "MTP",
};

/* ---------- MTP command handlers ---------- */
static bool session_open;
static uint32_t pending_parent;
static char pending_name[256];
static bool has_pending_send;

static void handle_get_device_info(int ep_in, uint32_t txid)
{
    mtp_buf b = {0};
    mb_u16(&b, 100);                 /* StandardVersion */
    mb_u32(&b, 6);                   /* VendorExtensionID (MTP) */
    mb_u16(&b, 100);                 /* VendorExtensionVersion */
    mb_str(&b, "microsoft.com: 1.0;"); /* VendorExtensionDesc */
    mb_u16(&b, 0);                   /* FunctionalMode */

    static const uint16_t ops[] = {
        OP_GET_DEVICE_INFO, OP_OPEN_SESSION, OP_CLOSE_SESSION,
        OP_GET_STORAGE_IDS, OP_GET_STORAGE_INFO, OP_GET_NUM_OBJECTS,
        OP_GET_OBJECT_HANDLES, OP_GET_OBJECT_INFO, OP_GET_OBJECT,
        OP_DELETE_OBJECT, OP_SEND_OBJECT_INFO, OP_SEND_OBJECT,
        OP_GET_PARTIAL_OBJECT, OP_GET_OBJ_PROPS_SUPP,
        OP_GET_OBJ_PROP_DESC, OP_GET_OBJ_PROP_VALUE,
    };
    mb_u32(&b, (uint32_t)(sizeof(ops) / sizeof(ops[0])));
    for (size_t i = 0; i < sizeof(ops) / sizeof(ops[0]); ++i) mb_u16(&b, ops[i]);

    mb_u32(&b, 0); /* EventsSupported */
    mb_u32(&b, 0); /* DevicePropertiesSupported */
    mb_u32(&b, 0); /* CaptureFormats */

    static const uint16_t fmts[] = {FMT_UNDEFINED, FMT_ASSOC, FMT_MP3, FMT_EXIF_JPEG};
    mb_u32(&b, (uint32_t)(sizeof(fmts) / sizeof(fmts[0])));
    for (size_t i = 0; i < sizeof(fmts) / sizeof(fmts[0]); ++i) mb_u16(&b, fmts[i]);

    mb_str(&b, "FiiO");
    mb_str(&b, "Disc Host");
    mb_str(&b, "1.0");
    mb_str(&b, "0001");
    send_container(ep_in, MTP_TYPE_DATA, OP_GET_DEVICE_INFO, txid, b.data, b.len);
    send_resp(ep_in, RC_OK, txid, NULL, 0);
    free(b.data);
}

static void handle_get_storage_info(int ep_in, uint32_t txid, uint32_t sid)
{
    if (sid != MTP_STORAGE_ID) {
        send_resp(ep_in, RC_INVALID_STORAGE_ID, txid, NULL, 0);
        return;
    }
    struct statvfs vfs;
    uint64_t total = 0, avail = 0;
    if (statvfs(CARD, &vfs) == 0) {
        total = (uint64_t)vfs.f_blocks * (uint64_t)vfs.f_frsize;
        avail = (uint64_t)vfs.f_bavail * (uint64_t)vfs.f_frsize;
    }
    mtp_buf b = {0};
    mb_u16(&b, 0x0004); /* RemovableRAM */
    mb_u16(&b, 0x0002); /* GenericHierarchical */
    mb_u16(&b, 0x0000); /* ReadWrite */
    mb_u64(&b, total);
    mb_u64(&b, avail);
    mb_u32(&b, 0xFFFFFFFFu); /* FreeSpaceInImages */
    mb_str(&b, "SD Card");
    mb_str(&b, "DISC");
    send_container(ep_in, MTP_TYPE_DATA, OP_GET_STORAGE_INFO, txid, b.data, b.len);
    send_resp(ep_in, RC_OK, txid, NULL, 0);
    free(b.data);
}

static void handle_get_object_handles(int ep_in, uint32_t txid, uint32_t sid, uint32_t fmt, uint32_t parent)
{
    if (sid != MTP_STORAGE_ID && sid != 0xFFFFFFFFu) {
        send_resp(ep_in, RC_INVALID_STORAGE_ID, txid, NULL, 0);
        return;
    }
    if (parent == 0) parent = MTP_ROOT_PARENT;
    scan_dir_handles(parent);
    mtp_buf b = {0};
    uint32_t count = 0;
    for (size_t i = 0; i < objs_len; ++i) {
        if (objs[i].parent != parent) continue;
        if (fmt != 0 && fmt != 0xFFFFFFFFu && guess_format(&objs[i]) != fmt) continue;
        count++;
    }
    mb_u32(&b, count);
    for (size_t i = 0; i < objs_len; ++i) {
        if (objs[i].parent != parent) continue;
        if (fmt != 0 && fmt != 0xFFFFFFFFu && guess_format(&objs[i]) != fmt) continue;
        mb_u32(&b, objs[i].handle);
    }
    send_container(ep_in, MTP_TYPE_DATA, OP_GET_OBJECT_HANDLES, txid, b.data, b.len);
    send_resp(ep_in, RC_OK, txid, NULL, 0);
    free(b.data);
}

static void handle_get_object_info(int ep_in, uint32_t txid, uint32_t handle)
{
    mtp_obj *o = find_obj(handle);
    if (!o) {
        send_resp(ep_in, RC_INVALID_OBJECT_HANDLE, txid, NULL, 0);
        return;
    }
    char full[PATH_MAX + 256];
    obj_full_path(o, full, sizeof(full));
    struct stat st;
    if (stat(full, &st) != 0) {
        send_resp(ep_in, RC_INVALID_OBJECT_HANDLE, txid, NULL, 0);
        return;
    }
    uint64_t fsize = o->is_dir ? 0 : (uint64_t)st.st_size;
    uint32_t size32 = fsize >= 0xFFFFFFFFULL ? 0xFFFFFFFFu : (uint32_t)fsize;
    mtp_buf b = {0};
    mb_u32(&b, MTP_STORAGE_ID);
    mb_u16(&b, guess_format(o));
    mb_u16(&b, 0); /* ProtectionStatus */
    mb_u32(&b, size32);
    mb_u16(&b, 0); /* ThumbFormat */
    mb_u32(&b, 0); /* ThumbCompressedSize */
    mb_u32(&b, 0); /* ThumbPixWidth */
    mb_u32(&b, 0); /* ThumbPixHeight */
    mb_u32(&b, 0); /* ImagePixWidth */
    mb_u32(&b, 0); /* ImagePixHeight */
    mb_u32(&b, 0); /* ImageBitDepth */
    mb_u32(&b, o->parent);
    mb_u16(&b, o->is_dir ? 1 : 0); /* AssociationType */
    mb_u32(&b, 0); /* AssociationDesc */
    mb_u32(&b, 0); /* SequenceNumber */
    mb_str(&b, o->name);
    mb_str(&b, ""); /* DateCreated */
    mb_str(&b, ""); /* DateModified */
    mb_str(&b, ""); /* Keywords */
    send_container(ep_in, MTP_TYPE_DATA, OP_GET_OBJECT_INFO, txid, b.data, b.len);
    send_resp(ep_in, RC_OK, txid, NULL, 0);
    free(b.data);
}

static void handle_get_object(int ep_in, uint32_t txid, uint32_t handle, uint64_t offset, uint32_t max_bytes, bool partial)
{
    mtp_obj *o = find_obj(handle);
    if (!o || o->is_dir) {
        send_resp(ep_in, RC_INVALID_OBJECT_HANDLE, txid, NULL, 0);
        return;
    }
    char full[PATH_MAX + 256];
    obj_full_path(o, full, sizeof(full));
    int f = open(full, O_RDONLY);
    if (f < 0) {
        send_resp(ep_in, RC_GENERAL_ERROR, txid, NULL, 0);
        return;
    }
    struct stat st;
    if (fstat(f, &st) != 0) {
        close(f);
        send_resp(ep_in, RC_GENERAL_ERROR, txid, NULL, 0);
        return;
    }
    uint64_t fsize = (uint64_t)st.st_size;
    uint64_t to_send = offset < fsize ? fsize - offset : 0;
    if (partial && to_send > max_bytes) to_send = max_bytes;
    if (offset > 0 && lseek(f, (off_t)offset, SEEK_SET) < 0) {
        close(f);
        send_resp(ep_in, RC_GENERAL_ERROR, txid, NULL, 0);
        return;
    }

    unsigned char hdr[12];
    uint32_t hdr_len = (to_send + 12u >= 0xFFFFFFFFULL) ? 0xFFFFFFFFu : (uint32_t)(to_send + 12u);
    put_u32(hdr, hdr_len);
    put_u16(hdr + 4, MTP_TYPE_DATA);
    put_u16(hdr + 6, partial ? OP_GET_PARTIAL_OBJECT : OP_GET_OBJECT);
    put_u32(hdr + 8, txid);
    if (rw_all(ep_in, hdr, 12, 1) != 0) {
        close(f);
        return;
    }
    unsigned char *chunk = malloc(IO_CHUNK);
    if (!chunk) {
        close(f);
        return;
    }
    uint64_t rem = to_send;
    while (rem > 0 && !mtp_stop) {
        size_t want = rem > IO_CHUNK ? IO_CHUNK : (size_t)rem;
        ssize_t got = read(f, chunk, want);
        if (got <= 0) break;
        if (rw_all(ep_in, chunk, (size_t)got, 1) != 0) break;
        rem -= (uint64_t)got;
    }
    free(chunk);
    close(f);
    if (partial) {
        uint32_t sent = (uint32_t)(to_send - rem);
        send_resp(ep_in, RC_OK, txid, &sent, 1);
    } else {
        send_resp(ep_in, RC_OK, txid, NULL, 0);
    }
}

static void handle_get_obj_prop_value(int ep_in, uint32_t txid, uint32_t handle, uint32_t prop)
{
    mtp_obj *o = find_obj(handle);
    if (!o) {
        send_resp(ep_in, RC_INVALID_OBJECT_HANDLE, txid, NULL, 0);
        return;
    }
    char full[PATH_MAX + 256];
    obj_full_path(o, full, sizeof(full));
    struct stat st;
    memset(&st, 0, sizeof(st));
    (void)stat(full, &st);

    mtp_buf b = {0};
    switch (prop) {
    case PROP_STORAGE_ID:      mb_u32(&b, MTP_STORAGE_ID); break;
    case PROP_OBJECT_FORMAT:   mb_u16(&b, guess_format(o)); break;
    case PROP_PROTECTION:      mb_u16(&b, 0); break;
    case PROP_OBJECT_SIZE:     mb_u64(&b, o->is_dir ? 0 : (uint64_t)st.st_size); break;
    case PROP_OBJECT_FILENAME: mb_str(&b, o->name); break;
    case PROP_DATE_MODIFIED:   mb_str(&b, ""); break;
    case PROP_PARENT_OBJECT:   mb_u32(&b, o->parent); break;
    case PROP_PERSIST_UID:     mb_u64(&b, (uint64_t)o->handle); mb_u64(&b, 0); break;
    case PROP_NAME:            mb_str(&b, o->name); break;
    default:
        send_resp(ep_in, RC_PARAM_NOT_SUPPORTED, txid, NULL, 0);
        return;
    }
    send_container(ep_in, MTP_TYPE_DATA, OP_GET_OBJ_PROP_VALUE, txid, b.data, b.len);
    send_resp(ep_in, RC_OK, txid, NULL, 0);
    free(b.data);
}

static void handle_get_obj_prop_desc(int ep_in, uint32_t txid, uint32_t prop)
{
    mtp_buf b = {0};
    uint16_t dtype = 0xFFFF;
    if (prop == PROP_STORAGE_ID || prop == PROP_PARENT_OBJECT) dtype = 0x0006; /* UINT32 */
    else if (prop == PROP_OBJECT_FORMAT || prop == PROP_PROTECTION) dtype = 0x0004; /* UINT16 */
    else if (prop == PROP_OBJECT_SIZE) dtype = 0x0008; /* UINT64 */
    else if (prop == PROP_PERSIST_UID) dtype = 0x000A; /* UINT128 */
    else if (prop == PROP_OBJECT_FILENAME || prop == PROP_DATE_MODIFIED || prop == PROP_NAME) dtype = 0xFFFF; /* STR */
    mb_u16(&b, (uint16_t)prop);
    mb_u16(&b, dtype);
    mb_u8(&b, 0); /* GetOnly */
    if (dtype == 0x0004) mb_u16(&b, 0);
    else if (dtype == 0x0006) mb_u32(&b, 0);
    else if (dtype == 0x0008) mb_u64(&b, 0);
    else if (dtype == 0x000A) { mb_u64(&b, 0); mb_u64(&b, 0); }
    else mb_u8(&b, 0);
    mb_u32(&b, 0); /* GroupCode */
    mb_u8(&b, 0);  /* FormFlag */
    send_container(ep_in, MTP_TYPE_DATA, OP_GET_OBJ_PROP_DESC, txid, b.data, b.len);
    send_resp(ep_in, RC_OK, txid, NULL, 0);
    free(b.data);
}

static int read_data_container(int ep_out, unsigned char **out_buf, size_t *out_len)
{
    unsigned char hdr[12];
    if (rw_all(ep_out, hdr, 12, 0) != 0)
        return -1;
    uint32_t total = get_u32(hdr);
    if (total < 12 || total > 16u * 1024u * 1024u)
        return -1;
    size_t plen = total - 12;
    unsigned char *buf = malloc(plen ? plen : 1);
    if (!buf) return -1;
    if (plen && rw_all(ep_out, buf, plen, 0) != 0) {
        free(buf);
        return -1;
    }
    *out_buf = buf;
    *out_len = plen;
    return 0;
}

static void handle_send_object_info(int ep_out, int ep_in, uint32_t txid, uint32_t parent)
{
    unsigned char *data = NULL;
    size_t dlen = 0;
    if (read_data_container(ep_out, &data, &dlen) != 0 || dlen < 53) {
        free(data);
        send_resp(ep_in, RC_GENERAL_ERROR, txid, NULL, 0);
        return;
    }
    uint16_t fmt = get_u16(data + 4);
    char name[256];
    read_mtp_str(data + 52, dlen - 52, name, sizeof(name));
    free(data);
    if (!name[0] || strchr(name, '/') || strcmp(name, "..") == 0) {
        send_resp(ep_in, RC_INVALID_PARAM, txid, NULL, 0);
        return;
    }
    if (parent == 0) parent = MTP_ROOT_PARENT;
    const char *parent_rel = "";
    char full_parent[PATH_MAX];
    if (parent == MTP_ROOT_PARENT) {
        snprintf(full_parent, sizeof(full_parent), "%s", CARD);
    } else {
        mtp_obj *po = find_obj(parent);
        if (!po || !po->is_dir) {
            send_resp(ep_in, RC_INVALID_PARENT_OBJECT, txid, NULL, 0);
            return;
        }
        parent_rel = po->rel_path;
        snprintf(full_parent, sizeof(full_parent), "%s/%s", CARD, parent_rel);
    }
    char rel[PATH_MAX + 256], full[PATH_MAX + 512];
    if (parent_rel[0]) snprintf(rel, sizeof(rel), "%s/%s", parent_rel, name);
    else snprintf(rel, sizeof(rel), "%s", name);
    snprintf(full, sizeof(full), "%s/%s", full_parent, name);

    if (fmt == FMT_ASSOC) {
        if (mkdir(full, 0755) != 0 && errno != EEXIST) {
            send_resp(ep_in, RC_GENERAL_ERROR, txid, NULL, 0);
            return;
        }
        mtp_obj *o = add_obj(parent, 1, rel, name);
        uint32_t params[3] = {MTP_STORAGE_ID, parent, o ? o->handle : 0};
        send_resp(ep_in, RC_OK, txid, params, 3);
        return;
    }

    pending_parent = parent;
    snprintf(pending_name, sizeof(pending_name), "%s", name);
    has_pending_send = true;
    mtp_obj *o = add_obj(parent, 0, rel, name);
    uint32_t params[3] = {MTP_STORAGE_ID, parent, o ? o->handle : 0};
    send_resp(ep_in, RC_OK, txid, params, 3);
}

static void handle_send_object(int ep_out, int ep_in, uint32_t txid)
{
    if (!has_pending_send) {
        send_resp(ep_in, RC_INVALID_PARAM, txid, NULL, 0);
        return;
    }
    has_pending_send = false;
    const char *parent_rel = "";
    char full_parent[PATH_MAX];
    if (pending_parent == MTP_ROOT_PARENT) {
        snprintf(full_parent, sizeof(full_parent), "%s", CARD);
    } else {
        mtp_obj *po = find_obj(pending_parent);
        if (!po || !po->is_dir) {
            send_resp(ep_in, RC_INVALID_PARENT_OBJECT, txid, NULL, 0);
            return;
        }
        parent_rel = po->rel_path;
        snprintf(full_parent, sizeof(full_parent), "%s/%s", CARD, parent_rel);
    }
    char full[PATH_MAX + 512];
    snprintf(full, sizeof(full), "%s/%s", full_parent, pending_name);

    unsigned char hdr[12];
    if (rw_all(ep_out, hdr, 12, 0) != 0) {
        send_resp(ep_in, RC_GENERAL_ERROR, txid, NULL, 0);
        return;
    }
    uint32_t total = get_u32(hdr);
    bool stream_until_short = (total == 0xFFFFFFFFu);
    uint64_t rem = stream_until_short ? 0 : (total >= 12 ? total - 12 : 0);

    int f = open(full, O_CREAT | O_TRUNC | O_WRONLY, 0644);
    if (f < 0) {
        send_resp(ep_in, RC_GENERAL_ERROR, txid, NULL, 0);
        return;
    }
    unsigned char *chunk = malloc(IO_CHUNK);
    if (!chunk) {
        close(f);
        send_resp(ep_in, RC_GENERAL_ERROR, txid, NULL, 0);
        return;
    }
    bool ok = true;
    while (!mtp_stop) {
        if (!stream_until_short && rem == 0) break;
        size_t want = stream_until_short ? IO_CHUNK : (rem > IO_CHUNK ? IO_CHUNK : (size_t)rem);
        ssize_t n = read(ep_out, chunk, want);
        if (n <= 0) {
            if (stream_until_short) break;
            ok = false;
            break;
        }
        if (rw_all(f, chunk, (size_t)n, 1) != 0) {
            ok = false;
            break;
        }
        if (!stream_until_short) rem -= (uint64_t)n;
        else if ((size_t)n < want) break;
    }
    free(chunk);
    if (close(f) != 0) ok = false;
    send_resp(ep_in, ok ? RC_OK : RC_GENERAL_ERROR, txid, NULL, 0);
}

static void handle_delete_object(int ep_in, uint32_t txid, uint32_t handle)
{
    mtp_obj *o = find_obj(handle);
    if (!o) {
        send_resp(ep_in, RC_INVALID_OBJECT_HANDLE, txid, NULL, 0);
        return;
    }
    char full[PATH_MAX + 256];
    obj_full_path(o, full, sizeof(full));
    int rc = o->is_dir ? rmdir(full) : unlink(full);
    send_resp(ep_in, rc == 0 ? RC_OK : RC_GENERAL_ERROR, txid, NULL, 0);
}

int usb_mtp_receiver(const char *work_dir)
{
    signal(SIGTERM, on_sig);
    signal(SIGINT, on_sig);
    signal(SIGPIPE, SIG_IGN);

    char ep0_path[256], ep1_path[256], ep2_path[256], ready_path[256];
    snprintf(ep0_path, sizeof(ep0_path), "%s/ffs/ep0", work_dir);
    snprintf(ep1_path, sizeof(ep1_path), "%s/ffs/ep1", work_dir);
    snprintf(ep2_path, sizeof(ep2_path), "%s/ffs/ep2", work_dir);
    snprintf(ready_path, sizeof(ready_path), "%s/ready", work_dir);

    int ep0 = open(ep0_path, O_RDWR);
    if (ep0 < 0) { perror("mtp ep0"); return 1; }
    if (write(ep0, &descriptors, sizeof(descriptors)) != (ssize_t)sizeof(descriptors)) {
        /* Some vendor kernels backported the Reserved1=1 check. */
        struct mtp_fs_descs alt = descriptors;
        alt.os_compat.Reserved1 = 1;
        if (write(ep0, &alt, sizeof(alt)) != (ssize_t)sizeof(alt)) {
            perror("mtp desc");
            close(ep0);
            return 1;
        }
    }
    if (write(ep0, &strings, sizeof(strings)) != (ssize_t)sizeof(strings)) {
        perror("mtp strings");
        close(ep0);
        return 1;
    }
    int ep_out = open(ep1_path, O_RDONLY);
    int ep_in = open(ep2_path, O_WRONLY);
    if (ep_out < 0 || ep_in < 0) {
        perror("mtp eps");
        if (ep_out >= 0) close(ep_out);
        if (ep_in >= 0) close(ep_in);
        close(ep0);
        return 1;
    }
    int rf = open(ready_path, O_CREAT | O_TRUNC | O_WRONLY, 0600);
    if (rf >= 0) { ssize_t w = write(rf, "1\n", 2); (void)w; close(rf); }

    unsigned char cmd[64];
    while (!mtp_stop) {
        struct pollfd pfds[2] = {
            {.fd = ep0, .events = POLLIN},
            {.fd = ep_out, .events = POLLIN},
        };
        int pr = poll(pfds, 2, 500);
        if (pr <= 0) continue;

        if (pfds[0].revents & POLLIN) {
            struct usb_functionfs_event ev;
            ssize_t n = read(ep0, &ev, sizeof(ev));
            if (n == (ssize_t)sizeof(ev) && ev.type == FUNCTIONFS_SETUP) {
                /* Handle PTP class GetDeviceStatus (0x67) or ack vendor/class setup */
                if ((ev.u.setup.bRequestType & USB_DIR_IN) && ev.u.setup.bRequest == 0x67) {
                    unsigned char st[4] = {4, 0, 0x01, 0x20}; /* OK */
                    (void)write(ep0, st, 4);
                } else {
                    (void)read(ep0, NULL, 0);
                }
            }
        }
        if (!(pfds[1].revents & POLLIN)) continue;

        ssize_t n = read(ep_out, cmd, sizeof(cmd));
        if (n < 12) continue;
        uint16_t type = get_u16(cmd + 4);
        uint16_t op = get_u16(cmd + 6);
        uint32_t txid = get_u32(cmd + 8);
        if (type != MTP_TYPE_CMD) continue;
        size_t nparams = ((size_t)n - 12) / 4;
        uint32_t p[5] = {0};
        for (size_t i = 0; i < nparams && i < 5; ++i)
            p[i] = get_u32(cmd + 12 + i * 4);

        switch (op) {
        case OP_GET_DEVICE_INFO:
            handle_get_device_info(ep_in, txid);
            break;
        case OP_OPEN_SESSION:
            free_objects();
            session_open = true;
            send_resp(ep_in, RC_OK, txid, NULL, 0);
            break;
        case OP_CLOSE_SESSION:
            session_open = false;
            free_objects();
            send_resp(ep_in, RC_OK, txid, NULL, 0);
            break;
        case OP_GET_STORAGE_IDS: {
            mtp_buf b = {0};
            mb_u32(&b, 1);
            mb_u32(&b, MTP_STORAGE_ID);
            send_container(ep_in, MTP_TYPE_DATA, OP_GET_STORAGE_IDS, txid, b.data, b.len);
            send_resp(ep_in, RC_OK, txid, NULL, 0);
            free(b.data);
            break;
        }
        case OP_GET_STORAGE_INFO:
            handle_get_storage_info(ep_in, txid, p[0]);
            break;
        case OP_GET_NUM_OBJECTS: {
            uint32_t parent = p[2] ? p[2] : MTP_ROOT_PARENT;
            scan_dir_handles(parent);
            uint32_t cnt = 0;
            for (size_t i = 0; i < objs_len; ++i)
                if (objs[i].parent == parent) cnt++;
            send_resp(ep_in, RC_OK, txid, &cnt, 1);
            break;
        }
        case OP_GET_OBJECT_HANDLES:
            handle_get_object_handles(ep_in, txid, p[0], p[1], p[2]);
            break;
        case OP_GET_OBJECT_INFO:
            handle_get_object_info(ep_in, txid, p[0]);
            break;
        case OP_GET_OBJECT:
            handle_get_object(ep_in, txid, p[0], 0, 0, false);
            break;
        case OP_GET_PARTIAL_OBJECT:
            handle_get_object(ep_in, txid, p[0], (uint64_t)p[1], p[2], true);
            break;
        case OP_DELETE_OBJECT:
            handle_delete_object(ep_in, txid, p[0]);
            break;
        case OP_SEND_OBJECT_INFO:
            handle_send_object_info(ep_out, ep_in, txid, p[1]);
            break;
        case OP_SEND_OBJECT:
            handle_send_object(ep_out, ep_in, txid);
            break;
        case OP_GET_OBJ_PROPS_SUPP: {
            static const uint16_t props[] = {
                PROP_STORAGE_ID, PROP_OBJECT_FORMAT, PROP_PROTECTION,
                PROP_OBJECT_SIZE, PROP_OBJECT_FILENAME, PROP_DATE_MODIFIED,
                PROP_PARENT_OBJECT, PROP_PERSIST_UID, PROP_NAME,
            };
            mtp_buf b = {0};
            mb_u32(&b, (uint32_t)(sizeof(props) / sizeof(props[0])));
            for (size_t i = 0; i < sizeof(props) / sizeof(props[0]); ++i)
                mb_u16(&b, props[i]);
            send_container(ep_in, MTP_TYPE_DATA, OP_GET_OBJ_PROPS_SUPP, txid, b.data, b.len);
            send_resp(ep_in, RC_OK, txid, NULL, 0);
            free(b.data);
            break;
        }
        case OP_GET_OBJ_PROP_DESC:
            handle_get_obj_prop_desc(ep_in, txid, p[0]);
            break;
        case OP_GET_OBJ_PROP_VALUE:
            handle_get_obj_prop_value(ep_in, txid, p[0], p[1]);
            break;
        default:
            send_resp(ep_in, RC_OP_NOT_SUPPORTED, txid, NULL, 0);
            break;
        }
    }

    (void)session_open;
    free_objects();
    close(ep_out);
    close(ep_in);
    close(ep0);
    return 0;
}
#endif
