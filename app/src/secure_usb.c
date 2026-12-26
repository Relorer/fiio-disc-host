#ifdef DISC_USB
#include "secure_usb.h"
#include "openssl11.h"
#include "app.h"
#include "http_server.h"
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

/* Internal flash only. Neither the key nor the PEM is served from the TF share. */
#ifndef DEVICE_PEM
#define DEVICE_PEM "/usr/data/fiio-disc-host-tls.pem"
#endif
#define HOST_NAME "fiio-host.local"
static SSL_CTX *context;
static __thread SSL *connection __attribute__((tls_model("initial-exec")));
static http_server *https;
static unsigned char der[2048];
static int der_size;
static char fingerprint[180], token[65], serial_id[17];
static pthread_mutex_t guard = PTHREAD_MUTEX_INITIALIZER;
static pid_t launcher;
static pid_t storage_pid;
static const char launch_script[] =
#include "usb_launch.inc"
;
static const char storage_script[] =
#include "usb_mtp.inc"
;

static bool extension(X509 *cert, int nid, const char *value)
{
    X509_EXTENSION *ext = X509V3_EXT_conf_nid(NULL, NULL, nid, value);
    if (!ext) return false;
    int ok = X509_add_ext(cert, ext, -1);
    X509_EXTENSION_free(ext);
    return ok == 1;
}

static bool generate(X509 *cert, EVP_PKEY *key)
{
    EC_KEY *ec = EC_KEY_new_by_curve_name(415); /* prime256v1 */
    int ok = ec && EC_KEY_generate_key(ec) && EVP_PKEY_set1_EC_KEY(key, ec);
    EC_KEY_free(ec);
    unsigned int serial;
    if (!ok || RAND_bytes((unsigned char *)&serial, sizeof(serial)) != 1) return false;
    X509_NAME *subject = X509_get_subject_name(cert);
    if (!subject || !X509_set_version(cert, 2) ||
        !ASN1_INTEGER_set(X509_get_serialNumber(cert), (serial & 0x7fffffffu) | 1) ||
        !X509_gmtime_adj(X509_getm_notBefore(cert), -86400L) ||
        !X509_gmtime_adj(X509_getm_notAfter(cert), 365L*86400) ||
        !X509_set_pubkey(cert, key) ||
        !X509_NAME_add_entry_by_txt(subject, "CN", 0x1001, (const unsigned char *)HOST_NAME, -1,-1,0) ||
        !X509_set_issuer_name(cert, subject) ||
        !extension(cert, 87, "critical,CA:FALSE") ||
        !extension(cert, 83, "critical,digitalSignature") ||
        !extension(cert, 126, "serverAuth") ||
        !extension(cert, 85, "DNS:" HOST_NAME) ||
        X509_sign(cert, key, EVP_sha256()) <= 0) return false;

    int fd = open(DEVICE_PEM ".new", O_CREAT|O_TRUNC|O_WRONLY|O_NOFOLLOW|O_CLOEXEC, 0600);
    if (fd < 0) return false;
    FILE *f = fdopen(fd, "w");
    if (!f) { close(fd); return false; }
    ok = PEM_write_X509(f, cert) && PEM_write_PrivateKey(f,key,NULL,NULL,0,NULL,NULL) &&
         !fflush(f) && !fsync(fd);
    if (fclose(f) || !ok || rename(DEVICE_PEM ".new", DEVICE_PEM)) {
        unlink(DEVICE_PEM ".new");
        return false;
    }
    return true;
}

