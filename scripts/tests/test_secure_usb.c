/* Native smoke test. Run in an empty private directory, never against a card. */
#include <assert.h>
#define DEVICE_PEM "./test.pem"
#define TEST_CARD "./card"
#define CARD TEST_CARD
#define USB_PAIRED_FLAG "./disc-usb-paired"
#include "secure_usb.c"
#include "usb_receiver.c"

static void save_cert(const char *path, const struct public_cert *info)
{
    assert(info->size > 0 && info->size < (int)sizeof(info->der));
    FILE *f = fopen(path, "wb");
    assert(f && fwrite(info->der,1,info->size,f)==(size_t)info->size);
    assert(!fclose(f));
}

/* Three real TLS connections to one socket, alternating domain and IP. */
static void handshakes(void)
{
    int listener = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in local = {.sin_family=AF_INET, .sin_addr.s_addr=htonl(INADDR_LOOPBACK)};
    socklen_t len = sizeof(local);
    assert(listener >= 0 && !bind(listener,(struct sockaddr *)&local,len));
    assert(!listen(listener,3) && !getsockname(listener,(struct sockaddr *)&local,&len));
    printf("%u\n",ntohs(local.sin_port));
    fflush(stdout);
    alarm(15);
    https = (http_server *)&listener;
    for (int i=0; i<3; ++i) {
        int fd = accept(listener,NULL,NULL);
        assert(fd >= 0 && tls_accept_client(fd));
        const struct public_cert *info = i == 1 ? &numeric : &domain;
        const char *name = i == 1 ? "127.0.0.1" : HOST_NAME;
        unsigned char data[2048];
        int n = secure_usb_cert(fd,name,data,sizeof(data));
        assert(n == info->size && !memcmp(data,info->der,n));
        assert(!secure_usb_cert(fd,"192.0.2.1",data,sizeof(data)));
        char display[208];
        secure_usb_display(i == 1 ? name : NULL,display,sizeof(display));
        assert(strstr(display,name) && strstr(display,info->fingerprint));
        assert(host_send(fd,data,n,0) == n);
        tls_finish();
        close(fd);
    }
    https = NULL;
    close(listener);
}

int main(int argc, char **argv)
{
    assert(init_tls());
    if (argc == 2 && !strcmp(argv[1],"serve")) {
        handshakes();
        return 0;
    }
    save_cert("test.cer",&domain);
    char saved[sizeof(domain.fingerprint)], serial[sizeof(serial_id)];
    strcpy(saved,domain.fingerprint);
    strcpy(serial,serial_id);
    /* A second attempted publication must never replace a trusted PEM. */
    X509 *other = X509_new();
    EVP_PKEY *other_key = EVP_PKEY_new();
    assert(other && other_key && !generate(other, other_key, NULL));
    X509_free(other);
    EVP_PKEY_free(other_key);
    assert(!ensure_ip_cert("bad,IP:192.0.2.20"));
    assert(ensure_ip_cert("192.0.2.10"));
    assert(X509_check_ip_asc(ip_cert,"192.0.2.10",0) == 1);
    assert(ensure_ip_cert("127.0.0.1"));
    assert(X509_check_ip_asc(ip_cert,"192.0.2.10",0) == 0);
    save_cert("ip.cer",&numeric);
    assert(!strcmp(saved,domain.fingerprint) && !strcmp(serial,serial_id));
    SSL_CTX_free(context);
    context = NULL;
    assert(init_tls() && !strcmp(saved,domain.fingerprint) && !strcmp(serial,serial_id));
    SSL_CTX_free(context);
    FILE *f;
    assert(!mkdir(TEST_CARD,0700));
    secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    pkt.magic = MAGIC;
    pkt.op = 2;
    assert(process()==6);
    pkt.op = 1;
    pkt.n = 64;
    assert(process()==6);
    memcpy(pkt.data,secret,64);
    assert(!process());
    assert(!bridge_ready);
    f = fopen(USB_PAIRED_FLAG, "r");
    assert(f && fgetc(f) == '2');
    fclose(f);
    pkt.op = 9;
    assert(!process() && bridge_ready);
    f = fopen(USB_PAIRED_FLAG, "r");
    assert(f && fgetc(f) == '1');
    fclose(f);
    assert(!unlink(USB_PAIRED_FLAG));
    assert(!mkdir(USB_PAIRED_FLAG,0700));
    bridge_ready = 0;
    assert(process() != 0 && !bridge_ready);
    assert(!rmdir(USB_PAIRED_FLAG));
    assert(!process() && bridge_ready);
    assert(!write_paired_state(0) && !bridge_ready);
    pkt.op = 2;
    pkt.offset = 9;
    strcpy((char *)pkt.data,"/../escape");
    pkt.n = strlen((char *)pkt.data);
    assert(process()==2);
    strcpy((char *)pkt.data,"/song.flac");
    pkt.n = strlen((char *)pkt.data);
    assert(!process());
    init_crc();
    pkt.op = 3;
    pkt.offset = 0;
    pkt.n = 9;
    memcpy(pkt.data,"123456789",9);
    assert(!process());
    pkt.op = 4;
    pkt.offset = 9;
    pkt.n = 123;
    assert(process()==5 && access(TEST_CARD "/song.flac",F_OK)!=0);
    pkt.n = 0xcbf43926u;
    assert(!process() && !access(TEST_CARD "/song.flac",F_OK));
    pkt.op = 5;
    strcpy((char *)pkt.data,"/song.flac");
    pkt.n = strlen((char *)pkt.data);
    assert(!process() && read_size == 9 && read_fd >= 0);
    close_read();
    return 0;
}
