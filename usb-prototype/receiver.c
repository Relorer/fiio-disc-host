#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <termios.h>
#include <unistd.h>
#include <linux/usb/functionfs.h>

#define MAGIC 0x314f4946u
#define BLOCK 16384
#ifndef CARD
#define CARD "/tmp/sdcard"
#endif
static struct {
    uint32_t magic, op, offset, n;
    unsigned char data[BLOCK-16];
} pkt;
static uint32_t table[256], crc, total, done;
static int file = -1;
static char tmp[256], target[256];
static volatile sig_atomic_t stop;
static void quit(int sig) { (void)sig; stop = 1; }

static void cancel(void) {
    if (file >= 0) { close(file); file = -1; unlink(tmp); }
    done = total = 0;
}
static int all(int fd, void *p, size_t n, int send) {
    while (n && !stop) {
        ssize_t r = send ? write(fd,p,n) : read(fd,p,n);
        if (r <= 0) return -1;
        p = (char *)p + r;
        n -= r;
    }
    return n ? -1 : 0;
}
static int start(void) {
    cancel();
    if (!pkt.n || pkt.n > 160 || !pkt.offset || pkt.offset > 1073741824u) return 2;
    for (unsigned i=0; i<pkt.n; i++)
        if (pkt.data[i] < 32 || strchr("/\\:*?\"<>|", pkt.data[i])) return 2;
    pkt.data[pkt.n] = 0;
    struct statvfs space;
    if (statvfs(CARD,&space) || !space.f_frsize ||
        space.f_bavail < (pkt.offset + 16777216u) / space.f_frsize + 1) return 3;
    char dir[] = CARD "/USB-Inbox/Transfer-XXXXXX";
    if (mkdir(CARD "/USB-Inbox",0700) && errno != EEXIST) return 4;
    int parent = open(CARD "/USB-Inbox",O_RDONLY|O_DIRECTORY|O_NOFOLLOW);
    if (parent < 0) return 4;
    close(parent);
    if (!mkdtemp(dir)) return 4;
    snprintf(tmp,sizeof(tmp),"%s/.upload.part",dir);
    snprintf(target,sizeof(target),"%s/USB-%s",dir,pkt.data);
    file = open(tmp,O_WRONLY|O_EXCL|O_CREAT|O_NOFOLLOW,0600);
    if (file < 0) return 4;
    total = pkt.offset;
    crc = ~0u;
    printf("receiving %u bytes\n",total);
    return 0;
}
static int process(void) {
    if (pkt.magic != MAGIC) return 1;
    if (pkt.op == 1) { cancel(); return 0; }
    if (pkt.op == 2) return start();
    if (file < 0 || pkt.offset != done) return 1;
    if (pkt.op == 3) {
        if (!pkt.n || pkt.n > sizeof(pkt.data) || pkt.n > total-done) return 1;
        if (all(file,pkt.data,pkt.n,1)) return 4;
        for (unsigned i=0; i<pkt.n; i++)
            crc = table[(crc ^ pkt.data[i]) & 255] ^ (crc >> 8);
        done += pkt.n;
        return 0;
    }
    if (pkt.op != 4 || done != total || pkt.n != ~crc) return 5;
    int bad = fsync(file);
    if (close(file)) bad = 1;
    file = -1;
    if (bad || access(target,F_OK)==0 || rename(tmp,target)) { unlink(tmp); return 4; }
    printf("saved %u bytes crc=%08x\n",done,~crc);
    return 0;
}
static void session(int in, int out) {
    while (!stop && !all(in,&pkt,sizeof(pkt),0)) {
        int status = process();
        uint32_t ack[] = {MAGIC,status,done,pkt.op};
        if (status) { printf("error %d\n",status); cancel(); }
        if (all(out,ack,sizeof(ack),1)) break;
    }
    cancel();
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
    while (!stop && read(ctrl,&event,sizeof(event)) == sizeof(event)) {
        printf("ffs event %d\n",event.type);
        if (event.type == FUNCTIONFS_ENABLE) session(in,out);
        if (event.type == FUNCTIONFS_SETUP) {
            if (event.u.setup.bRequestType & 128) (void)read(ctrl,&event,0);
            else (void)write(ctrl,&event,0);
        }
    }
    return 0;
}
int main(int argc,char **argv) {
    setvbuf(stdout,NULL,_IONBF,0);
    struct sigaction action = {0};
    action.sa_handler = quit;
    sigaction(SIGTERM,&action,NULL);
    sigaction(SIGINT,&action,NULL);
    signal(SIGPIPE,SIG_IGN);
    for (unsigned i=0;i<256;i++) {
        unsigned c=i;
        for (int j=0;j<8;j++) c=(c>>1)^((c&1)?0xedb88320u:0);
        table[i]=c;
    }
    if (argc==1) return bulk();
    int first=1;
    while (!stop) {
        int fd=open(argv[1],O_RDWR|O_NOCTTY|O_NONBLOCK);
        struct termios t;
        if (fd<0 || tcgetattr(fd,&t)) { perror("tty"); return 1; }
        cfmakeraw(&t);
        t.c_cflag |= CLOCAL|CREAD;
        if (tcsetattr(fd,TCSANOW,&t) || fcntl(fd,F_SETFL,0)) return 1;
        if (first && ready()) return 1;
        first=0;
        session(fd,fd);
        close(fd);
        usleep(250000);
    }
    return 0;
}
