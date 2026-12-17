/* Fixed 4.03 connection-indicator operation using facilities already linked by the helper.
 * No debugger service, listener, attach, remote call, protection change or physical fallback.
 */
#include "rp_banner_sdk_policy.h"
#include "fw_spoof.h"
#include "kernel_rw_lock.h"
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <sys/sysctl.h>
#include <unistd.h>
#include "../third_party/sdk-crt/kernel.h" /* the helper's vendored SDK dynlib declarations */
#include "../third_party/sdk-crt/mdbg.h"

static const char module_name[]="Sce.Vsh.ShellUI.ReactNativeShellApp.dll.sprx";

static int unique_shellui(void) {
    int mib[4]={CTL_KERN,KERN_PROC,KERN_PROC_PROC,0},found=-1,count=0;
    size_t n=0;
    if (sysctl(mib,4,NULL,&n,NULL,0) || !n || n>1024*1024) return -1;
    const size_t capacity=n;
    unsigned char *records=malloc(n);
    if (!records) return -1;
    if (sysctl(mib,4,records,&n,NULL,0) || !n || n>capacity) { free(records);return -1; }
    size_t at=0;
    while (at<n) {
        int length=0,pid=0;
        if (n-at<sizeof length) { count=-1;break; }
        memcpy(&length,records+at,sizeof length);
        if (length<=0 || (size_t)length>n-at || length<447+11) { count=-1;break; }
        if (!memcmp(records+at+447,"SceShellUI",11)) {
            memcpy(&pid,records+at+72,sizeof pid);
            if (pid<=1) { count=-1;break; }
            found=pid;count++;
        }
        at+=(size_t)length;
    }
    free(records);
    return count==1 ? found : -1;
}
static uint32_t firmware(void *unused) { (void)unused;return fw_safe_kernel_version(); }

static int identify(void *unused,rp_banner_sdk_target *target) {
    (void)unused;
    int pid=unique_shellui();
    if (pid<=1 || pid==getpid()) return -1;
    unsigned int handle=0;
    dynlib_obj_t object;
    char path[256]={0};
    memset(&object,0,sizeof object);
    pthread_mutex_lock(&kernel_rw_lock);
    int rc=kernel_dynlib_handle(pid,module_name,&handle);
    if (!rc) rc=kernel_dynlib_obj(pid,handle,&object);
    if (!rc) rc=kernel_dynlib_path(pid,handle,path,sizeof path-1);
    pthread_mutex_unlock(&kernel_rw_lock);
    if (rc) return -1;
    const char *name=strrchr(path,'/');
    name=name ? name+1 : path;
    if (strcmp(name,module_name) || object.handle!=handle || !object.mapsize) return -1;
    /* Only mapbase/mapsize were established by the read-only hardware check. In particular,
     * do not interpret the SDK field labelled textsize on this firmware.
     */
    target->pid=pid;target->handle=handle;
    target->base=object.mapbase;target->mapped_size=object.mapsize;
    return 0;
}
static int read_callback(void *unused,const rp_banner_sdk_target *target,unsigned char *out) {
    (void)unused;
    if (target->pid<=1 || target->pid==getpid()) return -1;
    memset(out,0,RP_BANNER_SDK_BYTES);
    pthread_mutex_lock(&kernel_rw_lock);
    int rc=mdbg_copyout(target->pid,(unsigned long)(target->base+RP_BANNER_SDK_OFFSET),
                       out,RP_BANNER_SDK_BYTES);
    pthread_mutex_unlock(&kernel_rw_lock);
    return rc ? -1 : 0;
}
static int write_false(void *unused,const rp_banner_sdk_target *target) {
    (void)unused;
    static const unsigned char false_result[3]={0x45,0x31,0xf6};
    if (target->pid<=1 || target->pid==getpid()) return -1;
    /* One fixed three-byte request through the existing system interface. A refusal is
     * returned to the policy: never try a physical path or change target protections.
     */
    pthread_mutex_lock(&kernel_rw_lock);
    int rc=mdbg_copyin(target->pid,false_result,
                      (unsigned long)(target->base+RP_BANNER_SDK_OFFSET+32),sizeof false_result);
    pthread_mutex_unlock(&kernel_rw_lock);
    return rc ? -1 : 0;
}
static const rp_banner_sdk_ops operations={NULL,firmware,identify,read_callback,write_false};

int rp_banner_apply(void) { return rp_banner_sdk_run(&operations,1); }
const char *rp_banner_result(int rc) {
    switch (rc) {
    case RP_BANNER_READY:return "SDK target verified; no change made";
    case RP_BANNER_APPLIED:return "SDK applied and verified; connect P2 next";
    case RP_BANNER_ALREADY:return "Already active; no change made";
    case RP_BANNER_FIRMWARE:return "Unsupported/unknown firmware; skipped";
    case RP_BANNER_TARGET:return "SDK target not recognized; skipped";
    case RP_BANNER_CHANGED:return "SDK target changed; no write sent";
    case RP_BANNER_WRITE_UNCERTAIN:return "SDK write unconfirmed; STOP, do not retry";
    case RP_BANNER_VERIFY_FAILED:return "SDK verification failed; STOP, do not retry";
    default:return "SDK read unavailable/refused; skipped";
    }
}
