// *****************************************************************************
// Copyright (C) 2026 Qaap and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Native macOS helper compiled lazily with `clang` and cached by SHA-256 in `~/.qaap/devices/bin/`.
 *
 * Modes:
 *   1. `ios <udid> <fps> <maxEdge> <qualityPercent>`:
 *      Streams live JPEG frames directly from CoreSimulator's IOSurface via Metal/AppleJPEG (~3 ms/frame,
 *      0% CPU when idle via IOSurfaceGetSeed) and dispatches sub-2ms touch/swipe/home events directly
 *      through SimulatorKit's SimDeviceLegacyHIDClient (IndigoHIDTargetHardware = 0x32).
 *   2. `android-jpeg <maxEdge> <qualityPercent>`:
 *      Persistent stdin->stdout hardware JPEG encoder for Android raw `adb exec-out screencap` RGBA frames.
 *   3. `android-h264 <maxEdge> <qualityPercent> [maxFps]`:
 *      Continuous Annex-B H.264 stream (`adb exec-out screenrecord --output-format=h264 -`) decoded via
 *      Apple VideoToolbox + Metal/AppleJPEG (~27-30 FPS, 0% CPU when idle).
 *
 * Every framed packet written to stdout has a 16-byte big-endian header:
 *   [uint32 magic = 0x51414652 ('QAFR')][uint32 jpegLen][uint32 width][uint32 height][jpegLen bytes]
 */
