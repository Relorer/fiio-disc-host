#ifdef DISC_USB
#include "secure_usb.h"
#include <stdlib.h>
#include "openssl11.h"
#include "app.h"
#include "http_server.h"
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

/* Internal flash only. Neither the key nor the PEM is served from the TF share. */
#ifndef DEVICE_PEM
#define DEVICE_PEM "/usr/data/fiio-disc-host-tls.pem"
#endif
#define HOST_NAME "fiio-host.local"
#define IP_PEM DEVICE_PEM ".ip"
static SSL_CTX *context;
static __thread SSL *connection __attribute__((tls_model("initial-exec")));
static http_server *https;
struct public_cert {
    unsigned char der[2048];
    int size;
    char fingerprint[180];
};
static struct public_cert domain, numeric;
static X509 *ip_cert;
static EVP_PKEY *ip_key;
static char ip_address[INET_ADDRSTRLEN];
static char token[65], serial_id[17];
static pthread_mutex_t guard = PTHREAD_MUTEX_INITIALIZER;
static pid_t launcher;
/* Created before the servers start. Keep both ends for the app lifetime
 * so toggling HTTPS cannot invalidate the UI's poll descriptor. */
static int usb_events[2] = {-1, -1};

int secure_usb_events_init(void)
{
    if (pipe2(usb_events, O_NONBLOCK | O_CLOEXEC)) return -1;
    return usb_events[0];
}
static const char launch_script[] =
#include "usb_launch.inc"
;

static bool extension(X509 *cert, int nid, const char *value)
{
    X509_EXTENSION *ext = X509V3_EXT_conf_nid(NULL, NULL, nid, value);
    if (!ext) return false;
    int ok = X509_add_ext(cert, ext, -1);
    X509_EXTENSION_free(ext);
    return ok == 1;
}

static bool generate(X509 *cert, EVP_PKEY *key, const char *ip)
{
    char san[64];
    snprintf(san, sizeof(san), "%s:%s", ip ? "IP" : "DNS", ip ? ip : HOST_NAME);
    EC_KEY *ec = EC_KEY_new_by_curve_name(415); /* prime256v1 */
    int ok = ec && EC_KEY_generate_key(ec) && EVP_PKEY_set1_EC_KEY(key, ec);
    EC_KEY_free(ec);
    unsigned int serial;
    if (!ok || RAND_bytes((unsigned char *)&serial, sizeof(serial)) != 1) return false;
    X509_NAME *subject = X509_get_subject_name(cert);
    if (!subject || !X509_set_version(cert, 2) ||
        !ASN1_INTEGER_set(X509_get_serialNumber(cert), (serial & 0x7fffffffu) | 1) ||
        !X509_gmtime_adj(X509_getm_notBefore(cert), -86400L) ||
        !X509_gmtime_adj(X509_getm_notAfter(cert), 3650L*86400) ||
        !X509_set_pubkey(cert, key) ||
        !X509_NAME_add_entry_by_txt(subject, "CN", 0x1001, (const unsigned char *)(ip ? ip : HOST_NAME), -1,-1,0) ||
        !X509_set_issuer_name(cert, subject) ||
        !extension(cert, 87, "critical,CA:FALSE") ||
        !extension(cert, 83, "critical,digitalSignature") ||
        !extension(cert, 126, "serverAuth") ||
        !extension(cert, 85, san) ||
        X509_sign(cert, key, EVP_sha256()) <= 0) return false;

    char tmp[] = DEVICE_PEM ".XXXXXX";
    int fd = mkostemp(tmp, O_CLOEXEC);
    if (fd < 0) return false;
    FILE *f = fdopen(fd, "w");
    if (!f) { close(fd); unlink(tmp); return false; }
    ok = PEM_write_X509(f, cert) && PEM_write_PrivateKey(f,key,NULL,NULL,0,NULL,NULL) &&
         !fflush(f) && !fsync(fd);
    /* The original domain identity also owns the WebUSB serial. Never
     * replace it. Only the independent last-address slot can rotate. */
    if (fclose(f) || !ok || (ip ? rename(tmp, IP_PEM) : link(tmp, DEVICE_PEM))) ok = false;
    unlink(tmp);
    return ok;
}

static void hex(char *dest, const unsigned char *src, unsigned len)
{
    for (unsigned i=0; i<len; ++i) sprintf(dest+2*i,"%02X",src[i]);
}

static bool describe(X509 *cert, struct public_cert *info, char *serial)
{
    unsigned char hash[64], *p = info->der;
    unsigned len;
    char sha1[41], sha256[65];
    if (X509_digest(cert,EVP_sha1(),hash,&len) != 1 || len != 20) return false;
    hex(sha1,hash,20);
    if (X509_digest(cert,EVP_sha256(),hash,&len) != 1 || len != 32) return false;
    hex(sha256,hash,32);
    if (serial) hex(serial,hash,8);
    info->size = i2d_X509(cert,NULL);
    if (info->size <= 0 || info->size > (int)sizeof(info->der) || i2d_X509(cert,&p) != info->size)
        return false;
    snprintf(info->fingerprint,sizeof(info->fingerprint),
             "SHA-1\n%.20s\n%s\nSHA-256\n%.16s\n%.16s\n%.16s\n%s",
             sha1,sha1+20,sha256,sha256+16,sha256+32,sha256+48);
    return true;
}

