// Loaded by the Electron main process. No Accessibility prompts or input on load.
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include <node_api.h>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <initializer_list>
#include <unistd.h>

@interface MLTarget : NSObject
@property(nonatomic, strong) id element;
@property(nonatomic) CGPoint point;
@property(nonatomic) pid_t pid;
@property(nonatomic, copy) NSString *app;
@property(nonatomic, copy) NSString *window;
@property(nonatomic, copy) NSString *role;
@property(nonatomic, copy) NSString *name;
@property(nonatomic) BOOL secure;
@property(nonatomic) BOOL focused;
@property(nonatomic, copy) NSArray *partialAX;
@end
@implementation MLTarget
@end

namespace {
// Never retain window titles or field values. The previous AX element is an
// identity witness only. perform() always does an independent hit test.
static id lastWindow;
static NSUInteger windowGeneration;
static id lastElement;
static NSUInteger elementGeneration;
static MLTarget *pending;

static napi_value boolean(napi_env env, bool value) {
  napi_value result;
  napi_get_boolean(env, value, &result);
  return result;
}

static napi_value integer(napi_env env, int32_t value) {
  napi_value result;
  napi_create_int32(env, value, &result);
  return result;
}

static napi_value string(napi_env env, NSString *value) {
  napi_value result;
  napi_create_string_utf8(env, value.UTF8String ?: "", NAPI_AUTO_LENGTH, &result);
  return result;
}

static NSString *argument(napi_env env, napi_value value) {
  char16_t buffer[513];
  size_t count = 0;
  if (napi_get_value_string_utf16(env, value, nullptr, 0, &count) != napi_ok || count > 512 ||
      napi_get_value_string_utf16(env, value, buffer, 513, &count) != napi_ok) return nil;
  return [NSString stringWithCharacters:reinterpret_cast<const unichar *>(buffer) length:count];
}

static bool coordinates(napi_env env, napi_value *args, CGPoint &point) {
  return napi_get_value_double(env, args[0], &point.x) == napi_ok &&
         napi_get_value_double(env, args[1], &point.y) == napi_ok &&
         std::isfinite(point.x) && std::isfinite(point.y);
}

static NSRunningApplication *foreground() {
  return NSWorkspace.sharedWorkspace.frontmostApplication;
}

// Only keep hints about how to query children. Never cache labels, positions,
// matches or a negative result: not every AX provider emits layout changes.
static NSMutableSet<NSString *> *countFirstRoles;
static AXObserverRef changes;
static napi_threadsafe_function wake;
static int32_t watchToken;
static pid_t watchedPid;

static void stopWatch(void *) {
  if (changes) {
    CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(changes), kCFRunLoopCommonModes);
    CFRelease(changes);
    changes = nullptr;
  }
  if (wake) napi_release_threadsafe_function(wake, napi_tsfn_abort);
  wake = nullptr;
  watchedPid = 0;
  countFirstRoles = nil;
  lastElement = nil;
}

static void notifyChange(AXObserverRef observer, AXUIElementRef, CFStringRef, void *) {
  // A one-slot queue coalesces bursts. No control or event data crosses into JS.
  if (observer == changes && wake) napi_call_threadsafe_function(wake, nullptr, napi_tsfn_nonblocking);
}

static napi_value startObserving(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t count = 1;
    napi_value callback;
    pid_t pid = foreground().processIdentifier;
    if (changes || pid <= 0 || pid == getpid() || !AXIsProcessTrusted() ||
        napi_get_cb_info(env, info, &count, &callback, nullptr, nullptr) != napi_ok || count != 1)
      return integer(env, 0);
    id app = CFBridgingRelease(AXUIElementCreateApplication(pid));
    if (!app || AXUIElementSetMessagingTimeout((__bridge AXUIElementRef)app, .015f) != kAXErrorSuccess ||
        AXObserverCreate(pid, notifyChange, &changes) != kAXErrorSuccess) return integer(env, 0);
    bool subscribed = false;
    auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(45);
    for (CFStringRef key : {kAXFocusedUIElementChangedNotification, kAXFocusedWindowChangedNotification,
                            kAXValueChangedNotification, kAXLayoutChangedNotification, kAXWindowCreatedNotification,
                            kAXSelectedChildrenChangedNotification, kAXSelectedRowsChangedNotification,
                            kAXRowCountChangedNotification, kAXWindowMovedNotification, kAXWindowResizedNotification}) {
      if (AXObserverAddNotification(changes, (__bridge AXUIElementRef)app, key, nullptr) == kAXErrorSuccess)
        subscribed = true;
      if (std::chrono::steady_clock::now() >= deadline) break;
    }
    if (!subscribed || foreground().processIdentifier != pid ||
        napi_create_threadsafe_function(env, callback, nullptr, string(env, @"MaliangAXChange"), 1, 1,
                                        nullptr, nullptr, nullptr, nullptr, &wake) != napi_ok) {
      stopWatch(nullptr);
      return integer(env, 0);
    }
    napi_unref_threadsafe_function(env, wake);
    napi_add_env_cleanup_hook(env, stopWatch, nullptr);
    watchedPid = pid;
    countFirstRoles = [NSMutableSet set];
    CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(changes), kCFRunLoopCommonModes);
    watchToken = watchToken == INT32_MAX ? 1 : watchToken + 1;
    return integer(env, watchToken);
  }
}

static napi_value stopObserving(napi_env env, napi_callback_info info) {
  size_t count = 1;
  napi_value arg;
  int32_t token;
  if (!changes || napi_get_cb_info(env, info, &count, &arg, nullptr, nullptr) != napi_ok ||
      count != 1 || napi_get_value_int32(env, arg, &token) != napi_ok || token != watchToken)
    return boolean(env, false);
  napi_remove_env_cleanup_hook(env, stopWatch, nullptr);
  stopWatch(nullptr);
  return boolean(env, true);
}

// A window rectangle can cover a point without accepting mouse events.
// Ask AppKit for the actual mouse-down recipient, then validate only that
// window in Quartz. Never walk down the stack looking for a usable target.
static MLTarget *topWindow(CGPoint point, NSString **failure = nullptr) {
  auto reject = [&](NSString *reason) -> MLTarget * {
    if (failure) *failure = reason;
    return nil;
  };
  NSScreen *primary = NSScreen.screens.firstObject;
  if (!primary) return reject(@"noWindow");
  // AX and Quartz use the top left of the primary display. AppKit uses
  // the bottom left of that same display, including on negative-origin screens.
  NSPoint location = NSMakePoint(point.x, NSMaxY(primary.frame) - point.y);
  NSInteger number = [NSWindow windowNumberAtPoint:location belowWindowWithWindowNumber:0];
  if (number <= 0 || number > UINT32_MAX) return reject(@"noWindow");
  NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, (CGWindowID)number));
  NSDictionary *entry = windows.firstObject;
  CGRect frame;
  NSDictionary *bounds = entry[(__bridge NSString *)kCGWindowBounds];
  if ([entry[(__bridge NSString *)kCGWindowNumber] integerValue] != number ||
      ![entry[(__bridge NSString *)kCGWindowIsOnscreen] boolValue] || !bounds ||
      !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds, &frame) ||
      !CGRectContainsPoint(frame, point)) return reject(@"windowChanged");
  pid_t pid = [entry[(__bridge NSString *)kCGWindowOwnerPID] intValue];
  if (pid == getpid()) return reject(@"ownWindow");
  NSNumber *layer = entry[(__bridge NSString *)kCGWindowLayer];
  if (!layer || layer.intValue != kCGNormalWindowLevel) return reject(@"windowLevel");
  if (frame.size.width < 32 || frame.size.height < 32 ||
      [entry[(__bridge NSString *)kCGWindowAlpha] doubleValue] <= 0) return reject(@"windowBounds");
  if ([entry[(__bridge NSString *)kCGWindowSharingState] intValue] == kCGWindowSharingNone)
    return reject(@"protectedWindow");
  NSRunningApplication *app = pid > 0 ? [NSRunningApplication runningApplicationWithProcessIdentifier:pid] : nil;
  if (!app || app.terminated || app.hidden || app.activationPolicy != NSApplicationActivationPolicyRegular ||
      !app.localizedName.length || !app.bundleIdentifier.length) return reject(@"windowOwner");
  if ([NSWindow windowNumberAtPoint:location belowWindowWithWindowNumber:0] != number) return reject(@"windowChanged");
  MLTarget *target = [MLTarget new];
  target.pid = pid;
  target.app = app.localizedName;
  target.window = [NSString stringWithFormat:@"cg/%d/%ld/%@", pid, (long)number, NSStringFromRect(frame)];
  target.role = @"WindowPoint";
  target.name = @"";
  target.point = point;
  return target;
}

