// A task owns one SCStream. ScreenCaptureKit delivers on a private queue;
// only the N-API reader touches JS, and only requested frames are copied.
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <CoreVideo/CoreVideo.h>
#include <mach/mach_time.h>
#include <node_api.h>
#include <unistd.h>

@interface MLFrameStream : NSObject <SCStreamOutput, SCStreamDelegate> {
  SCStream *_stream;
  id _pixels; // Retain one CVPixelBuffer, not a history of desktop images.
  uint32_t _width, _height;
  uint64_t _stamp;
  BOOL _closed;
  const char *_failure;
}
- (void)start:(CGDirectDisplayID)displayID width:(uint32_t)width height:(uint32_t)height;
- (id)latestAfter:(uint64_t)threshold failure:(const char **)reason;
- (void)fail:(const char *)reason;
- (void)close;
@end

@implementation MLFrameStream

- (void)start:(CGDirectDisplayID)displayID width:(uint32_t)width height:(uint32_t)height {
  [SCShareableContent getShareableContentWithCompletionHandler:^(SCShareableContent *content, NSError *error) {
    SCDisplay *target = nil;
    SCRunningApplication *host = nil;
    for (SCDisplay *display in content.displays) {
      if (display.displayID == displayID) target = display;
    }
    for (SCRunningApplication *app in content.applications) {
      if (app.processID == getpid()) host = app;
    }
    // Never substitute another monitor, or capture without excluding our windows.
    if (error) return [self fail:"shareable-content"];
    if (!host) return [self fail:"host-not-listed"];
    if (!target || target.width <= 0 || target.height <= 0 ||
        fabs(double(width) * target.height / (double(height) * target.width) - 1) > .015)
      return [self fail:"display-mismatch"];
    SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:target
        excludingApplications:@[host] exceptingWindows:@[]];
    SCStreamConfiguration *config = [SCStreamConfiguration new];
    config.width = width;
    config.height = height;
    config.pixelFormat = kCVPixelFormatType_32BGRA;
    config.colorSpaceName = kCGColorSpaceSRGB;
    config.showsCursor = NO;
    config.queueDepth = 3;
    config.minimumFrameInterval = CMTimeMake(1, 30);
    SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:self];
    dispatch_queue_t queue = dispatch_queue_create("maliang.frames", DISPATCH_QUEUE_SERIAL);
    @synchronized (self) {
      if (self->_closed) return;
      if (![stream addStreamOutput:self type:SCStreamOutputTypeScreen sampleHandlerQueue:queue error:nil]) {
        self->_failure = "stream-output";
        self->_closed = YES;
        return;
      }
      self->_width = width;
      self->_height = height;
      self->_stream = stream;
      [stream startCaptureWithCompletionHandler:^(NSError *failure) {
        if (failure) [self fail:"stream-start"];
        else {
          // close() may have raced startCapture before the stream was running.
          @synchronized (self) {
            if (self->_closed) [stream stopCaptureWithCompletionHandler:nil];
          }
        }
      }];
    }
  }];
}

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
  if (type != SCStreamOutputTypeScreen) return;
  @autoreleasepool {
    NSArray *attachments = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(sample, false);
    NSDictionary *info = attachments.firstObject;
    NSNumber *status = info[SCStreamFrameInfoStatus];
    // Display time is in mach_absolute_time ticks. Callback arrival time cannot
    // establish that a sample was captured after the requested action.
    uint64_t stamp = [info[SCStreamFrameInfoDisplayTime] unsignedLongLongValue];
    @synchronized (self) {
      if (_closed || stream != _stream || (stamp && stamp <= _stamp)) return;
      if (!status || !stamp || !CMSampleBufferIsValid(sample)) {
        _pixels = nil;
        return;
      }
      _stamp = stamp;
      if (status.integerValue == SCFrameStatusIdle) return;
      if (status.integerValue != SCFrameStatusComplete && status.integerValue != SCFrameStatusStarted) {
        _pixels = nil;
        return;
      }
      CVPixelBufferRef buffer = CMSampleBufferGetImageBuffer(sample);
      _pixels = buffer && CVPixelBufferGetWidth(buffer) == _width && CVPixelBufferGetHeight(buffer) == _height
          ? (__bridge id)buffer : nil;
    }
  }
}

- (id)latestAfter:(uint64_t)threshold failure:(const char **)reason {
  @synchronized (self) {
    if (_closed) {
      *reason = _failure;
      return NSNull.null;
    }
    if (!_pixels || _stamp <= threshold) return nil;
    // Don't trust a stalled stream, even when requesting the latest frame.
    uint64_t now = mach_absolute_time();
    mach_timebase_info_data_t scale;
    mach_timebase_info(&scale);
    if (now < _stamp || double(now - _stamp) * scale.numer / scale.denom > 150e6) return nil;
    return _pixels;
  }
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
  [self fail:"stream-stopped"];
}

