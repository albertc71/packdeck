#import <Foundation/Foundation.h>
#import <CommonCrypto/CommonDigest.h>
#import <xpc/xpc.h>
#include <unistd.h>

// The private service must be sealed before its digest is built into this client.
static bool verified(void) {
    NSURL *exe = [NSBundle.mainBundle.bundleURL URLByAppendingPathComponent:@"Contents/XPCServices/dev.packdeck.worker.xpc/Contents/MacOS/packdeck-worker"];
    NSData *data = [NSData dataWithContentsOfURL:exe options:NSDataReadingMappedIfSafe error:nil];
    if (!data.length || data.length > (32 << 20)) return false;
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
    NSMutableString *hex = [NSMutableString string];
    for (unsigned i = 0; i < sizeof digest; ++i) [hex appendFormat:@"%02x", digest[i]];
    return [hex isEqualToString:@WORKER_SHA256];
}

int main(int argc, char **argv) {
    alarm(2);
    if (argc != 2 || getppid() != atoi(argv[1]) || !verified()) return 70;
    dispatch_source_t death = dispatch_source_create(DISPATCH_SOURCE_TYPE_PROC, getppid(), DISPATCH_PROC_EXIT,
        dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0));
    if (!death) return 70;
    dispatch_source_set_event_handler(death, ^{ _exit(70); });
    dispatch_resume(death);
    if (getppid() != atoi(argv[1])) return 70;
    xpc_connection_t peer = xpc_connection_create("dev.packdeck.worker", NULL);
    if (!peer) return 70;
    xpc_connection_set_event_handler(peer, ^(xpc_object_t event) { _exit(70); });
    xpc_connection_resume(peer);
    xpc_object_t hello = xpc_dictionary_create(NULL, NULL, 0);
    xpc_dictionary_set_bool(hello, "ready", true);
    xpc_object_t ack = xpc_connection_send_message_with_reply_sync(peer, hello);
    if (xpc_get_type(ack) != XPC_TYPE_DICTIONARY || xpc_dictionary_get_uint64(ack, "policy") != 1) return 70;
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
    return write(1, result, size) == (ssize_t)size ? 0 : 72;
}