static napi_value windowAt(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value args[2], result;
    size_t count = 2;
    CGPoint point;
    napi_get_null(env, &result);
    if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok ||
        count != 2 || !coordinates(env, args, point)) return result;
    MLTarget *window = topWindow(point);
    if (!window) return result;
    napi_create_object(env, &result);
    napi_set_named_property(env, result, "pid", integer(env, window.pid));
    napi_set_named_property(env, result, "app", string(env, window.app));
    napi_set_named_property(env, result, "window", string(env, window.window));
    return result;
  }
}

static napi_value front(napi_env env, napi_callback_info) {
  @autoreleasepool {
    pid_t pid = foreground().processIdentifier;
    return integer(env, pid > 0 && pid != getpid() ? pid : 0);
  }
}

static napi_value frontName(napi_env env, napi_callback_info) {
  @autoreleasepool {
    return string(env, foreground().localizedName ?: @"");
  }
}

static napi_value frontPath(napi_env env, napi_callback_info) {
  @autoreleasepool {
    return string(env, foreground().bundleURL.URLByResolvingSymlinksInPath.path ?: @"");
  }
}

// Quartz lists visible windows front to back, in the same top-left logical
// coordinate system used for desktop input. Do not read window titles.
static napi_value frontBounds(napi_env env, napi_callback_info) {
  @autoreleasepool {
    napi_value result;
    napi_get_null(env, &result);
    pid_t pid = foreground().processIdentifier;
    if (pid <= 0 || pid == getpid()) return result;
    NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    for (NSDictionary *entry in windows) {
      if ([entry[(__bridge NSString *)kCGWindowOwnerPID] intValue] != pid ||
          [entry[(__bridge NSString *)kCGWindowLayer] intValue] != kCGNormalWindowLevel ||
          [entry[(__bridge NSString *)kCGWindowAlpha] doubleValue] <= 0) continue;
      NSDictionary *bounds = entry[(__bridge NSString *)kCGWindowBounds];
      CGRect frame;
      if (!bounds || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds, &frame) ||
          frame.size.width < 32 || frame.size.height < 32) continue;
      napi_create_object(env, &result);
      napi_set_named_property(env, result, "x", integer(env, frame.origin.x));
      napi_set_named_property(env, result, "y", integer(env, frame.origin.y));
      napi_set_named_property(env, result, "width", integer(env, frame.size.width));
      napi_set_named_property(env, result, "height", integer(env, frame.size.height));
      break;
    }
    return result;
  }
}

// Only enumerate application bundles in standard installation directories.
// Localized names stay in the main process and are never sent to the planner.
static napi_value applications(napi_env env, napi_callback_info) {
  @autoreleasepool {
    napi_value result;
    napi_create_array(env, &result);
    uint32_t index = 0;
    NSFileManager *files = NSFileManager.defaultManager;
    NSArray *roots = @[@"/Applications", @"/Applications/Utilities", @"/System/Applications",
                       @"/System/Applications/Utilities", [NSHomeDirectory() stringByAppendingPathComponent:@"Applications"]];
    NSArray *keys = @[NSURLIsApplicationKey, NSURLIsSymbolicLinkKey];
    for (NSString *root in roots) {
      NSURL *directory = [NSURL fileURLWithPath:root isDirectory:YES];
      NSArray *entries = [files contentsOfDirectoryAtURL:directory includingPropertiesForKeys:keys
                                               options:NSDirectoryEnumerationSkipsHiddenFiles error:nullptr];
      for (NSURL *url in entries) {
        if (![url.pathExtension.lowercaseString isEqual:@"app"]) continue;
        NSDictionary *flags = [url resourceValuesForKeys:keys error:nullptr];
        if (![flags[NSURLIsApplicationKey] boolValue] || [flags[NSURLIsSymbolicLinkKey] boolValue]) continue;
        NSBundle *bundle = [NSBundle bundleWithURL:url];
        if (!bundle.bundleIdentifier.length || [bundle.bundleIdentifier isEqual:NSBundle.mainBundle.bundleIdentifier]) continue;
        NSMutableOrderedSet *names = [NSMutableOrderedSet orderedSetWithObject:url.lastPathComponent.stringByDeletingPathExtension];
        NSMutableOrderedSet *aliases = [NSMutableOrderedSet orderedSet];
        NSString *displayName = [files displayNameAtPath:url.path];
        if (displayName.length) [names addObject:displayName.stringByDeletingPathExtension];
        void (^readNames)(NSDictionary *) = ^(NSDictionary *info) {
          for (NSString *key in @[@"CFBundleName", @"CFBundleDisplayName"]) {
            id name = info[key];
            if ([name isKindOfClass:NSString.class] && [name length]) [names addObject:name];
          }
          // Renamed apps can declare their previous names for local search.
          // Keep these separate so they never shadow an installed primary name.
          id alternates = info[@"CFBundleAlternateNames"];
          if ([alternates isKindOfClass:NSArray.class]) {
            for (id alias in alternates) {
              if ([alias isKindOfClass:NSString.class] && [alias length] > 0 && [alias length] <= 100)
                [aliases addObject:alias];
            }
          }
        };
        readNames(bundle.infoDictionary);
        readNames(bundle.localizedInfoDictionary);
        for (NSString *locale in @[@"zh_CN", @"zh-Hans", @"en"]) {
          NSURL *strings = [bundle.resourceURL URLByAppendingPathComponent:
            [locale stringByAppendingString:@".lproj/InfoPlist.strings"]];
          if (strings) readNames([NSDictionary dictionaryWithContentsOfURL:strings error:nullptr]);
        }
        napi_value entry, labels;
        napi_create_object(env, &entry);
        napi_create_array(env, &labels);
        uint32_t i = 0;
        for (NSString *name in names) napi_set_element(env, labels, i++, string(env, name));
        napi_set_named_property(env, entry, "id", string(env, bundle.bundleIdentifier));
        napi_set_named_property(env, entry, "path", string(env, url.URLByResolvingSymlinksInPath.path));
        napi_set_named_property(env, entry, "names", labels);
        if (aliases.count) {
          napi_value alternateNames;
          napi_create_array(env, &alternateNames);
          uint32_t j = 0;
          for (NSString *alias in aliases) napi_set_element(env, alternateNames, j++, string(env, alias));
          napi_set_named_property(env, entry, "aliases", alternateNames);
        }
        napi_set_element(env, result, index++, entry);
      }
    }
    return result;
  }
}

static napi_value restore(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t count = 1;
    napi_value arg;
    double number;
    if (napi_get_cb_info(env, info, &count, &arg, nullptr, nullptr) != napi_ok || count != 1 ||
        napi_get_value_double(env, arg, &number) != napi_ok || !(number > 0 && number <= INT32_MAX) ||
        number != std::floor(number) || number == getpid()) return boolean(env, false);
    pid_t pid = static_cast<pid_t>(number);
    pid_t active = foreground().processIdentifier;
    if (active == pid) return boolean(env, true);
    if (active != getpid()) return boolean(env, false);
    NSRunningApplication *target = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
    if (!target || target.terminated) return boolean(env, false);
    // This is only a request. The caller must wait and verify front() again.
    if (@available(macOS 14.0, *)) {
      [NSApp yieldActivationToApplication:target];
      return boolean(env, [target activateFromApplication:NSRunningApplication.currentApplication options:0]);
    }
    return boolean(env, [target activateWithOptions:0]);
  }
}

