#import <Foundation/Foundation.h>
#import <CommonCrypto/CommonDigest.h>
#import <xpc/xpc.h>
#import <Security/Security.h>
#include <unistd.h>
#include <sys/event.h>
#include <sys/file.h>
#include <fcntl.h>
#include "deadline.h"

// The private service must be sealed before its digest is built into this client.
static bool verified(xpc_connection_t peer) {
    NSURL *exe = [NSBundle.mainBundle.bundleURL URLByAppendingPathComponent:@"Contents/XPCServices/dev.packdeck.worker.xpc/Contents/MacOS/packdeck-worker"];
    NSData *data = [NSData dataWithContentsOfURL:exe options:NSDataReadingMappedIfSafe error:nil];
    if (!data.length || data.length > (32 << 20)) return false;
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
    NSMutableString *hex = [NSMutableString string];
    for (unsigned i = 0; i < sizeof digest; ++i) [hex appendFormat:@"%02x", digest[i]];
    if (![hex isEqualToString:@WORKER_SHA256]) return false;
    SecStaticCodeRef code = NULL;
    CFDictionaryRef info = NULL;
    if (SecStaticCodeCreateWithPath((__bridge CFURLRef)exe, kSecCSDefaultFlags, &code) ||
        SecStaticCodeCheckValidity(code, kSecCSStrictValidate, NULL) ||
        SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info)) return false;
    NSData *cdhash = (__bridge NSData *)CFDictionaryGetValue(info, kSecCodeInfoUnique);
    if (cdhash.length != 20) return false;
    NSMutableString *requirement = [NSMutableString stringWithString:@"cdhash H\""];
    const unsigned char *bytes = cdhash.bytes;
    for (unsigned i = 0; i < cdhash.length; ++i) [requirement appendFormat:@"%02x", bytes[i]];
    [requirement appendString:@"\""];
    CFRelease(info);
    CFRelease(code);
    return xpc_connection_set_peer_code_signing_requirement(peer, requirement.UTF8String) == 0;
}

int main(int argc, char **argv) {
    if (!deadline() || (argc != 2 && argc != 3) || getppid() != atoi(argv[1])) return 70;
    int lease = open(NSBundle.mainBundle.executablePath.fileSystemRepresentation, O_RDONLY | O_CLOEXEC);
    if (lease < 0 || flock(lease, LOCK_EX | LOCK_NB)) return 70;
    dispatch_source_t death = dispatch_source_create(DISPATCH_SOURCE_TYPE_PROC, getppid(), DISPATCH_PROC_EXIT,
        dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0));
    if (!death) return 70;
    dispatch_source_set_event_handler(death, ^{ _exit(70); });
    dispatch_resume(death);
    if (getppid() != atoi(argv[1])) return 70;
    xpc_connection_t peer = xpc_connection_create("dev.packdeck.worker", NULL);
    if (!peer || !verified(peer)) return 70;
    // Synchronous calls surface interruption as an error reply. A disconnect
    // alone never decides success: the original peer must exit cleanly.
    xpc_connection_set_event_handler(peer, ^(xpc_object_t event) {
        if (xpc_get_type(event) != XPC_TYPE_ERROR) _exit(70);
    });
    xpc_connection_resume(peer);
    xpc_object_t hello = xpc_dictionary_create(NULL, NULL, 0);
    xpc_dictionary_set_bool(hello, "ready", true);
    xpc_object_t ack = xpc_connection_send_message_with_reply_sync(peer, hello);
    if (xpc_get_type(ack) != XPC_TYPE_DICTIONARY || xpc_dictionary_get_uint64(ack, "policy") != 1) return 70;
    int queue = kqueue();
    pid_t service = xpc_connection_get_pid(peer);
    struct kevent watch[2];
    EV_SET(&watch[0], service, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT | NOTE_EXITSTATUS, 0, NULL);
    EV_SET(&watch[1], 1, EVFILT_WRITE, EV_ADD | EV_CLEAR, 0, 0, NULL);
    if (service <= 0 || queue < 0 || kevent(queue, watch, 2, NULL, 0, NULL) < 0) return 70;
    dispatch_semaphore_t exited = dispatch_semaphore_create(0);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        struct kevent event;
        while (kevent(queue, NULL, 0, &event, 1, NULL) == 1) {
            if (event.flags & EV_ERROR) _exit(70);
            if (event.filter == EVFILT_WRITE) {
                if (event.flags & EV_EOF) _exit(70);
                continue;
            }
            if (event.ident != service || !(event.fflags & NOTE_EXITSTATUS) || event.data != 0) _exit(72);
            dispatch_semaphore_signal(exited);
            return;
        }
        _exit(70);
    });
    if (argc == 3) {
        xpc_object_t probe = xpc_dictionary_create(NULL, NULL, 0);
        xpc_dictionary_set_string(probe, "canary", argv[2]);
        xpc_object_t answer = xpc_connection_send_message_with_reply_sync(peer, probe);
        if (xpc_get_type(answer) != XPC_TYPE_DICTIONARY) return 71;
        size_t count;
        const void *bytes = xpc_dictionary_get_data(answer, "result", &count);
        if (!bytes || count != 4 || memcmp(bytes, "PDOK", 4)) return 71;
        return dispatch_semaphore_wait(exited, DISPATCH_TIME_FOREVER) ? 71 : 0;
    }
    if (write(1, "PDL1", 4) != 4) return 70;
    NSMutableData *request = [NSMutableData data];
    char buf[8192];
    ssize_t n;
    while ((n = read(0, buf, sizeof buf)) > 0) {
        if (request.length + n > (5 << 20) + (256 << 10) + 8) return 70;
        [request appendBytes:buf length:n];
    }
    if (n < 0 || !request.length) return 70;
    xpc_object_t call = xpc_dictionary_create(NULL, NULL, 0);
    xpc_dictionary_set_data(call, "request", request.bytes, request.length);
    xpc_object_t reply = xpc_connection_send_message_with_reply_sync(peer, call);
    if (xpc_get_type(reply) != XPC_TYPE_DICTIONARY) return 72;
    size_t size;
    const void *result = xpc_dictionary_get_data(reply, "result", &size);
    if (!result || !size || size > (256 << 10) + 4) return 72;
    if (dispatch_semaphore_wait(exited, DISPATCH_TIME_FOREVER)) return 70;
    return write(1, result, size) == (ssize_t)size ? 0 : 72;
}
