#ifdef DISC_USB
#include "secure_usb.h"
#include "disc_crc32.h"
#include "pathutil.h"
#include <limits.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <sys/prctl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>

#include <unistd.h>
#include <linux/usb/functionfs.h>

#define MAGIC 0x324f4946u
#define BLOCK 16384
#ifndef USB_PAIRED_FLAG
#define USB_PAIRED_FLAG "/tmp/disc-usb-paired"
#endif
#define HTTP_PROXY_MAX_RESP (17 * 1024 * 1024)
#ifdef CARD
static const char *card_root = CARD;
#undef CARD
#else
static const char *card_root = "/tmp/sdcard";
#endif
#define CARD card_root
static struct {
    uint32_t magic, op, offset, n;
    unsigned char data[16*BLOCK-16];
} pkt;
static disc_crc_table usb_crc;
static uint32_t crc;
static uint64_t total, done;
static int file = -1;
static int read_fd = -1;
static uint64_t read_size;
static char read_path[PATH_MAX];
static char tmp[PATH_MAX], target[PATH_MAX];
static const char *secret;
static int paired;
static int bridge_ready;
static volatile sig_atomic_t stop;
static void quit(int sig) { (void)sig; stop = 1; }

static int notify_ui = -1;

static int write_paired_state(int on) {
    if (on == 1 && bridge_ready && utimensat(AT_FDCWD, USB_PAIRED_FLAG, NULL, 0) == 0) return 0;
    bridge_ready = 0;
    int fd = open(USB_PAIRED_FLAG, O_CREAT | O_TRUNC | O_WRONLY, 0600);
    if (fd >= 0) {
        /* 2 = authenticated file transfers, 1 = verified web bridge. */
        char state = '0' + on;
        ssize_t n = write(fd, &state, 1);
        close(fd);
        if (n == 1) {
            bridge_ready = on == 1;
            if (notify_ui >= 0) {
                ssize_t sent;
                do { sent = write(notify_ui, &state, 1); } while (sent < 0 && errno == EINTR);
            }
            return 0;
        }
    }
    return 4;
}
static int all(int fd, void *p, size_t n, int send);
static int proxy_http(const unsigned char *req, uint32_t req_len, int out) {
    int sock = socket(AF_INET, SOCK_STREAM, 0);
    if (sock < 0) return 4;
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(getenv("DISC_HTTP_PORT") ? atoi(getenv("DISC_HTTP_PORT")) : 80);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    struct timeval tv = { .tv_sec = 5, .tv_usec = 0 };
    setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(sock, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    if (connect(sock, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        close(sock);
        return 4;
    }
    if (all(sock, (void *)req, req_len, 1)) {
        close(sock);
        return 4;
    }
    size_t cap = 65536, len = 0;
    unsigned char *resp = malloc(cap);
    if (!resp) { close(sock); return 4; }
    for (;;) {
        if (len + 16384 > cap) {
            if (cap >= HTTP_PROXY_MAX_RESP) { free(resp); close(sock); return 4; }
            size_t next_cap = cap * 2;
            if (next_cap > HTTP_PROXY_MAX_RESP) next_cap = HTTP_PROXY_MAX_RESP;
            unsigned char *grown = realloc(resp, next_cap);
            if (!grown) { free(resp); close(sock); return 4; }
            resp = grown;
            cap = next_cap;
        }
        ssize_t r = read(sock, resp + len, cap - len);
        if (r < 0) {
            if (errno == EINTR) continue;
            free(resp); close(sock); return 4;
        }
        if (r == 0) break;
        len += (size_t)r;
    }
    close(sock);
    uint32_t ack[] = {MAGIC, 0, (uint32_t)len, 8};
    int bad = all(out, ack, sizeof(ack), 1);
    if (!bad && len > 0) bad = all(out, resp, len, 1);
    free(resp);
    return bad ? -1 : 0;
}
static void close_read(void) {
    if (read_fd >= 0) { close(read_fd); read_fd = -1; }
    read_size = 0;
    read_path[0] = 0;
}
static void cancel(void) {
    if (file >= 0) { close(file); file = -1; unlink(tmp); }
    done = total = 0;
}
static int ensure_parent_dirs(char *full) {
    char *slash = strrchr(full, '/');
    if (!slash) return 0;
    *slash = 0;
    size_t root_len = strlen(CARD);
    for (char *p = full + root_len; *p; ++p) {
        if (*p == '/' && p > full + root_len) {
            *p = 0;
            if (mkdir(full, 0755) && errno != EEXIST) { *p = '/'; *slash = '/'; return -1; }
            *p = '/';
        }
    }
    int err = (mkdir(full, 0755) && errno != EEXIST) ? -1 : 0;
    *slash = '/';
    return err;
}
static int all(int fd, void *p, size_t n, int send) {
    while (n && !stop) {
        /* FunctionFS on the vendor kernel allocates a contiguous buffer per
         * write. Do not ask for a whole song chunk (or HTTP reply) at once.
         * BLOCK is a multiple of both FS and HS USB packet sizes. */
        size_t count = n > BLOCK ? BLOCK : n;
        ssize_t r = send ? write(fd,p,count) : read(fd,p,count);
        if (r < 0 && errno == EINTR) continue;
        if (r < 0 && !stop) perror(send ? "receiver write" : "receiver read");
        if (r <= 0) return -1;
        p = (char *)p + r;
        n -= r;
    }
    return n ? -1 : 0;
}
static int start_common(uint64_t size, const unsigned char *name, unsigned name_len) {
    cancel();
    if (!name_len || name_len >= PATH_MAX || !size) return 2;
    for (unsigned i=0; i<name_len; i++)
        if (name[i] < 32 || strchr("\\:*?\"<>|", name[i])) return 2;
    char path[PATH_MAX];
    memcpy(path, name, name_len);
    path[name_len] = 0;
    struct statvfs space;
    if (statvfs(CARD,&space) || !space.f_frsize) return 3;
    uint64_t need = (size + 16777216ULL) / (uint64_t)space.f_frsize + 1;
    if ((uint64_t)space.f_bavail < need) return 3;
    if (path[0]!='/' || strstr(path,"/.") || strstr(path,"//") ||
        !strncasecmp(path,"/apps/",6) || !pathutil_resolve(CARD,path,target,sizeof(target)))
        return 2;
    if (ensure_parent_dirs(target)) return 4;
    if (snprintf(tmp,sizeof(tmp),"%s.XXXXXX.part",target) >= (int)sizeof(tmp)) return 2;
    file = mkstemps(tmp,5);
    if (file < 0) return 4;
    total = size;
    crc = ~0u;
    printf("receiving %llu bytes\n",(unsigned long long)total);
    return 0;
}
static int start(void) {
    if (!pkt.n || pkt.n >= PATH_MAX || !pkt.offset) return 2;
    return start_common((uint64_t)pkt.offset, pkt.data, pkt.n);
}
static int start64(void) {
    if (!pkt.n || pkt.n >= PATH_MAX || pkt.n + 8 > sizeof(pkt.data)) return 2;
    uint64_t size = 0;
    for (int i = 0; i < 8; i++)
        size |= ((uint64_t)pkt.data[i]) << (i * 8);
    return start_common(size, pkt.data + 8, pkt.n);
}
static int open_read(void) {
    close_read();
    if (!pkt.n || pkt.n >= PATH_MAX) return 2;
    for (unsigned i=0; i<pkt.n; i++)
        if (pkt.data[i] < 32 || strchr("\\:*?\"<>|", pkt.data[i])) return 2;
    pkt.data[pkt.n] = 0;
    const char *path = (const char *)pkt.data;
    if (path[0]!='/' || strstr(path,"/.") || strstr(path,"//") ||
        !strncasecmp(path,"/apps/",6) || !pathutil_resolve(CARD,path,target,sizeof(target)))
        return 2;
    int fd = open(target, O_RDONLY);
    if (fd < 0) return 4;
    struct stat st;
    if (fstat(fd, &st) || !S_ISREG(st.st_mode) || st.st_size < 0 || (uint64_t)st.st_size > 0xffffffffULL) {
        close(fd);
        return 2;
    }
    read_fd = fd;
    read_size = (uint64_t)st.st_size;
    strncpy(read_path, path, sizeof(read_path) - 1);
    read_path[sizeof(read_path) - 1] = 0;
    return 0;
}
static int process(void) {
    if (pkt.magic != MAGIC) return 1;
    if (pkt.op == 1) {
        cancel();
        close_read();
        paired = pkt.n == 64 && !memcmp(pkt.data,secret,64);
        write_paired_state(paired ? 2 : 0);
        return paired ? 0 : 6;
    }
    if (!paired) return 6;
    if (pkt.op == 9) return write_paired_state(1);
    if (pkt.op == 5) return open_read();
    if (pkt.op == 2) return start();
    if (pkt.op == 7) return start64();
    if (file < 0 || pkt.offset != (uint32_t)done) return 1;
    if (pkt.op == 3) {
        if (!pkt.n || pkt.n > sizeof(pkt.data) || (uint64_t)pkt.n > total-done) return 1;
        if (all(file,pkt.data,pkt.n,1)) return 4;
        crc = disc_crc_feed(&usb_crc, crc, pkt.data, pkt.n);
        done += pkt.n;
        return 0;
    }
    if (pkt.op != 4 || done != total || pkt.n != ~crc) return 5;
    int bad = fsync(file);
    if (close(file)) bad = 1;
    file = -1;
    if (bad || rename(tmp,target)) { unlink(tmp); return 4; }
    printf("saved %llu bytes crc=%08x\n",(unsigned long long)done,~crc);
    return 0;
}
static void session(int in, int out) {
    paired = 0;
    unsigned char *pending = NULL;
    size_t pending_len = 0;
    while (!stop && !all(in,&pkt,BLOCK,0)) {
        if (paired && pkt.op != 1 && pkt.op != 9)
            utimensat(AT_FDCWD, USB_PAIRED_FLAG, NULL, 0);
        /* Direct file operations bypass HTTP. Ignore pairing and heartbeats. */
        if (paired && pkt.magic == MAGIC && pkt.op >= 2 && pkt.op <= 7) {
            if (utimensat(AT_FDCWD, USB_TRANSFER_FLAG, NULL, 0) < 0 && errno == ENOENT) {
                int marker = open(USB_TRANSFER_FLAG, O_WRONLY | O_CREAT | O_EXCL, 0600);
                if (marker >= 0) close(marker);
            }
        }
        // Keep individual FunctionFS reads small for the 4.4 UDC. One browser
        // transfer carries up to 16 aligned blocks, with a single acknowledgement.
        if (pkt.op == 3 || pkt.op == 8 || pkt.op == 10) {
            if (pkt.n > sizeof(pkt.data)) break;
            for (size_t i=BLOCK; i<pkt.n+16; i+=BLOCK)
                if (all(in,(unsigned char *)&pkt+i,BLOCK,0)) goto disconnected;
        }
        /* Op 10 stages the prefix of a large request. Only op 8 submits it. */
        if (pkt.op == 10) {
            int sstatus = 0;
            if (pkt.magic != MAGIC) sstatus = 1;
            else if (!paired) sstatus = 6;
            else if (!pkt.n || pending_len != pkt.offset || pending_len + pkt.n > HTTP_PROXY_MAX_RESP) sstatus = 1;
            else {
                unsigned char *grown = realloc(pending, pending_len + pkt.n);
                if (!grown) sstatus = 4;
                else {
                    pending = grown;
                    memcpy(pending + pending_len, pkt.data, pkt.n);
                    pending_len += pkt.n;
                }
            }
            if (sstatus) {
                free(pending);
                pending = NULL;
                pending_len = 0;
            }
            uint32_t ack[] = {MAGIC, (uint32_t)sstatus, sstatus ? 0 : (uint32_t)pending_len, 10};
            if (all(out, ack, sizeof(ack), 1)) break;
            continue;
        }
        if (pending && pkt.op != 8) {
            free(pending);
            pending = NULL;
            pending_len = 0;
        }
        if (pkt.op == 8) {
            int pstatus = 0;
            if (pkt.magic != MAGIC) pstatus = 1;
            else if (!paired) pstatus = 6;
            else if (!pkt.n || pkt.n > sizeof(pkt.data)) pstatus = 1;
            else {
                if (pending) {
                    if (pending_len + pkt.n != pkt.offset) {
                        free(pending);
                        pending = NULL;
                        pending_len = 0;
                        pstatus = 1;
                    } else {
                        unsigned char *grown = realloc(pending, pending_len + pkt.n);
                        if (!grown) {
                            free(pending);
                            pending = NULL;
                            pending_len = 0;
                            pstatus = 4;
                        } else {
                            pending = grown;
                            memcpy(pending + pending_len, pkt.data, pkt.n);
                        }
                    }
                }
                if (!pstatus) {
                    int prc = proxy_http(pending ? pending : pkt.data, pending_len + pkt.n, out);
                    free(pending);
                    pending = NULL;
                    pending_len = 0;
                    if (prc < 0) break;
                    if (prc == 0) continue;
                    pstatus = prc;
                }
            }
            free(pending);
            pending = NULL;
            pending_len = 0;
            uint32_t ack[] = {MAGIC, (uint32_t)pstatus, 0, 8};
            if (all(out, ack, sizeof(ack), 1)) break;
            continue;
        }
        if (pkt.op == 6) {
            uint32_t got = 0;
            int status = 0;
            if (pkt.magic != MAGIC) status = 1;
            else if (!paired) status = 6;
            else if (read_fd < 0 || !pkt.n || pkt.n > sizeof(pkt.data)) status = 1;
            else if (pkt.offset >= read_size) got = 0;
            else {
                uint64_t left = read_size - (uint64_t)pkt.offset;
                uint32_t want = (uint64_t)pkt.n > left ? (uint32_t)left : pkt.n;
                if (lseek(read_fd, (off_t)pkt.offset, SEEK_SET) < 0) status = 4;
                else {
                    while (got < want && !stop) {
                        ssize_t r = read(read_fd, pkt.data + got, want - got);
                        if (r < 0) { if (errno == EINTR) continue; status = 4; break; }
                        if (r == 0) break;
                        got += (uint32_t)r;
                    }
                }
            }
            uint32_t ack[] = {MAGIC, status, got, 6};
            if (all(out, ack, sizeof(ack), 1)) break;
            if (!status && got > 0 && all(out, pkt.data, got, 1)) break;
            continue;
        }
        int status = process();
        uint32_t ack_val = pkt.op == 5 ? (uint32_t)read_size : (uint32_t)done;
        uint32_t ack[] = {MAGIC,status,ack_val,pkt.op};
        if (status) { printf("error %d\n",status); if (pkt.op == 5) close_read(); else cancel(); }
        if (all(out,ack,sizeof(ack),1)) break;
    }
disconnected:
    free(pending);
    cancel();
    close_read();
    paired = 0;
    write_paired_state(0);
}

// Linux 4.4 FunctionFS expects version 1 and zero Reserved1 for OS descriptors.
#define USB_PAIR(size) {9,4,0,0,2,255,0,0,0, 7,5,1,2,size,0, 7,5,130,2,size,0}
#define FS_PACKET 64,0
#define HS_PACKET 0,2
#define PROP "DeviceInterfaceGUID"
#define GUID "{04D7F296-6A0A-4E17-AB94-7B7B599EBDA1}"
#define PLEN (14 + sizeof(PROP) + sizeof(GUID))
static const struct __attribute__((packed)) descriptors {
    uint32_t magic, length, flags, fs, hs, os;
    uint8_t full[23], high[23], compat[35], prop[11];
    uint32_t len, type;
    uint16_t namesize;
    char name[sizeof(PROP)];
    uint32_t datasize;
    char data[sizeof(GUID)];
} desc = {
    3,sizeof(struct descriptors),11,3,3,2,
    USB_PAIR(FS_PACKET), USB_PAIR(HS_PACKET),
    {0,35,0,0,0,1,0,4,0,1,0,0,0,'W','I','N','U','S','B'},
    {0,11+PLEN,0,0,0,1,0,5,0,1,0},
    PLEN,1,sizeof(PROP),PROP,sizeof(GUID),GUID
};
static int ready(void) {
    int fd = open("ready",O_CREAT|O_EXCL|O_WRONLY,0600);
    if (fd < 0) return 1;
    close(fd);
    puts("receiver ready");
    return 0;
}
static int bulk(void) {
    uint32_t strings[] = {2,16,0,0};
    int ctrl = open("ffs/ep0",O_RDWR);
    if (ctrl < 0) { perror("ep0"); return 1; }
    if (write(ctrl,&desc,sizeof(desc)) != sizeof(desc)) {
        // Some vendor kernels backported the Reserved1=1 check.
        perror("descriptors, retrying alternate reserved flag");
        struct descriptors alt = desc;
        alt.compat[12] = 1;
        if (write(ctrl,&alt,sizeof(alt)) != sizeof(alt)) { perror("descriptors"); return 1; }
    }
    if (write(ctrl,strings,16)!=16) { perror("strings"); return 1; }
    int in = open("ffs/ep1",O_RDONLY), out = open("ffs/ep2",O_WRONLY);
    if (in<0 || out<0 || ready()) { perror("endpoints"); return 1; }
    struct usb_functionfs_event event;
    int enabled = 0;
    while (!stop) {
        /* A failed bulk transfer does not necessarily disable FunctionFS.
         * Drain control events first, then accept a fresh authentication
         * on the existing endpoints, even without another ENABLE. */
        struct pollfd control = { .fd = ctrl, .events = POLLIN };
        int rc = poll(&control, 1, enabled ? 200 : -1);
        if (rc < 0 && errno == EINTR) continue;
        if (rc < 0 || stop) break;
        if (!rc) {
            session(in, out);
            continue;
        }
        if (!(control.revents & POLLIN) || read(ctrl,&event,sizeof(event)) != sizeof(event)) break;
        printf("ffs event %d\n",event.type);
        if (event.type == FUNCTIONFS_ENABLE) enabled = 1;
        if (event.type == FUNCTIONFS_DISABLE || event.type == FUNCTIONFS_UNBIND) {
            enabled = 0;
            write_paired_state(0);
        }
        if (event.type == FUNCTIONFS_SETUP) {
            /* Opposite-direction I/O stalls an unsupported control request.
             * FunctionFS reports a successful stall as EL2HLT. */
            ssize_t stall = (event.u.setup.bRequestType & 128)
                ? read(ctrl, &event, 0) : write(ctrl, &event, 0);
            if (stall < 0 && errno != EL2HLT && errno != EIDRM && !stop)
                perror("FunctionFS stall");
        }
    }
    return 0;
}
static void init_crc(void) {
    disc_crc_init(&usb_crc);
}

int usb_receiver(const char *token, int notify_fd) {
    notify_ui = notify_fd;
    /* Terminate on supervisor exit even if the UI process was interrupted. */
    if (prctl(PR_SET_PDEATHSIG,SIGTERM) || getppid()==1) return 1;
    if (getenv("DISC_SHARE_ROOT")) card_root = getenv("DISC_SHARE_ROOT");
    secret = token;
    setvbuf(stdout,NULL,_IONBF,0);
    struct sigaction action = {0};
    action.sa_handler = quit;
    sigaction(SIGTERM,&action,NULL);
    sigaction(SIGINT,&action,NULL);
    signal(SIGPIPE,SIG_IGN);
    init_crc();
    return bulk();
}
#endif