static AXUIElementRef ax(id object) {
  return (__bridge AXUIElementRef)object;
}

static id readAttribute(id object, CFStringRef key, bool *failed = nullptr) {
  CFTypeRef result = nullptr;
  if (!object) return nil;
  AXError error = AXUIElementCopyAttributeValue(ax(object), key, &result);
  if (error != kAXErrorSuccess) {
    if (failed && error != kAXErrorAttributeUnsupported && error != kAXErrorNoValue &&
        error != kAXErrorNotImplemented) *failed = true;
    return nil;
  }
  return CFBridgingRelease(result);
}

static NSString *textAttribute(id object, CFStringRef key, bool *failed = nullptr) {
  id text = readAttribute(object, key, failed);
  return [text isKindOfClass:NSString.class] ? text : @"";
}

static bool ownedBy(id element, pid_t pid) {
  pid_t owner = 0;
  return element && CFGetTypeID(ax(element)) == AXUIElementGetTypeID() &&
         AXUIElementGetPid(ax(element), &owner) == kAXErrorSuccess && owner == pid;
}

static bool sameElement(id left, id right) {
  return left && right && CFEqual(ax(left), ax(right));
}

static bool decodeFrame(id position, id size, CGRect &frame) {
  return position && size && CFGetTypeID((__bridge CFTypeRef)position) == AXValueGetTypeID() &&
         CFGetTypeID((__bridge CFTypeRef)size) == AXValueGetTypeID() &&
         AXValueGetValue((__bridge AXValueRef)position, kAXValueTypeCGPoint, &frame.origin) &&
         AXValueGetValue((__bridge AXValueRef)size, kAXValueTypeCGSize, &frame.size) &&
         std::isfinite(CGRectGetMidX(frame)) && std::isfinite(CGRectGetMidY(frame)) && !CGRectIsEmpty(frame);
}

static NSString *windowIdentity(id window, CGPoint point, bool &missing) {
  bool failed = false;
  id position = readAttribute(window, kAXPositionAttribute, &failed);
  id size = readAttribute(window, kAXSizeAttribute, &failed);
  if (failed) return nil;
  if (!position || !size) {
    missing = true;
    return nil;
  }
  CGRect frame;
  if (!decodeFrame(position, size, frame) || !CGRectContainsPoint(frame, point)) return nil;
  if (!sameElement(lastWindow, window)) {
    lastWindow = window;
    ++windowGeneration;
  }
  return [NSString stringWithFormat:@"%lu/%@", (unsigned long)windowGeneration, NSStringFromRect(frame)];
}

static bool field(NSString *role) {
  return [@[@"AXTextField", @"AXTextArea", @"AXComboBox", @"AXSearchField"] containsObject:role];
}

static bool control(NSString *role) {
  return field(role) || [@[@"AXButton", @"AXLink", @"AXCheckBox", @"AXSwitch", @"AXRadioButton",
                            @"AXMenuItem", @"AXTab", @"AXPopUpButton", @"AXTabButton", @"AXRow"] containsObject:role];
}

static MLTarget *windowPoint(CGPoint point, pid_t pid, NSArray *evidence) {
  MLTarget *target = topWindow(point);
  if (!target || target.pid != pid || foreground().processIdentifier != pid) return nil;
  target.partialAX = evidence;
  return target;
}

static MLTarget *hitTest(CGPoint point, bool keyboardTarget = false) {
  NSRunningApplication *active = foreground();
  pid_t pid = active.processIdentifier;
  if (pid <= 0 || pid == getpid() || !AXIsProcessTrusted()) return nil;

  id system = CFBridgingRelease(AXUIElementCreateSystemWide());
  if (!system || AXUIElementSetMessagingTimeout(ax(system), .08f) != kAXErrorSuccess) return nil;
  AXUIElementRef raw = nullptr;
  // A system-wide hit test respects the actual stacking order at the point.
  AXError error = AXUIElementCopyElementAtPosition(ax(system), point.x, point.y, &raw);
  AXUIElementSetMessagingTimeout(ax(system), 0);
  id element = CFBridgingRelease(raw);
  if (!element && (error == kAXErrorNoValue || error == kAXErrorNotImplemented || error == kAXErrorSuccess))
    return windowPoint(point, pid, @[]);
  if (error != kAXErrorSuccess) return nil;
  if (!ownedBy(element, pid)) return nil;
  if (keyboardTarget) {
    // A hit inside an editor can be its selection or an inline text child.
    // Prefer the keyboard owner only when its bounds contain this exact hit.
    id app = CFBridgingRelease(AXUIElementCreateApplication(pid));
    if (!app) return nil;
    AXUIElementSetMessagingTimeout(ax(app), .06f);
    id focused = readAttribute(app, kAXFocusedUIElementAttribute);
    if (ownedBy(focused, pid) && !sameElement(focused, element)) {
      AXUIElementSetMessagingTimeout(ax(focused), .04f);
      AXUIElementSetMessagingTimeout(ax(element), .04f);
      CGRect rect;
      if (field(textAttribute(focused, kAXRoleAttribute)) &&
          sameElement(readAttribute(focused, kAXWindowAttribute), readAttribute(element, kAXWindowAttribute)) &&
          decodeFrame(readAttribute(focused, kAXPositionAttribute), readAttribute(focused, kAXSizeAttribute), rect) &&
          CGRectContainsPoint(rect, point)) element = focused;
    }
  }
  id original = element;
  AXUIElementSetMessagingTimeout(ax(element), .08f);
  bool failed = false;
  NSString *role = textAttribute(element, kAXRoleAttribute, &failed);
  if (failed) return nil;
  // Captions and icons inside controls often receive the hit instead of their parent.
  id child = element;
  for (int depth = 0; depth < 7 && !control(role); ++depth) {
    if (![@[@"AXStaticText", @"AXImage", @"AXGroup", @"AXCell"] containsObject:role]) break;
    id parent = readAttribute(child, kAXParentAttribute, &failed);
    if (failed) return nil;
    if (!parent) break;
    if (!ownedBy(parent, pid)) return nil;
    AXUIElementSetMessagingTimeout(ax(parent), .08f);
    NSString *parentRole = textAttribute(parent, kAXRoleAttribute, &failed);
    if (failed || [parentRole isEqual:@"AXSecureTextField"]) return nil;
    if (control(parentRole)) {
      element = parent;
      role = parentRole;
      break;
    }
    if (![@[@"AXGroup", @"AXCell"] containsObject:parentRole]) break;
    child = parent;
  }

  if ([readAttribute(element, kAXEnabledAttribute, &failed) isEqual:@NO] || failed) return nil;
  NSString *subrole = readAttribute(element, kAXSubroleAttribute, &failed) ?: @"";
  if (failed || ![subrole isKindOfClass:NSString.class]) return nil;
  bool secure = [subrole isEqual:@"AXSecureTextField"] || [role isEqual:@"AXSecureTextField"];
  id window = [role isEqual:@"AXWindow"] ? element : readAttribute(element, kAXWindowAttribute, &failed);
  if (failed || (window && !ownedBy(window, pid))) return nil;
  bool missing = !window;
  NSString *token = nil;
  if (window) {
    AXUIElementSetMessagingTimeout(ax(window), .08f);
    token = windowIdentity(window, point, missing);
  }
  if (!token) {
    if (!missing || secure) return nil;
    if (original != element && ([readAttribute(original, kAXEnabledAttribute, &failed) isEqual:@NO] ||
        [readAttribute(original, kAXSubroleAttribute, &failed) isEqual:@"AXSecureTextField"] || failed)) return nil;
    NSString *label = control(role) ? textAttribute(element, kAXTitleAttribute, &failed) : @"";
    if (!label.length && control(role)) label = textAttribute(element, kAXDescriptionAttribute, &failed);
    if (failed) return nil;
    return windowPoint(point, pid, @[original, element, role, subrole, label, window ?: NSNull.null]);
  }

  MLTarget *target = [MLTarget new];
  target.pid = pid;
  target.app = active.localizedName ?: @"";
  target.window = token;
  target.point = point;
  target.element = element;
  target.secure = secure;
  target.role = [@[@"AXSwitch", @"AXSearchField"] containsObject:subrole] ? subrole : role;
  target.name = @"";
  if (control(role) && !target.secure) {
    NSString *name = textAttribute(element, kAXTitleAttribute);
    if (!name.length) name = textAttribute(element, kAXDescriptionAttribute);
    if (name.length <= 200) target.name = [name stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  } else if ([role isEqual:@"AXStaticText"] && !secure) {
    // Some custom list views expose only the caption at the hit point.
    // Never read the value of an editable control.
    NSString *caption = textAttribute(element, kAXValueAttribute);
    if (caption.length <= 80) target.name = [caption stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  }
  id application = CFBridgingRelease(AXUIElementCreateApplication(pid));
  if (!application) return nil;
  AXUIElementSetMessagingTimeout(ax(application), .08f);
  target.focused = sameElement(readAttribute(application, kAXFocusedUIElementAttribute), element);
  return foreground().processIdentifier == pid ? target : nil;
}

// A web page can label an arbitrary text field "Address". Only the native
// toolbar outside any AXWebArea can attest to browser chrome after a shortcut.
static bool toolbarField(MLTarget *target) {
  id parent = target.element;
  bool toolbar = false;
  for (int i = 0; i < 12; ++i) {
    parent = readAttribute(parent, kAXParentAttribute);
    if (!ownedBy(parent, target.pid)) break;
    AXUIElementSetMessagingTimeout(ax(parent), .01f);
    NSString *role = textAttribute(parent, kAXRoleAttribute);
    if (!role.length || [role isEqual:@"AXWebArea"]) break;
    if ([role isEqual:@"AXToolbar"]) toolbar = true;
    if ([role isEqual:@"AXWindow"]) return toolbar;
  }
  return false;
}

static napi_value inspect(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    pending = nil;
    napi_value args[3], result;
    size_t count = 3;
    CGPoint point;
    bool keyboardTarget = false;
    if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) == napi_ok && count >= 2 &&
        (count == 2 || napi_get_value_bool(env, args[2], &keyboardTarget) == napi_ok) &&
        coordinates(env, args, point)) pending = hitTest(point, keyboardTarget);
    if (!sameElement(lastElement, pending.element)) {
      lastElement = pending.element;
      ++elementGeneration;
    }
    if (!pending) {
      napi_get_null(env, &result);
      return result;
    }
    napi_create_object(env, &result);
    napi_set_named_property(env, result, "pid", integer(env, pending.pid));
    napi_set_named_property(env, result, "app", string(env, pending.app));
    napi_set_named_property(env, result, "window", string(env, pending.window));
    if (pending.element)
      napi_set_named_property(env, result, "identity", string(env, [@(elementGeneration) stringValue]));
    if (keyboardTarget && pending.focused && field(pending.role) && !pending.secure && pending.name.length)
      napi_set_named_property(env, result, "toolbar", boolean(env, toolbarField(pending)));
    napi_set_named_property(env, result, "role", string(env, pending.role));
    napi_set_named_property(env, result, "name", string(env, pending.name));
    napi_set_named_property(env, result, "secure", boolean(env, pending.secure));
    napi_set_named_property(env, result, "focused", boolean(env, pending.focused));
    return result;
  }
}