/* Called under guard, on demand only. The address comes from the local
 * socket or the player's network interface, never from a client header. */
static bool ensure_ip_cert(const char *ip)
{
    struct in_addr addr;
    if (inet_pton(AF_INET, ip, &addr) != 1) return false;
    if (!strcmp(ip, ip_address)) return true;

    X509 *cert = NULL;
    EVP_PKEY *key = NULL;
    bool ok = false;
    if (!ip_cert) {
        FILE *f = fopen(IP_PEM, "r");
        if (f) {
            cert = PEM_read_X509(f,NULL,NULL,NULL);
            key = PEM_read_PrivateKey(f,NULL,NULL,NULL);
            fclose(f);
            if (!cert || !key || X509_check_private_key(cert,key) != 1) goto done;
            int match = X509_check_ip_asc(cert,ip,0);
            if (match < 0) goto done;
            if (!match) {
                X509_free(cert);
                EVP_PKEY_free(key);
                cert = NULL;
                key = NULL;
            }
        } else if (errno != ENOENT) return false;
    }
    if (!cert) {
        cert = X509_new();
        key = EVP_PKEY_new();
        if (!cert || !key || !generate(cert,key,ip)) goto done;
    }
    struct public_cert info = {0};
    if (!describe(cert,&info,NULL)) goto done;
    X509_free(ip_cert);
    EVP_PKEY_free(ip_key);
    ip_cert = cert;
    ip_key = key;
    numeric = info;
    snprintf(ip_address,sizeof(ip_address),"%s",ip);
    ok = true;
done:
    if (!ok) {
        X509_free(cert);
        EVP_PKEY_free(key);
    }
    return ok;
}

static bool socket_address(int fd, char ip[INET_ADDRSTRLEN])
{
    struct sockaddr_in local;
    socklen_t len = sizeof(local);
    return !getsockname(fd,(struct sockaddr *)&local,&len) && local.sin_family == AF_INET &&
           inet_ntop(AF_INET,&local.sin_addr,ip,INET_ADDRSTRLEN) != NULL;
}

/* RFC 6066: browsers omit host_name SNI for an IP literal. Change
 * credentials on the individual handshake, leaving the shared context alone. */
static int select_certificate(SSL *ssl, void *unused)
{
    (void)unused;
    const char *name = SSL_get_servername(ssl,0);
    if (name && !strcasecmp(name,HOST_NAME)) return 1;
    char ip[INET_ADDRSTRLEN];
    if (!socket_address(SSL_get_fd(ssl),ip)) return 0;
    if (name && strcmp(name,ip)) return 1;
    pthread_mutex_lock(&guard);
    bool ok = ensure_ip_cert(ip) && SSL_use_certificate(ssl,ip_cert) == 1 &&
              SSL_use_PrivateKey(ssl,ip_key) == 1 && SSL_check_private_key(ssl) == 1;
    pthread_mutex_unlock(&guard);
    return ok;
}

static bool init_tls(void)
{
    if (context) return true;
    FILE *f = fopen(DEVICE_PEM,"r");
    X509 *cert = NULL;
    EVP_PKEY *key = NULL;
    bool ok = false;
    if (f) {
        cert = PEM_read_X509(f,NULL,NULL,NULL);
        key = PEM_read_PrivateKey(f,NULL,NULL,NULL);
        fclose(f);
        if (!cert || !key) goto done;
        /* Clock jumps and expiry must never silently change the trusted
         * certificate, its private key or the WebUSB serial number. */
    } else if (errno != ENOENT) return false;
    if (!cert) {
        cert = X509_new();
        key = EVP_PKEY_new();
        if (!cert || !key || !generate(cert,key,NULL)) goto done;
    }
    context = SSL_CTX_new(TLS_server_method());
    /* SSL_CTRL_SET_MIN_PROTO_VERSION, TLS1_2_VERSION */
    if (!context || SSL_CTX_ctrl(context,123,0x0303,NULL) != 1 ||
        SSL_CTX_use_certificate(context,cert) != 1 || SSL_CTX_use_PrivateKey(context,key) != 1 ||
        SSL_CTX_check_private_key(context) != 1 || !describe(cert,&domain,serial_id)) goto done;
    SSL_CTX_set_cert_cb(context,select_certificate,NULL);
    ok = true;
done:
    if (!ok) { SSL_CTX_free(context); context=NULL; }
    X509_free(cert);
    EVP_PKEY_free(key);
    return ok;
}

