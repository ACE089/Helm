#import <Foundation/Foundation.h>
#include <stddef.h>

void *helm_power_begin_activity(const char *reason) {
    @autoreleasepool {
        NSString *text = (reason && reason[0] != '\0')
            ? [NSString stringWithUTF8String:reason]
            : @"Helm active work";
        if (!text || text.length == 0) {
            text = @"Helm active work";
        }
        // NSActivityUserInitiated disables idle system sleep and App Nap
        // while allowing the display to sleep normally.
        id<NSObject> activity = [[NSProcessInfo processInfo]
            beginActivityWithOptions:NSActivityUserInitiated
                              reason:text];
        if (!activity) return NULL;
        return (__bridge_retained void *)activity;
    }
}

void helm_power_end_activity(void *token) {
    if (!token) return;
    @autoreleasepool {
        id<NSObject> activity = (__bridge_transfer id<NSObject>)token;
        [[NSProcessInfo processInfo] endActivity:activity];
    }
}