// A partial traversal must never turn several matches into a single automatic click.
using LookupClock = std::chrono::steady_clock;
static bool withinBudget(id element, LookupClock::time_point deadline) {
  float remaining = std::chrono::duration<float>(deadline - LookupClock::now()).count();
  return element && remaining > .001f &&
         AXUIElementSetMessagingTimeout(ax(element), MIN(.015f, remaining)) == kAXErrorSuccess;
}

static NSArray *lookupAttributes(id element, NSArray *keys, LookupClock::time_point deadline) {
  if (!withinBudget(element, deadline)) return nil;
  CFArrayRef raw = nullptr;
  AXError status = AXUIElementCopyMultipleAttributeValues(ax(element), (__bridge CFArrayRef)keys, 0, &raw);
  NSArray *values = CFBridgingRelease(raw);
  if (status != kAXErrorSuccess || values.count != keys.count) return nil;
  NSMutableArray *result = [values mutableCopy];
  for (NSUInteger i = 0; i < values.count; ++i) {
    AXValueRef item = (__bridge AXValueRef)values[i];
    if (CFGetTypeID(item) != AXValueGetTypeID() || AXValueGetType(item) != kAXValueTypeAXError) continue;
    AXError error;
    if (!AXValueGetValue(item, kAXValueTypeAXError, &error)) return nil;
    // Some SwiftUI buttons advertise AXSubrole but return kAXErrorFailure.
    // Tolerate only this optional attribute during enumeration. Fields and
    // the independent hit test before dispatch still require a clean read.
    bool missingButtonSubrole = error == kAXErrorFailure && [keys[i] isEqual:@"AXSubrole"] &&
                                [keys.firstObject isEqual:@"AXRole"] && [values.firstObject isEqual:@"AXButton"];
    if (error != kAXErrorAttributeUnsupported && error != kAXErrorNoValue && !missingButtonSubrole) return nil;
    result[i] = NSNull.null;
  }
  return result;
}

static bool visibleAtCenter(id element, pid_t pid, CGPoint point, LookupClock::time_point deadline) {
  id system = CFBridgingRelease(AXUIElementCreateSystemWide());
  if (!withinBudget(system, deadline)) return false;
  AXUIElementRef raw = nullptr;
  AXError status = AXUIElementCopyElementAtPosition(ax(system), point.x, point.y, &raw);
  AXUIElementSetMessagingTimeout(ax(system), 0);
  id top = CFBridgingRelease(raw);
  if (status != kAXErrorSuccess) return false;
  // A label or image can cover the center of its enclosing button.
  for (int depth = 0; depth < 3 && !sameElement(top, element); ++depth) {
    if (!ownedBy(top, pid) || !withinBudget(top, deadline)) return false;
    top = readAttribute(top, kAXParentAttribute);
  }
  return sameElement(top, element);
}

