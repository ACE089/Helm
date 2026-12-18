#import <CFNetwork/CFNetwork.h>
#import <Foundation/Foundation.h>
#include <stdbool.h>
#include <stddef.h>
#include <string.h>

static bool write_proxy(NSDictionary *settings, CFStringRef enableKey, CFStringRef hostKey, CFStringRef portKey,
                        char *buf, size_t len) {
    if (!buf || len == 0) return false;
    buf[0] = '\0';
    NSNumber *enabled = settings[(__bridge id)enableKey];
    if (!enabled || !enabled.boolValue) return false;
    NSString *host = settings[(__bridge id)hostKey];
    NSNumber *port = settings[(__bridge id)portKey];
    if (![host isKindOfClass:[NSString class]] || host.length == 0 || !port || port.intValue <= 0) return false;
    NSString *trimmed = [host stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (trimmed.length == 0) return false;
    NSString *formattedHost = [trimmed containsString:@":"] && ![trimmed hasPrefix:@"["]
        ? [NSString stringWithFormat:@"[%@]", trimmed]
        : trimmed;
    NSString *url = [NSString stringWithFormat:@"http://%@:%d", formattedHost, port.intValue];
    const char *utf8 = url.UTF8String;
    if (!utf8 || strlen(utf8) + 1 > len) return false;
    strcpy(buf, utf8);
    return true;
}

bool helm_macos_system_proxy(char *http_buf, size_t http_len, char *https_buf, size_t https_len) {
    @autoreleasepool {
        NSDictionary *settings = CFBridgingRelease(CFNetworkCopySystemProxySettings());
        if (![settings isKindOfClass:[NSDictionary class]]) {
            if (http_buf && http_len > 0) http_buf[0] = '\0';
            if (https_buf && https_len > 0) https_buf[0] = '\0';
            return false;
        }
        bool hasHttp = write_proxy(settings, kCFNetworkProxiesHTTPEnable, kCFNetworkProxiesHTTPProxy,
                                   kCFNetworkProxiesHTTPPort, http_buf, http_len);
        bool hasHttps = write_proxy(settings, kCFNetworkProxiesHTTPSEnable, kCFNetworkProxiesHTTPSProxy,
                                    kCFNetworkProxiesHTTPSPort, https_buf, https_len);
        return hasHttp || hasHttps;
    }
}
