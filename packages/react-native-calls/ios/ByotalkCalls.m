// The sound of a call: output routing and the screen. WebRTC itself starts and stops the audio session.
#import <AVFoundation/AVFoundation.h>
#import <React/RCTBridgeModule.h>
#import <React/RCTInvalidating.h>
#import <UIKit/UIKit.h>
#import <WebRTC/WebRTC.h>

static NSString *const kSpeaker = @"speaker";
static NSString *const kEarpiece = @"earpiece";
static NSString *const kWired = @"wired";
static NSString *const kBluetooth = @"bluetooth";

static NSString *RouteOf(NSString *port) {
  if ([port isEqualToString:AVAudioSessionPortBuiltInSpeaker]) return kSpeaker;
  if ([port isEqualToString:AVAudioSessionPortBuiltInReceiver]) return kEarpiece;
  if ([@[ AVAudioSessionPortHeadphones, AVAudioSessionPortHeadsetMic, AVAudioSessionPortUSBAudio, AVAudioSessionPortLineOut ] containsObject:port]) return kWired;
  if ([@[ AVAudioSessionPortBluetoothHFP, AVAudioSessionPortBluetoothA2DP, AVAudioSessionPortBluetoothLE, AVAudioSessionPortCarAudio ] containsObject:port]) return kBluetooth;
  return nil;
}

@interface ByotalkCalls : NSObject <RCTBridgeModule, RCTInvalidating, RTCAudioSessionDelegate>
@end

@implementation ByotalkCalls {
  dispatch_queue_t _queue; // everything except UIKit runs here
  BOOL _running, _speaker;
  NSInteger _session; // counts calls, so a late clean-up does not touch the next call
  BOOL _saved;
  NSString *_category, *_mode;
  AVAudioSessionCategoryOptions _options;
  RTCAudioSessionConfiguration *_configuration;
  NSString *_chosen; // by the user; nil: automatic
  NSArray<NSString *> *_routes;
  BOOL _headphones; // without a microphone: iOS lists them only while they play
  BOOL _screenOn;   // main thread
}

@synthesize callableJSModules = _callableJSModules;

RCT_EXPORT_MODULE()

+ (BOOL)requiresMainQueueSetup {
  return NO;
}

- (instancetype)init {
  if (self = [super init]) _queue = dispatch_queue_create("com.byotalk.calls", DISPATCH_QUEUE_SERIAL);
  return self;
}

- (dispatch_queue_t)methodQueue {
  return _queue;
}

RCT_EXPORT_METHOD(update:(BOOL)speaker video:(BOOL)video microphone:(BOOL)microphone) {
  BOOL apply = !_running || speaker != _speaker;
  _speaker = speaker;
  if (!_running) [self start];
  if (apply) [self apply];
  [self keepScreenOn:video];
}

RCT_EXPORT_METHOD(setRoute:(nullable NSString *)route) {
  if (!_running) return;
  _chosen = [_routes containsObject:route ?: @""] ? route : nil;
  [self apply];
}

RCT_EXPORT_METHOD(stop) {
  [self end];
}

- (void)invalidate {
  // The app reloads: no JavaScript is left to end the call.
  dispatch_async(_queue, ^{
    [self end];
  });
}

- (void)start {
  _running = YES;
  _session++;
  _chosen = nil;
  _headphones = NO;
  if (!_saved) {
    AVAudioSession *av = AVAudioSession.sharedInstance;
    _saved = YES;
    _category = av.category;
    _mode = av.mode;
    _options = av.categoryOptions;
    _configuration = [RTCAudioSessionConfiguration webRTCConfiguration];
  }
  _routes = [self findRoutes];
  [RTCAudioSession.sharedInstance addDelegate:self];
}

- (void)end {
  if (!_running) return;
  _running = NO;
  [RTCAudioSession.sharedInstance removeDelegate:self];
  [self screenOffAtEar:NO];
  [self keepScreenOn:NO];
  // WebRTC needs a moment to stop the microphone; changing the category under it makes a noise.
  NSInteger session = _session;
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), _queue, ^{
    if (self->_running || session != self->_session) return;
    self->_saved = NO;
    [RTCAudioSessionConfiguration setWebRTCConfiguration:self->_configuration];
    RTCAudioSession *rtc = RTCAudioSession.sharedInstance;
    [rtc lockForConfiguration];
    [rtc overrideOutputAudioPort:AVAudioSessionPortOverrideNone error:nil];
    [rtc setPreferredInput:nil error:nil];
    [rtc.session setCategory:self->_category mode:self->_mode options:self->_options error:nil];
    [rtc unlockForConfiguration];
  });
}