static napi_value findControls(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    pending = nil;
    napi_value fallback, arg, result;
    napi_get_null(env, &fallback);
    size_t count = 1;
    if (napi_get_cb_info(env, info, &count, &arg, nullptr, nullptr) != napi_ok || count != 1) return fallback;
    NSCharacterSet *spaces = NSCharacterSet.whitespaceAndNewlineCharacterSet;
    NSString *query = [argument(env, arg) stringByTrimmingCharactersInSet:spaces];
    pid_t pid = foreground().processIdentifier;
    if (!query.length || query.length > 200 || pid <= 0 || pid == getpid() || !AXIsProcessTrusted()) return fallback;

    constexpr NSUInteger limit = 256;
    auto deadline = LookupClock::now() + std::chrono::milliseconds(95);
    id app = CFBridgingRelease(AXUIElementCreateApplication(pid));
    if (!withinBudget(app, deadline)) return fallback;
    id window = readAttribute(app, kAXFocusedWindowAttribute);
    if (!ownedBy(window, pid)) return fallback;
    NSArray *windowKeys = @[@"AXRole", @"AXMinimized", @"AXPosition", @"AXSize"];
    NSArray *initial = lookupAttributes(window, windowKeys, deadline);
    CGRect bounds;
    if (![initial[0] isEqual:@"AXWindow"] || [initial[1] isEqual:@YES] ||
        !decodeFrame(initial[2], initial[3], bounds)) return fallback;

    NSMutableArray *nodes = [NSMutableArray arrayWithObject:window];
    NSMutableSet *seen = [NSMutableSet set];
    NSMutableSet *frames = [NSMutableSet set];
    napi_create_array(env, &result);
    for (NSUInteger index = 0; index < nodes.count; ++index) {
      id node = nodes[index];
      if (!ownedBy(node, pid) || LookupClock::now() >= deadline) return fallback;
      if ([seen containsObject:node]) continue;
      [seen addObject:node];
      NSArray *meta = lookupAttributes(node, @[@"AXRole", @"AXSubrole", @"AXEnabled"], deadline);
      NSString *role = meta[0];
      if (![role isKindOfClass:NSString.class] || !role.length) return fallback;
      if ([role isEqual:@"AXSecureTextField"] || [meta[1] isEqual:@"AXSecureTextField"]) continue;

      // Limit the AX response itself, even for virtualized tables with thousands of rows.
      if (!withinBudget(node, deadline)) return fallback;
      CFArrayRef raw = nullptr;
      // Some providers reject offset zero for every leaf. After learning that
      // behavior, a live count saves a second IPC on similar controls. A node
      // that grew children since the last lookup still gets fully traversed.
      CFIndex length = -1;
      bool leaf = pid == watchedPid && [countFirstRoles containsObject:role] &&
        AXUIElementGetAttributeValueCount(ax(node), kAXChildrenAttribute, &length) == kAXErrorSuccess && !length;
      AXError status = leaf ? kAXErrorNoValue : AXUIElementCopyAttributeValues(ax(node), kAXChildrenAttribute, 0,
                                                                               limit - nodes.count + 1, &raw);
      NSArray *children = CFBridgingRelease(raw);
      if (status == kAXErrorSuccess) {
        if (!children || nodes.count + children.count > limit) return fallback;
        [nodes addObjectsFromArray:children];
      } else if (status == kAXErrorIllegalArgument) {
        // Index zero can be out of range on an empty child list. Verify before treating it as a leaf.
        if (!withinBudget(node, deadline) ||
            AXUIElementGetAttributeValueCount(ax(node), kAXChildrenAttribute, &length) != kAXErrorSuccess ||
            length != 0) return fallback;
        if (pid == watchedPid && countFirstRoles.count < 32 && role.length < 80) [countFirstRoles addObject:role];
      } else if (status != kAXErrorAttributeUnsupported && status != kAXErrorNoValue) return fallback;
      if (!index && !children.count) return fallback;
      if (!control(role) || [meta[2] isEqual:@NO]) continue;

      // Never request titles for windows, field values, or labels of secure controls.
      NSArray *attrs = lookupAttributes(node, @[@"AXTitle", @"AXDescription", @"AXPosition", @"AXSize", @"AXWindow"], deadline);
      if (!attrs) return fallback;
      NSString *name = [attrs[0] isKindOfClass:NSString.class] ? attrs[0] : @"";
      if (!name.length && [attrs[1] isKindOfClass:NSString.class]) name = attrs[1];
      name = [name stringByTrimmingCharactersInSet:spaces];
      if ([name caseInsensitiveCompare:query] != NSOrderedSame) continue;
      CGRect frame;
      if (!sameElement(attrs[4], window) || !decodeFrame(attrs[2], attrs[3], frame)) return fallback;
      NSValue *key = [NSValue valueWithRect:frame];
      if ([frames containsObject:key]) continue;
      CGPoint point = CGPointMake(CGRectGetMidX(frame), CGRectGetMidY(frame));
      if (frames.count >= 4 || !CGRectContainsPoint(bounds, point) ||
          !visibleAtCenter(node, pid, point, deadline)) return fallback;
      napi_value entry, x, y;
      napi_create_object(env, &entry);
      napi_create_double(env, point.x, &x);
      napi_create_double(env, point.y, &y);
      napi_set_named_property(env, entry, "x", x);
      napi_set_named_property(env, entry, "y", y);
      napi_set_named_property(env, entry, "name", string(env, name));
      napi_set_element(env, result, (uint32_t)frames.count, entry);
      [frames addObject:key];
    }
    if (!withinBudget(app, deadline) || !sameElement(window, readAttribute(app, kAXFocusedWindowAttribute))) return fallback;
    NSArray *finalWindow = lookupAttributes(window, windowKeys, deadline);
    CGRect finalBounds;
    if (![finalWindow[0] isEqual:@"AXWindow"] || [finalWindow[1] isEqual:@YES] ||
        !decodeFrame(finalWindow[2], finalWindow[3], finalBounds) || !CGRectEqualToRect(bounds, finalBounds) ||
        foreground().processIdentifier != pid || LookupClock::now() >= deadline) return fallback;
    return result;
  }
}

static bool ready(pid_t pid) {
  CGEventFlags modifiers = kCGEventFlagMaskCommand | kCGEventFlagMaskAlternate |
                           kCGEventFlagMaskControl | kCGEventFlagMaskShift;
  return foreground().processIdentifier == pid &&
         !(CGEventSourceFlagsState(kCGEventSourceStateCombinedSessionState) & modifiers);
}

static bool postPair(pid_t pid, CGEventRef down, CGEventRef up) {
  bool dispatch = down && up && ready(pid);
  if (dispatch) {
    CGEventSetFlags(down, 0);
    CGEventSetFlags(up, 0);
    CGEventPostToPid(pid, down);
    CGEventPostToPid(pid, up);
  }
  if (down) CFRelease(down);
  if (up) CFRelease(up);
  return dispatch;
}

// Unlike AXPress, injecting a mouse click asynchronously increments the
// HID counter. Let the runner account for exactly that one mouse-down.
static bool injectedClick;
static NSString *clickBlock;
static napi_value clickBlockReason(napi_env env, napi_callback_info) { return string(env, clickBlock); }
static napi_value postedClick(napi_env env, napi_callback_info) { return boolean(env, injectedClick); }

static napi_value mouseClick(napi_env env, MLTarget *target) {
  // PID-targeted mouse events bypass normal window-server hit testing.
  // For real pointer events recheck the top window immediately before posting.
  CGEventRef move = CGEventCreateMouseEvent(nullptr, kCGEventMouseMoved, target.point, kCGMouseButtonLeft);
  CGEventRef down = CGEventCreateMouseEvent(nullptr, kCGEventLeftMouseDown, target.point, kCGMouseButtonLeft);
  CGEventRef up = CGEventCreateMouseEvent(nullptr, kCGEventLeftMouseUp, target.point, kCGMouseButtonLeft);
  NSString *reason = nil;
  MLTarget *recipient = topWindow(target.point, &reason);
  bool obscured = !recipient || recipient.pid != target.pid;
  if (obscured) clickBlock = reason ?: @"otherApp";
  bool interrupted = !ready(target.pid) ||
      CGEventSourceButtonState(kCGEventSourceStateCombinedSessionState, kCGMouseButtonLeft) ||
      CGEventSourceButtonState(kCGEventSourceStateCombinedSessionState, kCGMouseButtonRight);
  bool dispatch = move && down && up && !obscured && !interrupted;
  if (dispatch) {
    injectedClick = true;
    CGEventRef prior = CGEventCreate(nullptr);
    CGEventSetIntegerValueField(down, kCGMouseEventClickState, 1);
    CGEventSetIntegerValueField(up, kCGMouseEventClickState, 1);
    for (CGEventRef event : {move, down, up}) {
      CGEventSetFlags(event, 0);
      CGEventPost(kCGHIDEventTap, event);
    }
    if (prior) {
      CGPoint origin = CGEventGetLocation(prior);
      CFRelease(prior);
      CGPoint hit = target.point;
      pid_t pid = target.pid;
      // Some controls only handle window-server mouse events. Restore the
      // pointer without sending another event, unless the user took over.
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 45 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        CGEventRef current = CGEventCreate(nullptr);
        if (!current) return;
        CGPoint point = CGEventGetLocation(current);
        CFRelease(current);
        if (CGPointEqualToPoint(point, hit) && ready(pid) && !NSEvent.pressedMouseButtons)
          CGWarpMouseCursorPosition(origin);
      });
    }
  }
  if (move) CFRelease(move);
  if (down) CFRelease(down);
  if (up) CFRelease(up);
  if (interrupted) return string(env, @"interrupted");
  if (obscured) return string(env, @"obscured");
  return boolean(env, dispatch);
}

