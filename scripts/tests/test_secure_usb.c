/* Native smoke test. Run in an empty private directory, never against a card. */
#include <assert.h>
#define DEVICE_PEM "./test.pem"
#define TEST_CARD "./card"
#define CARD TEST_CARD
#define USB_PAIRED_FLAG "./disc-usb-paired"
#include "secure_usb.c"
#include "usb_receiver.c"

int main(void)
{
    assert(init_tls());
    assert(der_size > 0 && der_size < (int)sizeof(der));
    FILE *f = fopen("test.cer", "wb");
    assert(f && fwrite(der,1,der_size,f)==(size_t)der_size);
    assert(!fclose(f));
    char saved[sizeof(fingerprint)];
    strcpy(saved,fingerprint);
    /* A second attempted publication must never replace a trusted PEM. */
    X509 *other = X509_new();
    EVP_PKEY *other_key = EVP_PKEY_new();
    assert(other && other_key && !generate(other, other_key));
    X509_free(other);
    EVP_PKEY_free(other_key);
    SSL_CTX_free(context);
    context = NULL;
    assert(init_tls() && !strcmp(saved,fingerprint));
    SSL_CTX_free(context);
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