- (void)apply {
  BOOL loud = _chosen ? [_chosen isEqualToString:kSpeaker] : _speaker;
  RTCAudioSessionConfiguration *c = [[RTCAudioSessionConfiguration alloc] init];
  c.category = AVAudioSessionCategoryPlayAndRecord;
  // DefaultToSpeaker replaces only the earpiece: a connected headset still wins.
  c.categoryOptions = AVAudioSessionCategoryOptionAllowBluetooth | (loud ? AVAudioSessionCategoryOptionDefaultToSpeaker : 0);
  c.mode = loud ? AVAudioSessionModeVideoChat : AVAudioSessionModeVoiceChat;
  [RTCAudioSessionConfiguration setWebRTCConfiguration:c]; // for when WebRTC starts the session, now or after an interruption

  RTCAudioSession *rtc = RTCAudioSession.sharedInstance;
  [rtc lockForConfiguration];
  NSError *error;
  if (![rtc setConfiguration:c error:&error]) NSLog(@"[ByotalkCalls] %@", error);
  // The input decides the output, except for the loudspeaker.
  AVAudioSessionPortDescription *input;
  if (_chosen && ![_chosen isEqualToString:kSpeaker]) {
    for (AVAudioSessionPortDescription *port in rtc.session.availableInputs) {
      BOOL builtIn = [port.portType isEqualToString:AVAudioSessionPortBuiltInMic];
      if ([_chosen isEqualToString:kEarpiece] ? builtIn : [RouteOf(port.portType) isEqualToString:_chosen]) {
        input = port;
        break;
      }
    }
  }
  [rtc setPreferredInput:input error:nil];
  [rtc overrideOutputAudioPort:[_chosen isEqualToString:kSpeaker] ? AVAudioSessionPortOverrideSpeaker : AVAudioSessionPortOverrideNone error:nil];
  [rtc unlockForConfiguration];
  [self report];
}

- (NSArray<NSString *> *)findRoutes {
  AVAudioSession *av = AVAudioSession.sharedInstance;
  NSMutableOrderedSet<NSString *> *found = [NSMutableOrderedSet orderedSetWithObject:kSpeaker];
  for (AVAudioSessionPortDescription *port in av.currentRoute.outputs) {
    if ([RouteOf(port.portType) isEqualToString:kWired]) _headphones = YES;
  }
  if (_headphones) [found addObject:kWired];
  for (AVAudioSessionPortDescription *port in av.availableInputs) {
    NSString *route = RouteOf(port.portType);
    if (route) [found addObject:route];
  }
  // The plug replaces the earpiece; an iPad has none.
  if (![found containsObject:kWired] && UIDevice.currentDevice.userInterfaceIdiom == UIUserInterfaceIdiomPhone) [found insertObject:kEarpiece atIndex:1];
  return found.array;
}

- (void)report {
  NSString *route;
  for (AVAudioSessionPortDescription *port in AVAudioSession.sharedInstance.currentRoute.outputs) route = route ?: RouteOf(port.portType);
  [self screenOffAtEar:[route isEqualToString:kEarpiece]];
  [_callableJSModules invokeModule:@"RCTDeviceEventEmitter"
                            method:@"emit"
                          withArgs:@[ @"ByotalkCallAudio", @{@"route" : route ?: kSpeaker, @"routes" : _routes} ]];
}

- (void)screenOffAtEar:(BOOL)on {
  dispatch_async(dispatch_get_main_queue(), ^{
    UIDevice.currentDevice.proximityMonitoringEnabled = on;
  });
}

- (void)keepScreenOn:(BOOL)on {
  dispatch_async(dispatch_get_main_queue(), ^{
    if (on == self->_screenOn) return;
    self->_screenOn = on;
    UIApplication.sharedApplication.idleTimerDisabled = on;
  });
}

#pragma mark - RTCAudioSessionDelegate (on WebRTC's threads)

- (void)audioSessionDidChangeRoute:(RTCAudioSession *)session
                            reason:(AVAudioSessionRouteChangeReason)reason
                     previousRoute:(AVAudioSessionRouteDescription *)previousRoute {
  dispatch_async(_queue, ^{
    if (!self->_running) return;
    if (reason == AVAudioSessionRouteChangeReasonOldDeviceUnavailable) self->_headphones = NO;
    NSArray *before = self->_routes;
    self->_routes = [self findRoutes];
    BOOL connected = NO;
    for (NSString *route in @[ kWired, kBluetooth ]) connected |= [self->_routes containsObject:route] && ![before containsObject:route];
    BOOL gone = self->_chosen && ![self->_routes containsObject:self->_chosen];
    if (self->_chosen && (connected || gone)) {
      self->_chosen = nil; // iOS then uses the headset that was connected last
      [self apply];
    } else {
      [self report];
    }
  });
}

// WebRTC has just activated the session, which drops the choice of output.
- (void)audioSessionDidStartPlayOrRecord:(RTCAudioSession *)session {
  dispatch_async(_queue, ^{
    if (self->_running) [self apply];
  });
}

- (void)audioSessionDidEndInterruption:(RTCAudioSession *)session shouldResumeSession:(BOOL)shouldResumeSession {
  dispatch_async(_queue, ^{
    if (self->_running) [self apply];
  });
}

@end