bool tls_active(void) { return connection != NULL; }
bool tls_accept_client(int fd)
{
    connection = SSL_new(context);
    return connection && SSL_set_fd(connection,fd)==1 && SSL_accept(connection)==1;
}
void tls_finish(void)
{
    if (connection) {
        SSL_shutdown(connection);
        SSL_free(connection);
        connection=NULL;
    }
}
ssize_t host_recv(int fd, void *data, size_t size, int flags)
{
    return connection ? SSL_read(connection,data,(int)size) : recv(fd,data,size,flags);
}
ssize_t host_send(int fd, const void *data, size_t size, int flags)
{
    return connection ? SSL_write(connection,data,(int)size) : send(fd,data,size,flags);
}

void secure_usb_display(const char *ip, char *out, size_t size)
{
    pthread_mutex_lock(&guard);
    if (!https || (ip && !ensure_ip_cert(ip)))
        snprintf(out,size,"HTTPS unavailable");
    else
        snprintf(out,size,"%s\n%s",ip ? ip : HOST_NAME,ip ? numeric.fingerprint : domain.fingerprint);
    pthread_mutex_unlock(&guard);
}

int secure_usb_cert(int fd, const char *host, unsigned char *data, size_t capacity)
{
    char local[INET_ADDRSTRLEN];
    struct in_addr addr;
    int n = 0;
    pthread_mutex_lock(&guard);
    const struct public_cert *info = &domain;
    if (!https) goto done;
    if (inet_pton(AF_INET,host,&addr) == 1) {
        if (!socket_address(fd,local)) goto done;
        if (!strcmp(host,local)) {
            if (!ensure_ip_cert(local)) goto done;
        } else if (strcmp(local,"127.0.0.1") || strcmp(host,ip_address)) {
            /* The USB bridge can request an already active IP certificate
             * over loopback, but cannot select a new address. */
            goto done;
        }
        info = &numeric;
    }
    if ((size_t)info->size <= capacity) {
        n = info->size;
        memcpy(data,info->der,n);
    }
done:
    pthread_mutex_unlock(&guard);
    return n;
}

bool secure_usb_status(char *out, size_t size, bool secure)
{
    pthread_mutex_lock(&guard);
    if (launcher>0 && waitpid(launcher,NULL,WNOHANG)==launcher) launcher=0;
    bool enabled = https != NULL;
    snprintf(out,size,"{\"enabled\":%s,\"serial\":\"%s\",\"token\":\"%s\"}",
             enabled?"true":"false", enabled ? serial_id:"", secure && launcher>0 ? token:"");
    pthread_mutex_unlock(&guard);
    return enabled;
}

bool secure_usb_authorized(int fd, const char *value)
{
    struct sockaddr_in peer;
    socklen_t len = sizeof(peer);
    if (getpeername(fd, (struct sockaddr *)&peer, &len) ||
        peer.sin_family != AF_INET || peer.sin_addr.s_addr != htonl(INADDR_LOOPBACK))
        return false;
    pthread_mutex_lock(&guard);
    bool ok = launcher > 0 && token[0] && !strcmp(token, value);
    pthread_mutex_unlock(&guard);
    return ok;
}

void secure_usb_enable(bool on, const char *root, int port)
{
    pthread_mutex_lock(&guard);
    if (!on) {
        http_server *stop = https;
        https = NULL;
        pid_t pid = launcher;
        launcher=0;
        token[0]=0;
        pthread_mutex_unlock(&guard);
        if (pid>0) {
            kill(pid,SIGTERM);
            while (waitpid(pid,NULL,0)<0 && errno==EINTR) {}
        }
        unlink("/tmp/disc-usb-paired");
        http_server_stop(stop);
        return;
    }
    unsigned char random[32];
    if (!https && init_tls() && RAND_bytes(random,sizeof(random))==1) {
        unlink("/tmp/disc-usb-paired");
        hex(token,random,sizeof(random));
        https = http_server_start_secure(root);
        if (https) {
            char port_text[16];
            snprintf(port_text, sizeof(port_text), "%d", port);
            setenv("DISC_HTTP_PORT", port_text, 1);
            setenv("DISC_SHARE_ROOT", root, 1);
            char path[64];
            snprintf(path,sizeof(path),"/proc/%ld/exe",(long)getpid());
            int auth[2];
            if (pipe2(auth,O_CLOEXEC)==0) {
                if (write(auth[1],token,64)==64) {
                    launcher=fork();
                    if (launcher==0) {
                        if (prctl(PR_SET_PDEATHSIG,SIGTERM) || getppid()==1) _exit(127);
                        if (dup2(auth[0],STDIN_FILENO)<0 || fcntl(STDIN_FILENO,F_SETFD,0)<0) _exit(127);
                        /* usb_launch.sh already uses fd 3 for the token. */
                        bool notify = usb_events[1] >= 0 && dup2(usb_events[1], 4) >= 0 &&
                                      fcntl(4, F_SETFD, 0) == 0;
                        execl("/bin/sh","sh","-c",launch_script,"disc-usb",path,serial_id,
                              notify ? "--notify" : "", (char *)NULL);
                        _exit(127);
                    }
                }
                close(auth[0]);
                close(auth[1]);
            }
        }
    }
    pthread_mutex_unlock(&guard);
}
#endif