export const QAAP_DEVICE_NATIVE_BRIDGE_SOURCE = String.raw`
#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreImage/CoreImage.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <ImageIO/ImageIO.h>
#import <IOSurface/IOSurface.h>
#import <Metal/Metal.h>
#import <VideoToolbox/VideoToolbox.h>
#import <dlfcn.h>
#import <objc/message.h>
#import <objc/runtime.h>
#import <signal.h>
#import <stdatomic.h>
#import <sys/select.h>
#import <unistd.h>

static const uint32_t QAFR_MAGIC = 0x51414652u;
static const uint32_t INDIGO_TARGET_HARDWARE = 0x32u;
static const uint32_t MAX_ANDROID_PAYLOAD = 64u * 1024u * 1024u;

typedef void *(*IndigoHIDMessageForMouseNSEventFn)(
    const CGPoint *point0,
    const CGPoint *point1,
    uint32_t target,
    uint64_t nsEventType,
    uint64_t edge,
    double screenWidth,
    double screenHeight
);
typedef void *(*IndigoHIDMessageForButtonFn)(uint32_t buttonSource, uint32_t eventType, uint32_t target);

static IndigoHIDMessageForMouseNSEventFn fnMouse = NULL;
static IndigoHIDMessageForButtonFn fnButton = NULL;

static BOOL writeAll(int fd, const uint8_t *buf, size_t len) {
    size_t offset = 0;
    while (offset < len) {
        ssize_t n = write(fd, buf + offset, len - offset);
        if (n < 0) {
            if (errno == EINTR) continue;
            return NO;
        }
        if (n == 0) return NO;
        offset += (size_t)n;
    }
    return YES;
}

static BOOL readAll(int fd, uint8_t *buf, size_t len) {
    size_t offset = 0;
    while (offset < len) {
        ssize_t n = read(fd, buf + offset, len - offset);
        if (n < 0) {
            if (errno == EINTR) continue;
            return NO;
        }
        if (n == 0) return NO;
        offset += (size_t)n;
    }
    return YES;
}

static void putBE32(uint8_t *dst, uint32_t value) {
    dst[0] = (uint8_t)((value >> 24) & 0xffu);
    dst[1] = (uint8_t)((value >> 16) & 0xffu);
    dst[2] = (uint8_t)((value >> 8) & 0xffu);
    dst[3] = (uint8_t)(value & 0xffu);
}

static uint32_t getBE32(const uint8_t *src) {
    return ((uint32_t)src[0] << 24) | ((uint32_t)src[1] << 16) | ((uint32_t)src[2] << 8) | (uint32_t)src[3];
}

static uint32_t getLE32(const uint8_t *src) {
    return (uint32_t)src[0] | ((uint32_t)src[1] << 8) | ((uint32_t)src[2] << 16) | ((uint32_t)src[3] << 24);
}

static BOOL writeFramePacket(NSData *jpeg, uint32_t nativeWidth, uint32_t nativeHeight) {
    uint8_t header[16];
    uint32_t len = jpeg ? (uint32_t)jpeg.length : 0u;
    putBE32(header, QAFR_MAGIC);
    putBE32(header + 4, len);
    putBE32(header + 8, nativeWidth);
    putBE32(header + 12, nativeHeight);
    if (!writeAll(STDOUT_FILENO, header, sizeof(header))) return NO;
    if (len > 0 && !writeAll(STDOUT_FILENO, (const uint8_t *)jpeg.bytes, len)) return NO;
    return YES;
}

static NSString *developerDir(void) {
    NSDictionary *env = NSProcessInfo.processInfo.environment;
    id rawDev = env[@"DEVELOPER_DIR"];
    if ([rawDev isKindOfClass:NSString.class] && ((NSString *)rawDev).length > 0) {
        return (NSString *)rawDev;
    }
    NSString *defaultXcode = @"/Applications/Xcode.app/Contents/Developer";
    if (access(defaultXcode.UTF8String, R_OK | X_OK) == 0) {
        return defaultXcode;
    }
    NSTask *task = [[NSTask alloc] init];
    task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/xcode-select"];
    task.arguments = @[@"-p"];
    NSPipe *pipe = [NSPipe pipe];
    task.standardOutput = pipe;
    task.standardError = [NSPipe pipe];
    if ([task launchAndReturnError:nil]) {
        [task waitUntilExit];
        NSData *data = [pipe.fileHandleForReading readDataToEndOfFile];
        NSString *out = [[[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding]
            stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        if (out.length > 0) return out;
    }
    return defaultXcode;
}

static BOOL loadFrameworks(NSString *devDir) {
    if (!dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW | RTLD_GLOBAL)) {
        fprintf(stderr, "CoreSimulator load failed: %s\n", dlerror());
        return NO;
    }
    NSString *simKitPath = [devDir stringByAppendingPathComponent:@"Library/PrivateFrameworks/SimulatorKit.framework/SimulatorKit"];
    void *simKit = dlopen(simKitPath.UTF8String, RTLD_NOW | RTLD_GLOBAL);
    if (!simKit) {
        fprintf(stderr, "SimulatorKit load failed: %s\n", dlerror());
        return NO;
    }
    fnMouse = (IndigoHIDMessageForMouseNSEventFn)dlsym(simKit, "IndigoHIDMessageForMouseNSEvent");
    fnButton = (IndigoHIDMessageForButtonFn)dlsym(simKit, "IndigoHIDMessageForButton");
    return fnMouse != NULL && fnButton != NULL;
}

static id findDevice(NSString *devDir, NSString *udidStr) {
    Class ctxClass = NSClassFromString(@"SimServiceContext");
    if (!ctxClass) return nil;
    NSError *err = nil;
    id ctx = ((id (*)(id, SEL, id, NSError **))objc_msgSend)(
        ctxClass, NSSelectorFromString(@"serviceContextForDeveloperDir:error:"), devDir, &err);
    if (!ctx) return nil;
    id deviceSet = ((id (*)(id, SEL, NSError **))objc_msgSend)(
        ctx, NSSelectorFromString(@"defaultDeviceSetWithError:"), &err);
    if (!deviceSet) return nil;
    NSDictionary *devices = ((id (*)(id, SEL))objc_msgSend)(deviceSet, NSSelectorFromString(@"devicesByUDID"));
    NSUUID *uuid = [[NSUUID alloc] initWithUUIDString:udidStr];
    return uuid ? devices[uuid] : nil;
}

/*
 * A device can expose several SimScreen descriptors that answer framebufferSurface. Only some of them have a
 * surface at any moment (the first one is nil on iOS 26), so a descriptor is accepted only when its surface is
 * non-nil right now. Among those, the main display class (displayClass == 0, when the selector exists) wins;
 * otherwise the largest surface wins. Returns nil while no descriptor has a surface, so callers keep polling.
 */
static id findDisplayDescriptor(id device) {
    id io = ((id (*)(id, SEL))objc_msgSend)(device, NSSelectorFromString(@"io"));
    if (!io) return nil;
    NSArray *ports = ((id (*)(id, SEL))objc_msgSend)(io, NSSelectorFromString(@"ioPorts"));
    SEL descSel = NSSelectorFromString(@"descriptor");
    SEL fbSel = NSSelectorFromString(@"framebufferSurface");
    SEL dcSel = NSSelectorFromString(@"displayClass");
    id bestMain = nil;
    unsigned long long bestMainArea = 0;
    id bestAny = nil;
    unsigned long long bestAnyArea = 0;
    for (id port in ports) {
        id desc = ((id (*)(id, SEL))objc_msgSend)(port, descSel);
        if (!desc || ![desc respondsToSelector:fbSel]) continue;
        id surface = ((id (*)(id, SEL))objc_msgSend)(desc, fbSel);
        if (!surface) continue;
        IOSurfaceRef ref = (__bridge IOSurfaceRef)surface;
        unsigned long long area = (unsigned long long)IOSurfaceGetWidth(ref) * (unsigned long long)IOSurfaceGetHeight(ref);
        if (area == 0) continue;
        if (!bestAny || area > bestAnyArea) {
            bestAny = desc;
            bestAnyArea = area;
        }
        BOOL isMainClass = [desc respondsToSelector:dcSel]
            && ((unsigned short (*)(id, SEL))objc_msgSend)(desc, dcSel) == 0;
        if (isMainClass && (!bestMain || area > bestMainArea)) {
            bestMain = desc;
            bestMainArea = area;
        }
    }
    return bestMain ?: bestAny;
}

static void sendHidMessage(id hid, dispatch_queue_t q, void *msg) {
    if (!hid || !msg) return;
    ((void (*)(id, SEL, void *, BOOL, dispatch_queue_t, void (^)(NSError *)))objc_msgSend)(
        hid,
        NSSelectorFromString(@"sendWithMessage:freeWhenDone:completionQueue:completion:"),
        msg,
        YES,
        q,
        nil
    );
}

static double clampUnit(double value) {
    if (!isfinite(value)) return 0.5;
    if (value < 0.0) return 0.0;
    if (value > 1.0) return 1.0;
    return value;
}

static int runIosMode(NSString *udid, int fps, double maxEdge, double quality) {
    NSString *devDir = developerDir();
    if (!loadFrameworks(devDir)) return 1;
    id device = findDevice(devDir, udid);
    if (!device) {
        fprintf(stderr, "Simulator not found: %s\n", udid.UTF8String);
        return 1;
    }

    // A freshly booted device can take several seconds before its display has a surface: poll for ~5 s.
    id desc = nil;
    for (int i = 0; i < 125 && !desc; i++) {
        desc = findDisplayDescriptor(device);
        if (!desc) usleep(40000);
    }
    if (!desc) {
        fprintf(stderr, "Main display descriptor with a framebuffer surface not found for %s after 5 s\n", udid.UTF8String);
        return 1;
    }

    // Initialize HID client once (sub-2ms touch/swipe/home)
    Class hidClass = NSClassFromString(@"_TtC12SimulatorKit24SimDeviceLegacyHIDClient");
    if (!hidClass) hidClass = NSClassFromString(@"SimDeviceLegacyHIDClient");
    NSError *hidErr = nil;
    id hid = hidClass
        ? ((id (*)(id, SEL, id, NSError **))objc_msgSend)([hidClass alloc], NSSelectorFromString(@"initWithDevice:error:"), device, &hidErr)
        : nil;
    dispatch_queue_t hidQueue = dispatch_queue_create("qaap.device.hid", DISPATCH_QUEUE_SERIAL);

    id<MTLDevice> mtl = MTLCreateSystemDefaultDevice();
    CIContext *ciCtx = mtl ? [CIContext contextWithMTLDevice:mtl] : [CIContext contextWithOptions:nil];
    CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    NSDictionary *jpegOpts = @{(id)kCGImageDestinationLossyCompressionQuality: @(quality)};

    __block atomic_int forceFrame = 1;
    __block atomic_int paused = 0;
    __block atomic_int landscape = 0;
    __block atomic_int shouldExit = 0;

    // Register display consumer callbacks so CoreSimulator renders at full 60 FPS (instead of headless throttling)
    // and wakes our encoder immediately on every dirty frame.
    NSUUID *surfaceCbId = [NSUUID UUID];
    NSUUID *damageCbId = [NSUUID UUID];
    __block id activeDesc = desc;
    // Attach and detach are blocks so the main loop can move the callbacks to a new descriptor if the first one goes nil.
    void (^attachDisplay)(id) = ^(id target) {
        SEL regSurfSel = NSSelectorFromString(@"registerCallbackWithUUID:ioSurfacesChangeCallback:");
        if ([target respondsToSelector:regSurfSel]) {
            void (^surfCb)(NSDictionary *) = ^(NSDictionary *surfaces) {
                (void)surfaces;
                atomic_store(&forceFrame, 1);
            };
            ((void (*)(id, SEL, id, id))objc_msgSend)(target, regSurfSel, surfaceCbId, surfCb);
        }
        SEL regDmgSel = NSSelectorFromString(@"registerCallbackWithUUID:damageRectanglesCallback:");
        if ([target respondsToSelector:regDmgSel]) {
            void (^dmgCb)(NSArray *) = ^(NSArray *rects) {
                (void)rects;
                atomic_store(&forceFrame, 1);
            };
            ((void (*)(id, SEL, id, id))objc_msgSend)(target, regDmgSel, damageCbId, dmgCb);
        }
    };
    void (^detachDisplay)(id) = ^(id target) {
        if (!target) return;
        SEL unregSurfSel = NSSelectorFromString(@"unregisterIOSurfacesChangeCallbackWithUUID:");
        if ([target respondsToSelector:unregSurfSel]) {
            ((void (*)(id, SEL, id))objc_msgSend)(target, unregSurfSel, surfaceCbId);
        }
        SEL unregDmgSel = NSSelectorFromString(@"unregisterDamageRectanglesCallbackWithUUID:");
        if ([target respondsToSelector:unregDmgSel]) {
            ((void (*)(id, SEL, id))objc_msgSend)(target, unregDmgSel, damageCbId);
        }
    };
    attachDisplay(desc);

    // Stdin JSON command reader on background queue. Exiting cleanly on EOF guarantees zero orphans.
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INTERACTIVE, 0), ^{
        char lineBuf[8192];
        while (fgets(lineBuf, sizeof(lineBuf), stdin) != NULL) {
            @autoreleasepool {
                NSData *lineData = [NSData dataWithBytesNoCopy:lineBuf length:strlen(lineBuf) freeWhenDone:NO];
                id parsed = [NSJSONSerialization JSONObjectWithData:lineData options:0 error:nil];
                if (![parsed isKindOfClass:NSDictionary.class]) continue;
                NSDictionary *cmd = (NSDictionary *)parsed;
                NSString *op = [cmd[@"op"] isKindOfClass:NSString.class] ? cmd[@"op"] : @"";
                if ([op isEqualToString:@"frame"]) {
                    atomic_store(&forceFrame, 1);
                } else if ([op isEqualToString:@"pause"]) {
                    atomic_store(&paused, 1);
                } else if ([op isEqualToString:@"resume"]) {
                    atomic_store(&paused, 0);
                    atomic_store(&forceFrame, 1);
                } else if ([op isEqualToString:@"orientation"]) {
                    atomic_store(&landscape, [cmd[@"landscape"] boolValue] ? 1 : 0);
                    atomic_store(&forceFrame, 1);
                } else if ([op isEqualToString:@"home"]) {
                    if (hid) {
                        sendHidMessage(hid, hidQueue, fnButton(1, 1, INDIGO_TARGET_HARDWARE));
                        usleep(35000);
                        sendHidMessage(hid, hidQueue, fnButton(1, 2, INDIGO_TARGET_HARDWARE));
                        atomic_store(&forceFrame, 1);
                    }
                } else if ([op isEqualToString:@"tap"]) {
                    if (hid) {
                        double lx = clampUnit([cmd[@"x"] doubleValue]);
                        double ly = clampUnit([cmd[@"y"] doubleValue]);
                        CGPoint pt = atomic_load(&landscape) ? CGPointMake(clampUnit(1.0 - ly), lx) : CGPointMake(lx, ly);
                        sendHidMessage(hid, hidQueue, fnMouse(&pt, NULL, INDIGO_TARGET_HARDWARE, 1, 0, 1.0, 1.0));
                        usleep(25000);
                        sendHidMessage(hid, hidQueue, fnMouse(&pt, NULL, INDIGO_TARGET_HARDWARE, 2, 0, 1.0, 1.0));
                        atomic_store(&forceFrame, 1);
                    }
                } else if ([op isEqualToString:@"touch"]) {
                    if (hid) {
                        NSString *phase = [cmd[@"phase"] isKindOfClass:NSString.class] ? cmd[@"phase"] : @"";
                        uint64_t ev = 0;
                        if ([phase isEqualToString:@"down"]) ev = 1;
                        else if ([phase isEqualToString:@"move"]) ev = 6;
                        else if ([phase isEqualToString:@"up"]) ev = 2;
                        if (ev != 0) {
                            double lx = clampUnit([cmd[@"x"] doubleValue]);
                            double ly = clampUnit([cmd[@"y"] doubleValue]);
                            CGPoint pt = atomic_load(&landscape) ? CGPointMake(clampUnit(1.0 - ly), lx) : CGPointMake(lx, ly);
                            sendHidMessage(hid, hidQueue, fnMouse(&pt, NULL, INDIGO_TARGET_HARDWARE, ev, 0, 1.0, 1.0));
                            if (ev == 2) atomic_store(&forceFrame, 1);
                        }
                    }
                } else if ([op isEqualToString:@"swipe"]) {
                    if (hid) {
                        double x1 = clampUnit([cmd[@"x1"] doubleValue]);
                        double y1 = clampUnit([cmd[@"y1"] doubleValue]);
                        double x2 = clampUnit([cmd[@"x2"] doubleValue]);
                        double y2 = clampUnit([cmd[@"y2"] doubleValue]);
                        int isLand = atomic_load(&landscape);
                        double durationMs = [cmd[@"durationMs"] doubleValue];
                        if (!isfinite(durationMs) || durationMs < 40.0) durationMs = 180.0;
                        if (durationMs > 2000.0) durationMs = 2000.0;
                        int steps = (int)fmax(4.0, fmin(40.0, round(durationMs / 16.0)));
                        useconds_t stepUs = (useconds_t)((durationMs * 1000.0) / steps);
                        for (int s = 0; s <= steps; s++) {
                            double frac = (double)s / (double)steps;
                            double lx = x1 + (x2 - x1) * frac;
                            double ly = y1 + (y2 - y1) * frac;
                            CGPoint sp = isLand ? CGPointMake(clampUnit(1.0 - ly), clampUnit(lx)) : CGPointMake(lx, ly);
                            uint64_t ev = (s == 0) ? 1 : (s == steps ? 2 : 6);
                            sendHidMessage(hid, hidQueue, fnMouse(&sp, NULL, INDIGO_TARGET_HARDWARE, ev, 0, 1.0, 1.0));
                            if (s < steps) usleep(stepUs);
                        }
                        atomic_store(&forceFrame, 1);
                    }
                }
            }
        }
        atomic_store(&shouldExit, 1);
        _exit(0);
    });

    SEL fbSel = NSSelectorFromString(@"framebufferSurface");
    SEL stateSel = NSSelectorFromString(@"state");
    IOSurfaceID lastSid = 0;
    uint32_t lastSeed = 0;
    BOOL haveSentAny = NO;
    useconds_t frameIntervalUs = (useconds_t)(1000000 / (fps > 0 ? fps : 30));
    int tickCount = 0;
    BOOL noSurfaceExit = NO;
    CFAbsoluteTime noSurfaceSince = 0;
    CFAbsoluteTime lastRescan = 0;

    while (!atomic_load(&shouldExit)) {
        CFAbsoluteTime tickStart = CFAbsoluteTimeGetCurrent();
        @autoreleasepool {
            if (++tickCount % 30 == 0) {
                unsigned long long state = ((unsigned long long (*)(id, SEL))objc_msgSend)(device, stateSel);
                if (state != 3) {
                    break;
                }
            }
            if (atomic_load(&paused)) {
                noSurfaceSince = 0;
                usleep(50000);
                continue;
            }
            id surfObj = ((id (*)(id, SEL))objc_msgSend)(activeDesc, fbSel);
            if (!surfObj) {
                // The descriptor went nil (seen on iOS 26 when the first SimScreen is a placeholder). After 1 s, look
                // for a descriptor that has a surface now and move the callbacks to it. Give up after 10 s.
                if (noSurfaceSince == 0) noSurfaceSince = tickStart;
                double nilFor = tickStart - noSurfaceSince;
                if (nilFor > 1.0 && tickStart - lastRescan >= 0.5) {
                    lastRescan = tickStart;
                    id fresh = findDisplayDescriptor(device);
                    if (fresh && fresh != activeDesc) {
                        fprintf(stderr, "Display descriptor changed for %s, re-registering callbacks\n", udid.UTF8String);
                        detachDisplay(activeDesc);
                        activeDesc = fresh;
                        attachDisplay(activeDesc);
                        lastSid = 0;
                        lastSeed = 0;
                        noSurfaceSince = 0;
                        atomic_store(&forceFrame, 1);
                    }
                }
                if (nilFor > 10.0) {
                    fprintf(stderr, "No framebuffer surface for %s after 10 s, giving up\n", udid.UTF8String);
                    noSurfaceExit = YES;
                    break;
                }
            } else {
                noSurfaceSince = 0;
                IOSurfaceRef surface = (__bridge IOSurfaceRef)surfObj;
                IOSurfaceID sid = IOSurfaceGetID(surface);
                uint32_t seed = IOSurfaceGetSeed(surface);
                BOOL forced = atomic_exchange(&forceFrame, 0) != 0;
                if (!haveSentAny || forced || sid != lastSid || seed != lastSeed) {
                    size_t w = IOSurfaceGetWidth(surface);
                    size_t h = IOSurfaceGetHeight(surface);
                    if (w > 0 && h > 0) {
                        CIImage *img = [CIImage imageWithIOSurface:surface];
                        size_t outW = w;
                        size_t outH = h;
                        if (atomic_load(&landscape)) {
                            img = [img imageByApplyingOrientation:kCGImagePropertyOrientationLeft];
                            outW = h;
                            outH = w;
                        }
                        CGFloat scale = fmin(1.0, maxEdge / fmax((CGFloat)outW, (CGFloat)outH));
                        if (scale < 1.0) {
                            img = [img imageByApplyingTransform:CGAffineTransformMakeScale(scale, scale)];
                        }
                        NSData *jpeg = [ciCtx JPEGRepresentationOfImage:img colorSpace:cs options:jpegOpts];
                        if (jpeg.length > 0) {
                            if (!writeFramePacket(jpeg, (uint32_t)outW, (uint32_t)outH)) {
                                break;
                            }
                            lastSid = sid;
                            lastSeed = seed;
                            haveSentAny = YES;
                        }
                    }
                }
            }
        }
        double elapsedUs = (CFAbsoluteTimeGetCurrent() - tickStart) * 1000000.0;
        if (elapsedUs < (double)frameIntervalUs) {
            usleep((useconds_t)((double)frameIntervalUs - elapsedUs));
        }
    }

    detachDisplay(activeDesc);
    CGColorSpaceRelease(cs);
    return noSurfaceExit ? 1 : 0;
}

static int runAndroidJpegMode(double maxEdge, double quality) {
    id<MTLDevice> mtl = MTLCreateSystemDefaultDevice();
    CIContext *ciCtx = mtl ? [CIContext contextWithMTLDevice:mtl] : [CIContext contextWithOptions:nil];
    CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    NSDictionary *jpegOpts = @{(id)kCGImageDestinationLossyCompressionQuality: @(quality)};
    uint8_t lenBuf[4];

    while (readAll(STDIN_FILENO, lenBuf, 4)) {
        uint32_t payloadLen = getBE32(lenBuf);
        if (payloadLen == 0 || payloadLen > MAX_ANDROID_PAYLOAD) {
            if (!writeFramePacket(nil, 0, 0)) break;
            continue;
        }
        NSMutableData *raw = [NSMutableData dataWithLength:payloadLen];
        if (!readAll(STDIN_FILENO, (uint8_t *)raw.mutableBytes, payloadLen)) {
            break;
        }
        @autoreleasepool {
            const uint8_t *bytes = (const uint8_t *)raw.bytes;
            if (payloadLen < 16) {
                if (!writeFramePacket(nil, 0, 0)) break;
                continue;
            }
            uint32_t w = getLE32(bytes);
            uint32_t h = getLE32(bytes + 4);
            uint32_t fmt = getLE32(bytes + 8);
            size_t pixelBytes = (size_t)w * (size_t)h * 4u;
            size_t headerSize = 0;
            if (fmt == 1 && w > 0 && h > 0 && w <= 8192 && h <= 8192) {
                if (payloadLen == pixelBytes + 16u) headerSize = 16u;
                else if (payloadLen == pixelBytes + 12u) headerSize = 12u;
            }
            if (headerSize == 0) {
                if (!writeFramePacket(nil, 0, 0)) break;
                continue;
            }
            NSData *pixels = [NSData dataWithBytesNoCopy:(void *)(bytes + headerSize) length:pixelBytes freeWhenDone:NO];
            CIImage *img = [CIImage imageWithBitmapData:pixels
                                            bytesPerRow:(size_t)w * 4u
                                                   size:CGSizeMake((CGFloat)w, (CGFloat)h)
                                                 format:kCIFormatRGBA8
                                             colorSpace:cs];
            // CoreImage bitmap origin is bottom-left; Android screencap is top-left.
            img = [img imageByApplyingTransform:CGAffineTransformMake(1, 0, 0, -1, 0, (CGFloat)h)];
            CGFloat scale = fmin(1.0, maxEdge / fmax((CGFloat)w, (CGFloat)h));
            if (scale < 1.0) {
                img = [img imageByApplyingTransform:CGAffineTransformMakeScale(scale, scale)];
            }
            NSData *jpeg = [ciCtx JPEGRepresentationOfImage:img colorSpace:cs options:jpegOpts];
            if (!writeFramePacket(jpeg, w, h)) break;
        }
    }

    CGColorSpaceRelease(cs);
    return 0;
}

typedef struct {
    __unsafe_unretained CIContext *ciCtx;
    CGColorSpaceRef cs;
    __unsafe_unretained NSDictionary *jpegOpts;
    double maxEdge;
    double minIntervalSec;
    CFAbsoluteTime lastEmitTime;
    BOOL writeFailed;
} H264DecodeState;

static void h264DecompressionCallback(
    void *decompressionOutputRefCon,
    void *sourceFrameRefCon,
    OSStatus status,
    VTDecodeInfoFlags infoFlags,
    CVImageBufferRef imageBuffer,
    CMTime presentationTimeStamp,
    CMTime presentationDuration
) {
    (void)sourceFrameRefCon;
    (void)infoFlags;
    (void)presentationTimeStamp;
    (void)presentationDuration;
    H264DecodeState *state = (H264DecodeState *)decompressionOutputRefCon;
    if (!state || state->writeFailed || status != noErr || imageBuffer == NULL) {
        return;
    }
    CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
    if (state->lastEmitTime > 0 && state->minIntervalSec > 0 && (now - state->lastEmitTime) < state->minIntervalSec) {
        return;
    }
    @autoreleasepool {
        size_t origW = CVPixelBufferGetWidth(imageBuffer);
        size_t origH = CVPixelBufferGetHeight(imageBuffer);
        if (origW == 0 || origH == 0) {
            return;
        }
        CIImage *img = [CIImage imageWithCVPixelBuffer:imageBuffer];
        CGFloat scale = fmin(1.0, state->maxEdge / fmax((CGFloat)origW, (CGFloat)origH));
        if (scale < 1.0) {
            img = [img imageByApplyingTransform:CGAffineTransformMakeScale(scale, scale)];
        }
        NSData *jpeg = [state->ciCtx JPEGRepresentationOfImage:img colorSpace:state->cs options:state->jpegOpts];
        if (jpeg.length > 0) {
            if (!writeFramePacket(jpeg, (uint32_t)origW, (uint32_t)origH)) {
                state->writeFailed = YES;
            } else {
                state->lastEmitTime = now;
            }
        }
    }
}

static BOOL findAnnexBStartCode(const uint8_t *data, size_t len, size_t from, size_t *outPos, size_t *outPrefixLen) {
    for (size_t i = from; i + 3 <= len; i++) {
        if (data[i] == 0 && data[i + 1] == 0) {
            if (data[i + 2] == 1) {
                *outPos = i;
                *outPrefixLen = 3;
                return YES;
            }
            if (i + 4 <= len && data[i + 2] == 0 && data[i + 3] == 1) {
                *outPos = i;
                *outPrefixLen = 4;
                return YES;
            }
        }
    }
    return NO;
}

static int runAndroidH264Mode(double maxEdge, double quality, double maxFps) {
    id<MTLDevice> mtl = MTLCreateSystemDefaultDevice();
    CIContext *ciCtx = mtl ? [CIContext contextWithMTLDevice:mtl] : [CIContext contextWithOptions:nil];
    CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    NSDictionary *jpegOpts = @{(id)kCGImageDestinationLossyCompressionQuality: @(quality)};

    __block H264DecodeState state;
    state.ciCtx = ciCtx;
    state.cs = cs;
    state.jpegOpts = jpegOpts;
    state.maxEdge = maxEdge;
    state.minIntervalSec = maxFps > 0 ? (1.0 / maxFps) : 0.0;
    state.lastEmitTime = 0;
    state.writeFailed = NO;

    __block CMVideoFormatDescriptionRef formatDesc = NULL;
    __block VTDecompressionSessionRef session = NULL;
    __block NSData *spsData = nil;
    __block NSData *ppsData = nil;
    __block BOOL paramsDirty = NO;

    void (^resetSession)(void) = ^{
        if (session) {
            VTDecompressionSessionInvalidate(session);
            CFRelease(session);
            session = NULL;
        }
        if (formatDesc) {
            CFRelease(formatDesc);
            formatDesc = NULL;
        }
    };

    void (^processNal)(const uint8_t *, size_t) = ^(const uint8_t *nal, size_t nalLen) {
        if (nalLen == 0 || state.writeFailed) {
            return;
        }
        uint8_t nalType = nal[0] & 0x1Fu;
        if (nalType == 7u) {
            NSData *nextSps = [NSData dataWithBytes:nal length:nalLen];
            if (![nextSps isEqualToData:spsData]) {
                spsData = nextSps;
                paramsDirty = YES;
            }
            return;
        }
        if (nalType == 8u) {
            NSData *nextPps = [NSData dataWithBytes:nal length:nalLen];
            if (![nextPps isEqualToData:ppsData]) {
                ppsData = nextPps;
                paramsDirty = YES;
            }
            return;
        }
        if (nalType != 5u && nalType != 1u) {
            return;
        }
        if (paramsDirty && spsData.length > 0 && ppsData.length > 0) {
            resetSession();
            const uint8_t *paramSets[2] = { (const uint8_t *)spsData.bytes, (const uint8_t *)ppsData.bytes };
            const size_t paramSizes[2] = { spsData.length, ppsData.length };
            OSStatus fmtStatus = CMVideoFormatDescriptionCreateFromH264ParameterSets(
                kCFAllocatorDefault, 2, paramSets, paramSizes, 4, &formatDesc
            );
            if (fmtStatus == noErr && formatDesc != NULL) {
                NSDictionary *attrs = @{
                    (id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA),
                    (id)kCVPixelBufferMetalCompatibilityKey: @YES
                };
                VTDecompressionOutputCallbackRecord cb;
                cb.decompressionOutputCallback = h264DecompressionCallback;
                cb.decompressionOutputRefCon = &state;
                OSStatus decStatus = VTDecompressionSessionCreate(
                    kCFAllocatorDefault, formatDesc, NULL, (__bridge CFDictionaryRef)attrs, &cb, &session
                );
                if (decStatus != noErr) {
                    fprintf(stderr, "VTDecompressionSessionCreate failed: %d\n", (int)decStatus);
                    resetSession();
                }
            } else {
                fprintf(stderr, "CMVideoFormatDescriptionCreateFromH264ParameterSets failed: %d\n", (int)fmtStatus);
            }
            paramsDirty = NO;
        }
        if (session == NULL || formatDesc == NULL) {
            return;
        }
        if (nalLen > MAX_ANDROID_PAYLOAD) {
            return;
        }
        size_t avccLen = 4u + nalLen;
        uint8_t *avcc = (uint8_t *)malloc(avccLen);
        if (!avcc) {
            return;
        }
        putBE32(avcc, (uint32_t)nalLen);
        memcpy(avcc + 4u, nal, nalLen);
        CMBlockBufferRef blockBuf = NULL;
        OSStatus blkStatus = CMBlockBufferCreateWithMemoryBlock(
            kCFAllocatorDefault, avcc, avccLen, kCFAllocatorDefault, NULL, 0, avccLen, 0, &blockBuf
        );
        if (blkStatus != noErr || blockBuf == NULL) {
            free(avcc);
            return;
        }
        CMSampleBufferRef sampleBuf = NULL;
        const size_t sampleSizes[1] = { avccLen };
        OSStatus smpStatus = CMSampleBufferCreateReady(
            kCFAllocatorDefault, blockBuf, formatDesc, 1, 0, NULL, 1, sampleSizes, &sampleBuf
        );
        if (smpStatus == noErr && sampleBuf != NULL) {
            VTDecompressionSessionDecodeFrame(session, sampleBuf, 0, NULL, NULL);
            CFRelease(sampleBuf);
        }
        CFRelease(blockBuf);
    };

    NSMutableData *buf = [NSMutableData dataWithCapacity:256 * 1024];
    uint8_t chunk[65536];
    BOOL eof = NO;

    while (!eof && !state.writeFailed) {
        // When a complete trailing NAL may be waiting at the end of a burst, flush it if no new bytes arrive within 15 ms.
        if (buf.length > 4) {
            fd_set rfds;
            FD_ZERO(&rfds);
            FD_SET(STDIN_FILENO, &rfds);
            struct timeval tv;
            tv.tv_sec = 0;
            tv.tv_usec = 15000;
            int ready = select(STDIN_FILENO + 1, &rfds, NULL, NULL, &tv);
            if (ready == 0) {
                const uint8_t *bytes = (const uint8_t *)buf.bytes;
                size_t pos = 0, prefix = 0;
                if (findAnnexBStartCode(bytes, buf.length, 0, &pos, &prefix)) {
                    size_t nalStart = pos + prefix;
                    if (nalStart < buf.length) {
                        processNal(bytes + nalStart, buf.length - nalStart);
                    }
                    [buf setLength:0];
                }
                continue;
            }
            if (ready < 0 && errno == EINTR) {
                continue;
            }
        }
        ssize_t n = read(STDIN_FILENO, chunk, sizeof(chunk));
        if (n < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (n == 0) {
            eof = YES;
        } else {
            [buf appendBytes:chunk length:(NSUInteger)n];
        }
        // Drain every delimited NAL unit (between consecutive start codes).
        size_t consumed = 0;
        const uint8_t *bytes = (const uint8_t *)buf.bytes;
        size_t total = buf.length;
        size_t firstPos = 0, firstPrefix = 0;
        if (findAnnexBStartCode(bytes, total, 0, &firstPos, &firstPrefix)) {
            size_t curStart = firstPos + firstPrefix;
            size_t nextPos = 0, nextPrefix = 0;
            while (findAnnexBStartCode(bytes, total, curStart, &nextPos, &nextPrefix)) {
                if (nextPos > curStart) {
                    processNal(bytes + curStart, nextPos - curStart);
                }
                consumed = nextPos;
                curStart = nextPos + nextPrefix;
            }
            if (eof && curStart < total) {
                processNal(bytes + curStart, total - curStart);
                consumed = total;
            }
            if (consumed > 0) {
                [buf replaceBytesInRange:NSMakeRange(0, consumed) withBytes:NULL length:0];
            } else if (firstPos > 0) {
                [buf replaceBytesInRange:NSMakeRange(0, firstPos) withBytes:NULL length:0];
            }
        } else if (buf.length > MAX_ANDROID_PAYLOAD) {
            [buf setLength:0];
        }
    }

    resetSession();
    CGColorSpaceRelease(cs);
    return state.writeFailed ? 1 : 0;
}

int main(int argc, const char *argv[]) {
    signal(SIGPIPE, SIG_IGN);
    @autoreleasepool {
        if (argc < 2) {
            fprintf(stderr, "Usage: bridge ios <udid> [fps] [maxEdge] [quality] | android-jpeg [maxEdge] [quality] | android-h264 [maxEdge] [quality] [maxFps]\n");
            return 2;
        }
        if (strcmp(argv[1], "android-h264") == 0) {
            double maxEdge = argc >= 3 ? atof(argv[2]) : 960.0;
            double quality = argc >= 4 ? (atof(argv[3]) / 100.0) : 0.75;
            double maxFps = argc >= 5 ? atof(argv[4]) : 30.0;
            if (maxEdge < 64.0 || maxEdge > 4096.0) maxEdge = 960.0;
            if (quality < 0.1 || quality > 1.0) quality = 0.75;
            if (maxFps < 1.0 || maxFps > 60.0) maxFps = 30.0;
            return runAndroidH264Mode(maxEdge, quality, maxFps);
        }
        NSString *mode = @(argv[1]);
        if ([mode isEqualToString:@"ios"] && argc >= 3) {
            NSString *udid = @(argv[2]);
            int fps = argc >= 4 ? atoi(argv[3]) : 30;
            double maxEdge = argc >= 5 ? atof(argv[4]) : 960.0;
            double quality = argc >= 6 ? atof(argv[5]) / 100.0 : 0.75;
            if (fps < 1 || fps > 60) fps = 30;
            if (maxEdge < 200.0 || maxEdge > 4096.0) maxEdge = 960.0;
            if (quality < 0.2 || quality > 0.98) quality = 0.75;
            return runIosMode(udid, fps, maxEdge, quality);
        }
        if ([mode isEqualToString:@"android-jpeg"]) {
            double maxEdge = argc >= 3 ? atof(argv[2]) : 960.0;
            double quality = argc >= 4 ? atof(argv[3]) / 100.0 : 0.75;
            if (maxEdge < 200.0 || maxEdge > 4096.0) maxEdge = 960.0;
            if (quality < 0.2 || quality > 0.98) quality = 0.75;
            return runAndroidJpegMode(maxEdge, quality);
        }
        return 2;
    }
}
`;