static napi_value click(napi_env env, MLTarget *target, bool focusEditor) {
  // Only the runner can request editor focus for a planned click + type.
  // AX focus avoids synthetic mouse events and doesn't reposition the caret.
  if (focusEditor && field(target.role) && !target.focused) {
    Boolean writable = false;
    AXUIElementRef element = ax(target.element);
    if (AXUIElementIsAttributeSettable(element, kAXFocusedAttribute, &writable) == kAXErrorSuccess && writable) {
      if (!ready(target.pid)) return string(env, @"interrupted");
      AXError result = AXUIElementSetAttributeValue(element, kAXFocusedAttribute, kCFBooleanTrue);
      // An unknown outcome must not result in another click.
      return result == kAXErrorSuccess ? boolean(env, true) : string(env, @"unverified");
    }
  }
  // Press on a row may invoke its default action instead of selecting it.
  if ([target.role isEqual:@"AXRow"] || [target.role isEqual:@"AXStaticText"] ||
      field(target.role)) return mouseClick(env, target);
  CFArrayRef actions = nullptr;
  AXError status = AXUIElementCopyActionNames(ax(target.element), &actions);
  NSArray *names = CFBridgingRelease(actions);
  if (status == kAXErrorSuccess && [names containsObject:(__bridge NSString *)kAXPressAction]) {
    // AXPress can complete in the app before the reply reaches the caller.
    // Give the action longer than a lookup, then observe instead of replaying.
    AXUIElementSetMessagingTimeout(ax(target.element), .45f);
    if (!ready(target.pid)) return string(env, @"interrupted");
    AXError pressed = AXUIElementPerformAction(ax(target.element), kAXPressAction);
    return pressed == kAXErrorSuccess ? boolean(env, true) : string(env, @"unverified");
  }
  // Querying supported actions sends no input. A timed-out or stale lookup
  // can be planned again, unlike a timeout after AXPress itself.
  if (status == kAXErrorCannotComplete || status == kAXErrorInvalidUIElement) return string(env, @"changed");
  if (status != kAXErrorSuccess && status != kAXErrorNotImplemented &&
      status != kAXErrorActionUnsupported && status != kAXErrorNoValue) return boolean(env, false);
  return mouseClick(env, target);
}

static bool scroll(MLTarget *target, NSString *value) {
  NSScanner *scanner = [NSScanner scannerWithString:value];
  scanner.charactersToBeSkipped = nil;
  int amount = 0;
  if (![scanner scanInt:&amount] || !scanner.isAtEnd || !amount || amount < -2000 || amount > 2000) return false;
  CGEventRef event = CGEventCreateScrollWheelEvent2(nullptr, kCGScrollEventUnitPixel, 1, amount, 0, 0);
  if (!event) return false;
  CGEventSetLocation(event, target.point);
  CGEventSetFlags(event, 0);
  bool dispatch = ready(target.pid);
  if (dispatch) CGEventPostToPid(target.pid, event);
  CFRelease(event);
  return dispatch;
}

static bool keyboard(MLTarget *target, CGKeyCode key, const UniChar *text = nullptr, size_t length = 0) {
  id application = CFBridgingRelease(AXUIElementCreateApplication(target.pid));
  if (!application) return false;
  AXUIElementSetMessagingTimeout(ax(application), .08f);
  if (!sameElement(readAttribute(application, kAXFocusedUIElementAttribute), target.element)) return false;
  CGEventRef down = CGEventCreateKeyboardEvent(nullptr, key, true);
  CGEventRef up = CGEventCreateKeyboardEvent(nullptr, key, false);
  if (text && down && up) {
    CGEventKeyboardSetUnicodeString(down, length, text);
    CGEventKeyboardSetUnicodeString(up, length, text);
  }
  return postPair(target.pid, down, up);
}

static napi_value typeText(napi_env env, MLTarget *target, NSString *value) {
  // Direct AXValue assignment and keyboard input are distinct capabilities.
  // A browser may support ordinary typing while refusing setValue via AX.
  if (!field(target.role) || !value.length ||
      [value rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound ||
      [value rangeOfCharacterFromSet:NSCharacterSet.newlineCharacterSet].location != NSNotFound) return boolean(env, false);
  if ([readAttribute(target.element, CFSTR("AXEditable")) isEqual:@NO]) return string(env, @"readOnlyField");
  // Send literal text, leaving the user's clipboard untouched.
  for (NSUInteger offset = 0; offset < value.length;) {
    UniChar buffer[20];
    NSUInteger size = MIN(20u, value.length - offset);
    [value getCharacters:buffer range:NSMakeRange(offset, size)];
    if (CFStringIsSurrogateHighCharacter(buffer[size - 1])) --size;
    if (!size || !keyboard(target, 0, buffer, size)) {
      // Earlier chunks may already be present. Never type them a second time.
      if (offset) return string(env, @"unverified");
      return string(env, ready(target.pid) ? @"changed" : @"interrupted");
    }
    offset += size;
  }
  return boolean(env, true);
}

static napi_value perform(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    injectedClick = false;
    clickBlock = nil;
    MLTarget *old = pending;
    pending = nil;
    napi_value args[5];
    size_t count = 5;
    bool focusEditor = false;
    CGPoint point;
    if (!old || old.secure || napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok ||
        (count != 4 && (count != 5 || napi_get_value_bool(env, args[4], &focusEditor) != napi_ok)) ||
        !coordinates(env, args + 1, point) || !CGPointEqualToPoint(point, old.point)) return boolean(env, false);
    if (!AXIsProcessTrusted() || !CGPreflightPostEventAccess()) return string(env, @"access");
    NSString *kind = argument(env, args[0]);
    NSString *value = argument(env, args[3]);
    MLTarget *live = hitTest(point, [kind isEqual:@"type"] || [kind isEqual:@"key"]);
    if (!kind || !value) return boolean(env, false);
    if (live.secure) return string(env, @"secureField");
    // Only pre-dispatch mismatches are retryable. Once an event might have
    // been delivered the caller must not replay it on an uncertain result.
    if (!live || live.pid != old.pid || live.focused != old.focused ||
        ![live.window isEqual:old.window] || ![live.role isEqual:old.role] ||
        ![live.name isEqual:old.name]) return string(env, @"changed");
    if (old.partialAX || live.partialAX) {
      if (![old.partialAX isEqual:live.partialAX]) return string(env, @"changed");
      if ([kind isEqual:@"click"] && !value.length) return mouseClick(env, live);
      return boolean(env, [kind isEqual:@"scroll"] && scroll(live, value));
    }
    if (!sameElement(live.element, old.element)) return string(env, @"changed");
    if ([kind isEqual:@"click"]) return !value.length ? click(env, live, focusEditor) : boolean(env, false);
    if ([kind isEqual:@"scroll"]) return boolean(env, scroll(live, value));
    if (!live.focused) return boolean(env, false);
    if ([kind isEqual:@"type"]) return typeText(env, live, value);
    if ([kind isEqual:@"key"]) {
      NSNumber *key = @{@"enter":@36, @"tab":@48, @"down":@125, @"up":@126}[value];
      return boolean(env, key && keyboard(live, key.unsignedShortValue));
    }
    return boolean(env, false);
  }
}

// Sample only during planning and external activation, when Maliang emits no
// events. Do not compare counters across our own shortcuts or user approvals.
static uint32_t inputSerial() {
  uint32_t count = 0;
  for (CGEventType type : {kCGEventKeyDown, kCGEventLeftMouseDown, kCGEventRightMouseDown, kCGEventOtherMouseDown})
    count += CGEventSourceCounterForEventType(kCGEventSourceStateHIDSystemState, type);
  return count;
}

static napi_value inputCount(napi_env env, napi_callback_info) {
  return integer(env, static_cast<int32_t>(inputSerial()));
}