static void hex(char *dest, const unsigned char *src, unsigned len)
{
    for (unsigned i=0; i<len; ++i) sprintf(dest+2*i,"%02X",src[i]);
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
        if (X509_cmp_current_time(X509_getm_notAfter(cert)) < 0) {
            X509_free(cert); EVP_PKEY_free(key);
            cert = NULL; key = NULL;
        }
    } else if (errno != ENOENT) return false;
    if (!cert) {
        cert = X509_new();
        key = EVP_PKEY_new();
        if (!cert || !key || !generate(cert,key)) goto done;
    }
    context = SSL_CTX_new(TLS_server_method());
    unsigned char hash[64], *p = der;
    unsigned len;
    char sha1[41], sha256[65];
    /* SSL_CTRL_SET_MIN_PROTO_VERSION, TLS1_2_VERSION */
    if (!context || SSL_CTX_ctrl(context,123,0x0303,NULL) != 1 ||
        SSL_CTX_use_certificate(context,cert) != 1 || SSL_CTX_use_PrivateKey(context,key) != 1 ||
        SSL_CTX_check_private_key(context) != 1 ||
        X509_digest(cert,EVP_sha1(),hash,&len) != 1 || len != 20) goto done;
    hex(sha1,hash,20);
    if (X509_digest(cert,EVP_sha256(),hash,&len) != 1 || len!=32) goto done;
    hex(sha256,hash,32);
    hex(serial_id,hash,8);
    der_size = i2d_X509(cert,NULL);
    if (der_size<=0 || der_size>(int)sizeof(der) || i2d_X509(cert,&p)!=der_size) goto done;
    snprintf(fingerprint,sizeof(fingerprint),
             "SHA-1\n%.20s\n%s\nSHA-256\n%.16s\n%.16s\n%.16s\n%s",
             sha1,sha1+20,sha256,sha256+16,sha256+32,sha256+48);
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

const char *secure_usb_display(void)
{
    return https ? fingerprint : "HTTPS unavailable";
}

int secure_usb_cert(const unsigned char **data)
{
    pthread_mutex_lock(&guard);
    *data = der;
    int n = https ? der_size : 0;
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

void secure_usb_enable(bool on)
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
        http_server_stop(stop);
        return;
    }
    unsigned char random[32];
    if (!https && init_tls() && RAND_bytes(random,sizeof(random))==1) {
        hex(token,random,sizeof(random));
        https = http_server_start_secure(APP_SHARE_ROOT);
        if (https) {
            char path[64];
            snprintf(path,sizeof(path),"/proc/%ld/exe",(long)getpid());
            int auth[2];
            if (pipe2(auth,O_CLOEXEC)==0) {
                if (write(auth[1],token,64)==64) {
                    launcher=fork();
                    if (launcher==0) {
                        if (prctl(PR_SET_PDEATHSIG,SIGTERM) || getppid()==1) _exit(127);
                        if (dup2(auth[0],STDIN_FILENO)<0 || fcntl(STDIN_FILENO,F_SETFD,0)<0) _exit(127);
                        execl("/bin/sh","sh","-c",launch_script,"disc-usb",path,serial_id,(char *)NULL);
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

bool secure_usb_storage_active(void)
{
    pthread_mutex_lock(&guard);
    if (storage_pid > 0 && waitpid(storage_pid, NULL, WNOHANG) == storage_pid)
        storage_pid = 0;
    bool active = storage_pid > 0;
    pthread_mutex_unlock(&guard);
    return active;
}

void secure_usb_storage_set(bool on)
{
    if (on) {
        secure_usb_enable(false);
        pthread_mutex_lock(&guard);
        if (storage_pid > 0 && waitpid(storage_pid, NULL, WNOHANG) == storage_pid)
            storage_pid = 0;
        if (storage_pid <= 0) {
            char path[64];
            snprintf(path, sizeof(path), "/proc/%ld/exe", (long)getpid());
            storage_pid = fork();
            if (storage_pid == 0) {
                if (prctl(PR_SET_PDEATHSIG, SIGTERM) || getppid() == 1) _exit(127);
                execl("/bin/sh", "sh", "-c", storage_script, "disc-usb-mtp", path, serial_id, (char *)NULL);
                _exit(127);
            }
        }
        pthread_mutex_unlock(&guard);
        return;
    }

    pid_t pid;
    pthread_mutex_lock(&guard);
    pid = storage_pid;
    storage_pid = 0;
    pthread_mutex_unlock(&guard);
    if (pid > 0) {
        kill(pid, SIGTERM);
        while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {}
    }
}
#endif
