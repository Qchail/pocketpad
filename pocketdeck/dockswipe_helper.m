// Native macOS Dock-swipe gesture helper for PocketDeck.
//
// Reads line commands from stdin so PocketDeck can stream a three-finger
// trackpad-style swipe (including live progress and release/cancel):
//
//   begin <h|v> <progress>
//   changed <progress>
//   end <progress>
//   cancel <progress>
//
// Each progress value is the accumulated gesture displacement (1.0 = one
// full Space). Positive horizontal progress moves to the Space on the left
// (fingers moving right); negative moves to the Space on the right.
//
// This uses the private HIDEvent/CGEvent route (required on recent macOS)
// that macOS itself uses for Dock swipe gestures, so the Space transition is
// interactive and animated instead of an instant Space switch.

#import <Foundation/Foundation.h>
#import <ApplicationServices/ApplicationServices.h>
#import <objc/runtime.h>
#import <dlfcn.h>
#import <mach/mach_time.h>
#import <unistd.h>
#import <stdio.h>
#import <stdlib.h>
#import <string.h>

@protocol PDDockHIDEvent <NSObject>
- (instancetype)initWithType:(uint32_t)type
                   timestamp:(uint64_t)timestamp
                    senderID:(uint64_t)senderID;
- (void)setOptions:(uint32_t)options;
- (void)setIntegerValue:(NSInteger)value forField:(uint32_t)field;
- (void)setDoubleValue:(double)value forField:(uint32_t)field;
- (void)appendEvent:(id)event;
@end

typedef void (*PDSetHIDEventFn)(CGEventRef, void *);

static const uint32_t kPDPhaseBegan = 1;
static const uint32_t kPDPhaseChanged = 2;
static const uint32_t kPDPhaseEnded = 4;
static const uint32_t kPDPhaseCancelled = 8;
static const uint32_t kPDPhaseShift = 24;

static const uint32_t kPDSenderID = 0xDEADF4C3;
static const uint32_t kPDTypeDockSwipe = 23;
static const uint32_t kPDTypeVelocity = 9;

static const uint32_t kPDMotionHorizontal = 1;
static const uint32_t kPDMotionVertical = 2;
static const uint32_t kPDFlavorDockPrimary = 3;

static Class gHIDEventClass = Nil;
static PDSetHIDEventFn gSetHIDEvent = NULL;

static double gOffset = 0.0;
static double gLastDelta = 0.0;
static int gAxis = kPDMotionHorizontal; // motion field value
static BOOL gActive = NO;

static uint32_t pd_field(uint32_t type, uint32_t index) {
    return (type << 16) | index;
}

static void pd_post(uint32_t phase) {
    id<PDDockHIDEvent> ev =
        [[gHIDEventClass alloc] initWithType:kPDTypeDockSwipe
                                   timestamp:mach_absolute_time()
                                    senderID:kPDSenderID];
    if (!ev) return;
    [ev setOptions:phase << kPDPhaseShift];
    [ev setIntegerValue:gAxis forField:pd_field(kPDTypeDockSwipe, 1)];
    [ev setIntegerValue:kPDFlavorDockPrimary forField:pd_field(kPDTypeDockSwipe, 5)];
    [ev setDoubleValue:gOffset forField:pd_field(kPDTypeDockSwipe, 2)];

    if (phase == kPDPhaseEnded || phase == kPDPhaseCancelled) {
        double velocity = gLastDelta * 100.0;
        if (velocity > 30.0) velocity = 30.0;
        if (velocity < -30.0) velocity = -30.0;
        id<PDDockHIDEvent> vel =
            [[gHIDEventClass alloc] initWithType:kPDTypeVelocity
                                       timestamp:mach_absolute_time()
                                        senderID:kPDSenderID];
        if (vel) {
            // macOS asserts velocityX == velocityY for Dock swipes.
            [vel setDoubleValue:velocity forField:pd_field(kPDTypeVelocity, 0)];
            [vel setDoubleValue:velocity forField:pd_field(kPDTypeVelocity, 1)];
            [vel setDoubleValue:0.0 forField:pd_field(kPDTypeVelocity, 2)];
            [ev appendEvent:vel];
        }
    }

    CGEventRef cg = CGEventCreate(NULL);
    if (!cg) return;
    CGEventSetType(cg, 30); // kCGSEventDockSwipe wrapper type
    CFTypeRef keep = CFBridgingRetain(ev);
    gSetHIDEvent(cg, (__bridge void *)ev);
    CGEventPost(kCGHIDEventTap, cg);
    CFRelease(cg);
    CFRelease(keep);
}