- (void)fail:(const char *)reason {
  @synchronized (self) {
    if (!_closed) _failure = reason;
  }
  [self close];
}

- (void)close {
  SCStream *stream;
  @synchronized (self) {
    if (_closed) return;
    _closed = YES;
    _pixels = nil;
    stream = _stream;
    _stream = nil;
  }
  [stream removeStreamOutput:self type:SCStreamOutputTypeScreen error:nil];
  [stream stopCaptureWithCompletionHandler:nil];
}
@end

namespace {
void finalize(napi_env, void *data, void *) {
  @autoreleasepool {
    MLFrameStream *source = (__bridge_transfer MLFrameStream *)data;
    [source close];
  }
}

napi_value start(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value args[3], result;
    size_t count = 3;
    uint32_t displayID, width, height;
    napi_get_undefined(env, &result);
    if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || count != 3 ||
        napi_get_value_uint32(env, args[0], &displayID) != napi_ok || !displayID ||
        napi_get_value_uint32(env, args[1], &width) != napi_ok || !width || width > 8192 ||
        napi_get_value_uint32(env, args[2], &height) != napi_ok || !height || height > 8192) return result;
    MLFrameStream *source = [MLFrameStream new];
    void *owned = (__bridge_retained void *)source;
    if (napi_create_external(env, owned, finalize, nullptr, &result) != napi_ok) {
      finalize(env, owned, nullptr);
      return nullptr;
    }
    [source start:displayID width:width height:height];
    return result;
  }
}

napi_value mark(napi_env env, napi_callback_info) {
  napi_value result;
  napi_create_bigint_uint64(env, mach_absolute_time(), &result);
  return result;
}

napi_value closeStream(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value arg, result;
    size_t count = 1;
    void *data;
    if (napi_get_cb_info(env, info, &count, &arg, nullptr, nullptr) == napi_ok && count == 1 &&
        napi_get_value_external(env, arg, &data) == napi_ok) [(__bridge MLFrameStream *)data close];
    napi_get_undefined(env, &result);
    return result;
  }
}

napi_value read(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value args[2], unavailable;
    size_t count = 2;
    uint64_t threshold;
    bool lossless;
    void *data;
    napi_get_undefined(env, &unavailable);
    if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || count != 2 ||
        napi_get_value_external(env, args[0], &data) != napi_ok ||
        napi_get_value_bigint_uint64(env, args[1], &threshold, &lossless) != napi_ok || !lossless) return unavailable;
    const char *failure = nullptr;
    __attribute__((objc_precise_lifetime)) id pixels = [(__bridge MLFrameStream *)data latestAfter:threshold failure:&failure];
    if (failure) {
      napi_value reason;
      napi_create_string_utf8(env, failure, NAPI_AUTO_LENGTH, &reason);
      return reason;
    }
    if (!pixels) {
      napi_value pending;
      napi_get_null(env, &pending);
      return pending;
    }
    if (pixels == NSNull.null) return unavailable;
    CVPixelBufferRef image = (__bridge CVPixelBufferRef)pixels;
    const size_t rowBytes = CVPixelBufferGetWidth(image) * 4;
    const size_t height = CVPixelBufferGetHeight(image);
    const size_t stride = CVPixelBufferGetBytesPerRow(image);
    if (CVPixelBufferGetPixelFormatType(image) != kCVPixelFormatType_32BGRA || stride < rowBytes ||
        CVPixelBufferLockBaseAddress(image, kCVPixelBufferLock_ReadOnly) != kCVReturnSuccess) return unavailable;
    napi_value buffer;
    void *output;
    const uint8_t *base = (const uint8_t *)CVPixelBufferGetBaseAddress(image);
    bool valid = base && napi_create_buffer(env, rowBytes * height, &output, &buffer) == napi_ok;
    if (valid) {
      for (size_t y = 0; y < height; ++y) memcpy((uint8_t *)output + y * rowBytes, base + y * stride, rowBytes);
    }
    CVPixelBufferUnlockBaseAddress(image, kCVPixelBufferLock_ReadOnly);
    return valid ? buffer : unavailable;
  }
}
} // namespace

NAPI_MODULE_INIT() {
  const napi_property_descriptor methods[] = {
    {"start", nullptr, start, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"mark", nullptr, mark, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"read", nullptr, read, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"close", nullptr, closeStream, nullptr, nullptr, nullptr, napi_default, nullptr}
  };
  napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
  return exports;
}
