#import <Foundation/Foundation.h>
#import <Security/Security.h>
#import <xpc/xpc.h>
#include <stdatomic.h>
#include <sys/resource.h>
#include <unistd.h>
#include <sandbox.h>
#include <sys/socket.h>
#include <fcntl.h>
#include <errno.h>
#include <crt_externs.h>
#include "deadline.h"

extern size_t packdeck_request(const void *, size_t, void *);
static atomic_bool connected;
static atomic_uint phase;

static bool confined(void) {
    SecCodeRef code = NULL;
    CFDictionaryRef info = NULL;
    if (SecCodeCopySelf(kSecCSDefaultFlags, &code) ||
        SecCodeCheckValidity(code, kSecCSStrictValidate, NULL) ||
        SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info)) return false;
    NSDictionary *rights = (__bridge NSDictionary *)CFDictionaryGetValue(info, kSecCodeInfoEntitlementsDict);
    BOOL exact = [rights isEqualToDictionary:@{ @"com.apple.security.app-sandbox": @YES }];
    CFRelease(info);
    CFRelease(code);
    struct rlimit memory = {192 << 20, 192 << 20};
    struct rlimit core = {0, 0};
    if (!exact || setrlimit(RLIMIT_AS, &memory) || setrlimit(RLIMIT_CORE, &core)) return false;
    char **environment = *_NSGetEnviron();
    while (environment && *environment) {
        char *name = strdup(*environment);
        char *split = name ? strchr(name, '=') : NULL;
        if (!split) return false;
        *split = 0;
        if (unsetenv(name)) return false;
        free(name);
        environment = *_NSGetEnviron();
    }
    // App Sandbox by itself still grants access to a persistent container.
    // If a second, computation-only sandbox cannot be installed, refuse.
    return sandbox_init(kSBXProfilePureComputation, SANDBOX_NAMED, NULL) == 0;
}

static bool denied(const char *canary) {
    if (open(canary, O_RDONLY) != -1 || (errno != EACCES && errno != EPERM)) return false;
    if (socket(AF_INET, SOCK_STREAM, 0) != -1 || (errno != EPERM && errno != EACCES)) return false;
    pid_t pid = fork();
    if (!pid) _exit(71);
    return pid < 0 && (errno == EPERM || errno == EACCES);
}

int main(void) {
    if (!deadline()) return 70;
    xpc_main(^(xpc_connection_t peer) {
        if (atomic_exchange(&connected, true) || xpc_connection_get_euid(peer) != geteuid()) _exit(70);
        if (xpc_connection_set_peer_team_identity_requirement(peer, "dev.packdeck.worker-client") != 0 || !confined()) _exit(70);
        xpc_connection_set_event_handler(peer, ^(xpc_object_t event) {
            if (xpc_get_type(event) != XPC_TYPE_DICTIONARY) _exit(70);
            xpc_object_t reply = xpc_dictionary_create_reply(event);
            if (!reply) _exit(70);
            unsigned step = atomic_fetch_add(&phase, 1);
            if (step == 0 && xpc_dictionary_get_bool(event, "ready")) {
                xpc_dictionary_set_uint64(reply, "policy", 1);
                xpc_connection_send_message(peer, reply);
                return;
            }
            if (step != 1) _exit(70);
            const char *canary = xpc_dictionary_get_string(event, "canary");
            if (canary) {
                if (!denied(canary)) _exit(71);
                xpc_dictionary_set_data(reply, "result", "PDOK", 4);
                xpc_connection_send_message(peer, reply);
                xpc_connection_send_barrier(peer, ^{ _exit(0); });
                return;
            }
            size_t len = 0;
            const void *data = xpc_dictionary_get_data(event, "request", &len);
            if (!data || !len || len > (5 << 20) + (256 << 10) + 8) _exit(70);
            // Keep connection invalidation live while interpreting the only request.
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
                size_t count;
                const void *bytes = xpc_dictionary_get_data(event, "request", &count);
                NSMutableData *out = [NSMutableData dataWithLength:(256 << 10) + 8];
                size_t used = packdeck_request(bytes, count, out.mutableBytes);
                if (!used) _exit(72);
                xpc_dictionary_set_data(reply, "result", out.bytes, used);
                xpc_connection_send_message(peer, reply);
                xpc_connection_send_barrier(peer, ^{ _exit(0); });
            });
        });
        xpc_connection_resume(peer);
    });
}