// Compare a proposed keypad prefix locally. Inspect only the static display
// inside Calculator's standard input view. No values are returned to JS.
static napi_value calculatorMatches(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value args[2];
    size_t count = 2;
    int32_t pid = 0;
    NSRunningApplication *active = foreground();
    if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || count != 2 ||
        napi_get_value_int32(env, args[0], &pid) != napi_ok || pid <= 0 || active.processIdentifier != pid ||
        ![active.bundleIdentifier isEqual:@"com.apple.calculator"] ||
        ![active.bundleURL.URLByResolvingSymlinksInPath.path isEqual:@"/System/Applications/Calculator.app"] ||
        !AXIsProcessTrusted()) return boolean(env, false);
    NSString *prefix = argument(env, args[1]);
    if (!prefix || prefix.length > 22) return boolean(env, false);
    NSString *expected = prefix.length ? prefix : @"0";
    expected = [expected stringByReplacingOccurrencesOfString:@"*" withString:@"×"];
    expected = [expected stringByReplacingOccurrencesOfString:@"/" withString:@"÷"];
    expected = [expected stringByReplacingOccurrencesOfString:@"−" withString:@"-"];
    auto deadline = LookupClock::now() + std::chrono::milliseconds(65);
    id app = CFBridgingRelease(AXUIElementCreateApplication(pid));
    if (!withinBudget(app, deadline)) return boolean(env, false);
    id window = readAttribute(app, kAXFocusedWindowAttribute);
    if (!ownedBy(window, pid)) return boolean(env, false);
    NSMutableArray *nodes = [NSMutableArray arrayWithObject:window];
    for (NSUInteger i = 0; i < nodes.count; ++i) {
      id node = nodes[i];
      if (!withinBudget(node, deadline)) break;
      CFArrayRef raw = nullptr;
      AXError error = AXUIElementCopyAttributeValues(ax(node), kAXChildrenAttribute, 0, 40, &raw);
      NSArray *items = CFBridgingRelease(raw);
      if (error != kAXErrorSuccess) continue;
      for (id child in items) {
        if (!ownedBy(child, pid) || !withinBudget(child, deadline)) return boolean(env, false);
        NSString *role = textAttribute(child, kAXRoleAttribute);
        if ([role isEqual:@"AXGroup"] || [role isEqual:@"AXSplitGroup"]) {
          if (nodes.count >= 24) return boolean(env, false);
          [nodes addObject:child];
        }
        if (![role isEqual:@"AXScrollArea"] ||
            ![textAttribute(child, kAXIdentifierAttribute) isEqual:@"StandardInputView"]) continue;
        NSArray *labels = readAttribute(child, kAXChildrenAttribute);
        if (![labels isKindOfClass:NSArray.class] || labels.count != 1) return boolean(env, false);
        id label = labels.firstObject;
        if (!ownedBy(label, pid) || !withinBudget(label, deadline) ||
            ![textAttribute(label, kAXRoleAttribute) isEqual:@"AXStaticText"]) return boolean(env, false);
        NSString *value = textAttribute(label, kAXValueAttribute);
        value = [value stringByReplacingOccurrencesOfString:@"\u200e" withString:@""];
        if ([value containsString:@","] &&
            [value rangeOfString:@",(?![0-9]{3}([^0-9]|$))" options:NSRegularExpressionSearch].location != NSNotFound)
          return boolean(env, false);
        value = [value stringByReplacingOccurrencesOfString:@"," withString:@""];
        return boolean(env, [value isEqual:expected] && withinBudget(app, deadline) &&
                       sameElement(window, readAttribute(app, kAXFocusedWindowAttribute)) &&
                       foreground().processIdentifier == pid);
      }
    }
    return boolean(env, false);
  }
}

// Only the first item of a system app's own application menu is eligible.
// No caller-provided title, menu path, selector or key sequence is accepted.
static NSRunningApplication *aboutOwner(napi_env env, napi_callback_info info) {
  napi_value arg;
  size_t count = 1;
  int32_t pid = 0;
  if (napi_get_cb_info(env, info, &count, &arg, nullptr, nullptr) != napi_ok || count != 1 ||
      napi_get_value_int32(env, arg, &pid) != napi_ok || pid <= 0 || pid == getpid() || !AXIsProcessTrusted()) return nil;
  NSRunningApplication *active = foreground();
  NSString *path = active.bundleURL.URLByResolvingSymlinksInPath.path;
  if (active.processIdentifier != pid || !active.localizedName.length || ![active.bundleIdentifier hasPrefix:@"com.apple."] ||
      ![path.pathExtension isEqual:@"app"] || ![@[@"/System/Applications", @"/System/Applications/Utilities"]
          containsObject:path.stringByDeletingLastPathComponent]) return nil;
  return active;
}

static bool aboutLabel(NSString *label, NSString *name) {
  return [label isEqual:[@"About " stringByAppendingString:name]] ||
         [label isEqual:[@"关于" stringByAppendingString:name]] ||
         [label isEqual:[NSString stringWithFormat:@"关于“%@”", name]];
}

static napi_value openAbout(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    pending = nil;
    auto serial = inputSerial();
    NSRunningApplication *active = aboutOwner(env, info);
    if (!active) return boolean(env, false);
    pid_t pid = active.processIdentifier;
    id app = CFBridgingRelease(AXUIElementCreateApplication(pid));
    auto deadline = LookupClock::now() + std::chrono::milliseconds(250);
    if (!withinBudget(app, deadline)) return boolean(env, false);
    id source = readAttribute(app, kAXFocusedWindowAttribute);
    id current = readAttribute(app, kAXMenuBarAttribute);
    if (!ownedBy(source, pid) || !ownedBy(current, pid)) return boolean(env, false);
    for (NSString *role in @[@"AXMenuBarItem", @"AXMenu", @"AXMenuItem"]) {
      if (!withinBudget(current, deadline)) return boolean(env, false);
      CFArrayRef raw = nullptr;
      AXError error = AXUIElementCopyAttributeValues(ax(current), kAXChildrenAttribute,
        [role isEqual:@"AXMenuBarItem"] ? 1 : 0, 1, &raw);
      NSArray *items = CFBridgingRelease(raw);
      current = items.firstObject;
      if (error != kAXErrorSuccess || !ownedBy(current, pid) || !withinBudget(current, deadline) ||
          ![textAttribute(current, kAXRoleAttribute) isEqual:role]) return boolean(env, false);
    }
    if (!aboutLabel(textAttribute(current, kAXTitleAttribute), active.localizedName) ||
        ![readAttribute(current, kAXEnabledAttribute) isEqual:@YES] ||
        !sameElement(source, readAttribute(app, kAXFocusedWindowAttribute)) ||
        !ready(pid) || inputSerial() != serial || LookupClock::now() >= deadline) return boolean(env, false);
    // A timeout can still mean the press landed. Never repeat it.
    AXUIElementPerformAction(ax(current), kAXPressAction);
    return boolean(env, true);
  }
}

static napi_value aboutVisible(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    NSRunningApplication *active = aboutOwner(env, info);
    if (!active) return boolean(env, false);
    pid_t pid = active.processIdentifier;
    id app = CFBridgingRelease(AXUIElementCreateApplication(pid));
    auto deadline = LookupClock::now() + std::chrono::milliseconds(100);
    if (!withinBudget(app, deadline)) return boolean(env, false);
    id panel = readAttribute(app, kAXFocusedWindowAttribute);
    if (!ownedBy(panel, pid) || !withinBudget(panel, deadline) ||
        ![textAttribute(panel, kAXSubroleAttribute) isEqual:@"AXDialog"] ||
        ![textAttribute(panel, kAXRoleAttribute) isEqual:@"AXWindow"]) return boolean(env, false);
    bool failed = false;
    NSString *title = textAttribute(panel, kAXTitleAttribute, &failed);
    NSString *name = active.localizedName;
    if (failed || (title.length && !aboutLabel(title, name) && ![title isEqual:name])) return boolean(env, false);
    // A previously open About dialog can be raised again. Inspect only
    // direct static captions, and still require both app name and version.
    // No document, editor, generic window list or caption leaves this process.
    CFArrayRef raw = nullptr;
    AXError status = AXUIElementCopyAttributeValues(ax(panel), kAXChildrenAttribute, 0, 24, &raw);
    NSArray *items = CFBridgingRelease(raw);
    if (status != kAXErrorSuccess) return boolean(env, false);
    bool named = false, versioned = false;
    for (id item in items) {
      if (!ownedBy(item, pid) || !withinBudget(item, deadline)) return boolean(env, false);
      if (![textAttribute(item, kAXRoleAttribute) isEqual:@"AXStaticText"]) continue;
      NSString *value = textAttribute(item, kAXValueAttribute);
      named |= [value isEqual:name];
      versioned |= [value rangeOfString:@"^(Version|版本)\\s*[0-9]+" options:NSRegularExpressionSearch].location != NSNotFound;
      if (named && versioned) break;
    }
    return boolean(env, named && versioned && sameElement(panel, readAttribute(app, kAXFocusedWindowAttribute)) &&
                        foreground().processIdentifier == pid);
  }
}