static void pd_begin(int axis_motion, double progress) {
    gAxis = axis_motion;
    gOffset = progress;
    gLastDelta = 0.0;
    gActive = YES;
    pd_post(kPDPhaseBegan);
}

static BOOL pd_advance(double progress, double *delta_out) {
    double delta = progress - gOffset;
    if (delta != 0.0) {
        gOffset = progress;
        gLastDelta = delta;
        if (delta_out) *delta_out = delta;
        return YES;
    }
    return NO;
}

int main(void) {
    @autoreleasepool {
        dlopen("/System/Library/Frameworks/IOKit.framework/IOKit",
               RTLD_NOW | RTLD_GLOBAL);
        dlopen("/System/Library/PrivateFrameworks/IOHIDFamily.framework/IOHIDFamily",
               RTLD_NOW | RTLD_GLOBAL);
        void *sky = dlopen(
            "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight",
            RTLD_NOW | RTLD_GLOBAL);
        gHIDEventClass = NSClassFromString(@"HIDEvent");
        gSetHIDEvent = sky ? (PDSetHIDEventFn)dlsym(sky, "SLEventSetIOHIDEvent") : NULL;
        if (!gHIDEventClass || !gSetHIDEvent) {
            fprintf(stderr, "dockswipe_helper: private gesture API unavailable\n");
            return 1;
        }

        char line[256];
        while (fgets(line, sizeof(line), stdin)) {
            char cmd[32];
            if (sscanf(line, "%31s", cmd) != 1) continue;

            if (strcmp(cmd, "begin") == 0) {
                char axis[8] = {0};
                double progress = 0.0;
                if (sscanf(line, "%*s %7s %lf", axis, &progress) != 2) continue;
                int motion = (axis[0] == 'v' || axis[0] == 'V')
                                 ? kPDMotionVertical
                                 : kPDMotionHorizontal;
                pd_begin(motion, progress);
            } else if (strcmp(cmd, "changed") == 0) {
                double progress = 0.0;
                if (!gActive || sscanf(line, "%*s %lf", &progress) != 1) continue;
                double delta = 0.0;
                if (pd_advance(progress, &delta)) {
                    pd_post(kPDPhaseChanged);
                }
            } else if (strcmp(cmd, "end") == 0 || strcmp(cmd, "cancel") == 0) {
                double progress = 0.0;
                double explicit_velocity = 0.0;
                if (!gActive) continue;
                int n = sscanf(line, "%*s %lf %lf", &progress, &explicit_velocity);
                if (n >= 1) {
                    pd_advance(progress, NULL);
                }
                if (n >= 2) {
                    // The caller computes exit velocity with real timing so
                    // holding still before lifting yields velocity 0.
                    double v = explicit_velocity;
                    if (v > 30.0) v = 30.0;
                    if (v < -30.0) v = -30.0;
                    gLastDelta = v / 100.0;
                }
                BOOL cancel = (cmd[0] == 'c');
                pd_post(cancel ? kPDPhaseCancelled : kPDPhaseEnded);
                // The Dock can miss a lone end event; dockswipe re-posts it
                // ~200 ms later to reliably settle the transition.
                usleep(200000);
                pd_post(cancel ? kPDPhaseCancelled : kPDPhaseEnded);
                gActive = NO;
                break;
            }
        }

        if (gActive) {
            // stdin closed while a gesture was in progress: cancel cleanly so
            // the desktop never stays stuck partway through a Space swipe.
            pd_post(kPDPhaseCancelled);
        }
    }
    return 0;
}
