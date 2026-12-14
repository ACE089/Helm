#import <AppKit/AppKit.h>
#import <UserNotifications/UserNotifications.h>

typedef void (*TaskClick)(const char *);
@interface HelmNotifications : NSObject <UNUserNotificationCenterDelegate>
@property(nonatomic) TaskClick click;
@end

@implementation HelmNotifications
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))complete {
    complete(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList);
}
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))complete {
    NSString *target = response.notification.request.content.userInfo[@"target"];
    if (target.length && [response.actionIdentifier isEqual:UNNotificationDefaultActionIdentifier]) {
        dispatch_async(dispatch_get_main_queue(), ^{
            [NSApp activateIgnoringOtherApps:YES];
            self.click(target.UTF8String);
        });
    }
    complete();
}
@end

static HelmNotifications *delegate;
void helm_install_notifications(TaskClick click) {
    if (!NSBundle.mainBundle.bundleIdentifier) return;
    delegate = [HelmNotifications new];
    delegate.click = click;
    UNUserNotificationCenter.currentNotificationCenter.delegate = delegate;
}

void helm_task_notification(const char *key, const char *title, bool backgroundOnly) {
    if (!delegate) return;
    NSString *target = [NSString stringWithUTF8String:key];
    NSString *heading = [NSString stringWithUTF8String:title];
    dispatch_async(dispatch_get_main_queue(), ^{
        if (backgroundOnly && NSApp.active) return;
        UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
        [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionBadge
            completionHandler:^(BOOL granted, NSError *error) {
                if (!granted || error) return;
                UNMutableNotificationContent *content = [UNMutableNotificationContent new];
                content.title = heading;
                content.userInfo = @{@"target": target};
                [center addNotificationRequest:[UNNotificationRequest requestWithIdentifier:target
                    content:content trigger:nil] withCompletionHandler:nil];
            }];
    });
}