// Ask Launch Services which apps handle HTTPS. This does not open a URL.
static bool browser(NSRunningApplication *app) {
  if (!app || app.terminated || app.processIdentifier == getpid() || !app.bundleURL) return false;
  NSURL *url = [NSURL URLWithString:@"https://localhost/"];
  NSString *path = app.bundleURL.URLByResolvingSymlinksInPath.path;
  for (NSURL *candidate in [NSWorkspace.sharedWorkspace URLsForApplicationsToOpenURL:url]) {
    if ([candidate.URLByResolvingSymlinksInPath.path isEqual:path]) return true;
  }
  return false;
}

static napi_value isBrowser(napi_env env, napi_callback_info) {
  @autoreleasepool { return boolean(env, browser(foreground())); }
}

// Launch Services sends this HTTPS search to the verified browser. The host
// builds the URL from a known provider and the user's literal query.
static napi_value openSearch(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    pending = nil;
    napi_value args[2];
    size_t count = 2;
    int32_t pid = 0;
    if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || count != 2 ||
        napi_get_value_int32(env, args[0], &pid) != napi_ok || pid <= 0) return boolean(env, false);
    NSString *address = argument(env, args[1]);
    NSURL *url = address ? [NSURL URLWithString:address] : nil;
    NSRunningApplication *active = foreground();
    if (![url.scheme isEqual:@"https"] || !url.host.length || url.user || url.password || url.port ||
        active.processIdentifier != pid || !browser(active) || foreground().processIdentifier != pid)
      return boolean(env, false);
    [NSWorkspace.sharedWorkspace openURLs:@[url] withApplicationAtURL:active.bundleURL
      configuration:NSWorkspaceOpenConfiguration.configuration completionHandler:nil];
    return boolean(env, true);
  }
}

// Only browser navigation is available here. Never emit a system shortcut,
// paste clipboard contents, or forward a model-generated key combination.
static napi_value shortcut(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    pending = nil;
    napi_value args[2];
    size_t count = 2;
    int32_t pid = 0;
    if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || count != 2 ||
        napi_get_value_int32(env, args[0], &pid) != napi_ok || pid <= 0 ||
        !AXIsProcessTrusted() || !CGPreflightPostEventAccess()) return boolean(env, false);
    NSString *value = argument(env, args[1]);
    NSNumber *key = value ? @{@"cmd+l":@37, @"cmd+t":@17, @"cmd+f":@3}[value] : nil;
    NSRunningApplication *active = foreground();
    if (!key || active.processIdentifier != pid || !browser(active)) return boolean(env, false);
    id app = CFBridgingRelease(AXUIElementCreateApplication(pid));
    if (!app) return boolean(env, false);
    AXUIElementSetMessagingTimeout(ax(app), .06f);
    id focused = readAttribute(app, kAXFocusedUIElementAttribute);
    if (ownedBy(focused, pid)) {
      AXUIElementSetMessagingTimeout(ax(focused), .04f);
      if ([textAttribute(focused, kAXRoleAttribute) isEqual:@"AXSecureTextField"] ||
          [textAttribute(focused, kAXSubroleAttribute) isEqual:@"AXSecureTextField"]) return boolean(env, false);
    }
    CGEventRef down = CGEventCreateKeyboardEvent(nullptr, key.unsignedShortValue, true);
    CGEventRef up = CGEventCreateKeyboardEvent(nullptr, key.unsignedShortValue, false);
    bool sent = down && up && ready(pid);
    if (sent) {
      for (CGEventRef event : {down, up}) {
        CGEventSetFlags(event, kCGEventFlagMaskCommand);
        CGEventPostToPid(pid, event);
      }
    }
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    return boolean(env, sent);
  }
}

// Supply the actual focus location for keyboard planning. Never read the
// content of the field. Input still goes through inspect and perform.
static napi_value focusedField(napi_env env, napi_callback_info) {
  @autoreleasepool {
    napi_value result;
    napi_get_null(env, &result);
    pid_t pid = foreground().processIdentifier;
    if (pid <= 0 || pid == getpid() || !AXIsProcessTrusted()) return result;
    id app = CFBridgingRelease(AXUIElementCreateApplication(pid));
    if (!app) return result;
    AXUIElementSetMessagingTimeout(ax(app), .06f);
    id element = readAttribute(app, kAXFocusedUIElementAttribute);
    if (!ownedBy(element, pid)) return result;
    AXUIElementSetMessagingTimeout(ax(element), .04f);
    bool failed = false;
    NSString *role = textAttribute(element, kAXRoleAttribute, &failed);
    NSString *subrole = textAttribute(element, kAXSubroleAttribute, &failed);
    if (failed || !field(role) || [subrole isEqual:@"AXSecureTextField"] ||
        [readAttribute(element, kAXEnabledAttribute, &failed) isEqual:@NO] || failed) return result;
    CGRect rect;
    if (!decodeFrame(readAttribute(element, kAXPositionAttribute), readAttribute(element, kAXSizeAttribute), rect) ||
        foreground().processIdentifier != pid) return result;
    napi_create_object(env, &result);
    napi_set_named_property(env, result, "x", integer(env, (int32_t)CGRectGetMidX(rect)));
    napi_set_named_property(env, result, "y", integer(env, (int32_t)CGRectGetMidY(rect)));
    napi_set_named_property(env, result, "role", string(env, [subrole isEqual:@"AXSearchField"] ? subrole : role));
    return result;
  }
}

static NSRunningApplication *lastExternal;
static id activationObserver;

static void remember(NSRunningApplication *app) {
  if (app.processIdentifier > 0 && app.processIdentifier != getpid()) lastExternal = app;
}

static napi_value previous(napi_env env, napi_callback_info) {
  @autoreleasepool {
    remember(foreground());
    return integer(env, lastExternal.terminated ? 0 : lastExternal.processIdentifier);
  }
}

static void cleanup(void *) {
  @autoreleasepool {
    if (activationObserver) [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:activationObserver];
    activationObserver = nil;
    lastExternal = nil;
    pending = nil;
    lastWindow = nil;
    lastElement = nil;
  }
}
} // namespace

NAPI_MODULE_INIT() {
  @autoreleasepool {
    remember(foreground());
    activationObserver = [NSWorkspace.sharedWorkspace.notificationCenter
      addObserverForName:NSWorkspaceDidActivateApplicationNotification object:nil
      queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *notice) {
        remember(notice.userInfo[NSWorkspaceApplicationKey]);
      }];
    napi_add_env_cleanup_hook(env, cleanup, nullptr);
    const napi_property_descriptor methods[] = {
      {"startObserving", nullptr, startObserving, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"stopObserving", nullptr, stopObserving, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"front", nullptr, front, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"frontName", nullptr, frontName, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"frontPath", nullptr, frontPath, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"frontBounds", nullptr, frontBounds, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"applications", nullptr, applications, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"clickBlockReason", nullptr, clickBlockReason, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"postedClick", nullptr, postedClick, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"inputCount", nullptr, inputCount, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"calculatorMatches", nullptr, calculatorMatches, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"openAbout", nullptr, openAbout, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"aboutVisible", nullptr, aboutVisible, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"isBrowser", nullptr, isBrowser, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"openSearch", nullptr, openSearch, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"shortcut", nullptr, shortcut, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"focusedField", nullptr, focusedField, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"previous", nullptr, previous, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"restore", nullptr, restore, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"inspect", nullptr, inspect, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"windowAt", nullptr, windowAt, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"find", nullptr, findControls, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"perform", nullptr, perform, nullptr, nullptr, nullptr, napi_default, nullptr}
    };
    napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
    return exports;
  }
}
