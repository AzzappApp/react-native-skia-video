#include "VideoCompositionFramesExtractorHostObject.h"

#import "AVAssetTrackUtils.h"
#import "AudioCompositionUtils.h"
#import "RNSVJSIUtils.h"
#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>
#import <algorithm>
#import <mutex>

namespace RNSkiaVideo {

VideoCompositionFramesExtractorHostObject::
    VideoCompositionFramesExtractorHostObject(
        jsi::Runtime& runtime, std::shared_ptr<react::CallInvoker> callInvoker,
        std::shared_ptr<VideoComposition> videoComposition)
    : EventEmitter(runtime, callInvoker), composition(videoComposition) {
  lock = [[NSObject alloc] init];
  transportLock = [[NSObject alloc] init];
  clockLock = [[NSObject alloc] init];
}

VideoCompositionFramesExtractorHostObject::
    ~VideoCompositionFramesExtractorHostObject() {
  this->release();
  // The blocks queued on the decoder queue use this object: wait for them.
  if (decoderQueue != nullptr) {
    dispatch_sync_f(decoderQueue, nullptr, [](void*) {});
  }
}

std::vector<jsi::PropNameID>
VideoCompositionFramesExtractorHostObject::getPropertyNames(jsi::Runtime& rt) {
  std::vector<jsi::PropNameID> result;
  result.push_back(jsi::PropNameID::forUtf8(rt, std::string("prepare")));
  result.push_back(jsi::PropNameID::forUtf8(rt, std::string("play")));
  result.push_back(jsi::PropNameID::forUtf8(rt, std::string("pause")));
  result.push_back(jsi::PropNameID::forUtf8(rt, std::string("seekTo")));
  result.push_back(
      jsi::PropNameID::forUtf8(rt, std::string("decodeCompositionFrames")));
  result.push_back(jsi::PropNameID::forUtf8(rt, std::string("on")));
  result.push_back(jsi::PropNameID::forUtf8(rt, std::string("dispose")));
  result.push_back(jsi::PropNameID::forUtf8(rt, std::string("currentTime")));
  result.push_back(jsi::PropNameID::forUtf8(rt, std::string("isLooping")));
  result.push_back(jsi::PropNameID::forUtf8(rt, std::string("isPlaying")));
  result.push_back(jsi::PropNameID::forUtf8(rt, std::string("volume")));
  return result;
}

jsi::Value VideoCompositionFramesExtractorHostObject::get(
    jsi::Runtime& runtime, const jsi::PropNameID& propNameId) {
  auto propName = propNameId.utf8(runtime);
  if (propName == "prepare") {
    return jsi::Function::createFromHostFunction(
        runtime, jsi::PropNameID::forAscii(runtime, "prepare"), 0,
        [this](jsi::Runtime& runtime, const jsi::Value& thisValue,
               const jsi::Value* arguments, size_t count) -> jsi::Value {
          if (!released.test()) {
            prepare();
          }
          return jsi::Value::undefined();
        });
  } else if (propName == "play") {
    return jsi::Function::createFromHostFunction(
        runtime, jsi::PropNameID::forAscii(runtime, "play"), 0,
        [this](jsi::Runtime& runtime, const jsi::Value& thisValue,
               const jsi::Value* arguments, size_t count) -> jsi::Value {
          if (!released.test()) {
            if (initialized) {
              play();
            } else {
              playWhenReady = true;
            }
          }
          return jsi::Value::undefined();
        });
  } else if (propName == "pause") {
    return jsi::Function::createFromHostFunction(
        runtime, jsi::PropNameID::forAscii(runtime, "pause"), 0,
        [this](jsi::Runtime& runtime, const jsi::Value& thisValue,
               const jsi::Value* arguments, size_t count) -> jsi::Value {
          if (!released.test()) {
            if (initialized) {
              pause();
            } else {
              playWhenReady = false;
            }
          }
          return jsi::Value::undefined();
        });
  } else if (propName == "seekTo") {
    return jsi::Function::createFromHostFunction(
        runtime, jsi::PropNameID::forAscii(runtime, "seekTo"), 1,
        [this](jsi::Runtime& runtime, const jsi::Value& thisValue,
               const jsi::Value* arguments, size_t count) -> jsi::Value {
          if (!released.test()) {
            seekTo(
                CMTimeMakeWithSeconds(arguments[0].asNumber(), NSEC_PER_SEC));
          }
          return jsi::Value::undefined();
        });
  } else if (propName == "decodeCompositionFrames") {
    return jsi::Function::createFromHostFunction(
        runtime, jsi::PropNameID::forAscii(runtime, "decodeCompositionFrames"),
        0,
        [this](jsi::Runtime& runtime, const jsi::Value& thisValue,
               const jsi::Value* arguments, size_t count) -> jsi::Value {
          @synchronized(lock) {
            auto frames = jsi::Object(runtime);
            if (released.test() || !initialized) {
              return frames;
            }
            auto currentTime = getCurrentTime();
            for (const auto& entry : itemDecoders) {
              auto itemId = entry.first;
              auto decoder = entry.second;

              // Only the live items' frames are handed out: the last frame of
              // an item that is not live is dropped, and JS releases what it
              // made of it.
              if (!decoder->getItem()->isLiveAt(
                      CMTimeGetSeconds(currentTime))) {
                currentFrames.erase(itemId);
                continue;
              }
              auto previousFrame = currentFrames[itemId];
              auto frame =
                  decoder->acquireFrameForTime(currentTime, !previousFrame);
              if (frame) {
                currentFrames[itemId] = frame;
              } else {
                frame = previousFrame;
              }
              if (frame) {
                frames.setProperty(
                    runtime, entry.first.c_str(),
                    jsi::Object::createFromHostObject(runtime, frame));
              }
            }
            return frames;
          }
        });
  } else if (propName == "on") {
    return jsi::Function::createFromHostFunction(
        runtime, jsi::PropNameID::forAscii(runtime, "on"), 2,
        [this](jsi::Runtime& runtime, const jsi::Value& thisValue,
               const jsi::Value* arguments, size_t count) -> jsi::Value {
          @synchronized(lock) {
            if (released.test()) {
              return jsi::Function::createFromHostFunction(
                  runtime, jsi::PropNameID::forAscii(runtime, "on"), 2,
                  [](jsi::Runtime& runtime, const jsi::Value& thisValue,
                     const jsi::Value* arguments, size_t count) -> jsi::Value {
                    return jsi::Value::undefined();
                  });
            }
            auto name = arguments[0].asString(runtime).utf8(runtime);
            auto handler = arguments[1].asObject(runtime).asFunction(runtime);
            return this->on(name, std::move(handler));
          }
        });
  } else if (propName == "dispose") {
    return jsi::Function::createFromHostFunction(
        runtime, jsi::PropNameID::forAscii(runtime, "dispose"), 0,
        [this](jsi::Runtime& runtime, const jsi::Value& thisValue,
               const jsi::Value* arguments, size_t count) -> jsi::Value {
          this->release();
          return jsi::Value::undefined();
        });
  } else if (propName == "currentTime") {
    return jsi::Value(released.test() ? 0 : CMTimeGetSeconds(getCurrentTime()));
  } else if (propName == "isLooping") {
    return jsi::Value(!released.test() && isLooping);
  } else if (propName == "volume") {
    return jsi::Value(released.test() ? 0 : (double)volume);
  } else if (propName == "isPlaying") {
    @synchronized(clockLock) {
      return jsi::Value(!released.test() && isPlaying);
    }
  }
  return jsi::Value::undefined();
}

void VideoCompositionFramesExtractorHostObject::set(
    jsi::Runtime& runtime, const jsi::PropNameID& propNameId,
    const jsi::Value& value) {
  if (released.test()) {
    return;
  }
  auto propName = propNameId.utf8(runtime);
  if (propName == "isLooping") {
    isLooping = value.asBool();
    pausedFramesDecoded = false;
  } else if (propName == "volume") {
    volume = (float)std::max(0.0, std::min(1.0, value.asNumber()));
    @synchronized(lock) {
      if (audioPlayer) {
        audioPlayer.volume = volume;
      }
    }
  }
}

void VideoCompositionFramesExtractorHostObject::prepare() {
  // Once: a second display link would decode along with the first.
  if (prepared.test_and_set()) {
    return;
  }
  dispatch_queue_attr_t attr = dispatch_queue_attr_make_with_qos_class(
      DISPATCH_QUEUE_SERIAL, QOS_CLASS_UTILITY, 0);
  decoderQueue =
      dispatch_queue_create("ReactNativeVideoCompositionItemDecoder", attr);
  dispatch_async(decoderQueue, ^{
    this->init();
  });

  // Each refresh of the display queues a decoding pass, unless one is
  // already queued: a pass longer than a refresh doesn't pile up others.
  // `this` outlives the passes: no tick queues one once the display link is
  // invalidated (see RNSVDisplayLinkWrapper), and the destructor waits for
  // the queued ones.
  dispatch_queue_t queue = decoderQueue;
  displayLink = [[RNSVDisplayLinkWrapper alloc]
      initWithUpdateBlock:^(CADisplayLink* displayLink) {
        if (passQueued.test_and_set()) {
          return;
        }
        dispatch_async(queue, ^{
          passQueued.clear();
          decodeFrames();
        });
      }];
  [displayLink start];
}

void VideoCompositionFramesExtractorHostObject::decodeFrames() {
  // The items are decoded in parallel, on GCD's threads rather than a new
  // thread per item and per refresh.
  dispatch_group_t group = dispatch_group_create();
  dispatch_queue_t decodingQueue =
      dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
  std::mutex errorsMutex;
  std::vector<NSError*> errors;
  auto errorsMutexPtr = &errorsMutex;
  auto errorsPtr = &errors;
  std::vector<std::shared_ptr<VideoCompositionItemDecoder>> closing;
  // Before `lock`, never after: play and pause wait for the pass to be done
  // with the clock, the clock read below is still the clock's when the end of
  // the composition stops or loops it. Waiting for play here, the UI thread is
  // not kept waiting for `lock`.
  @synchronized(transportLock) {
    @synchronized(lock) {
      if (released.test() || !initialized) {
        return;
      }
      bool playing;
      CMTime currentTime;
      @synchronized(clockLock) {
        playing = isPlaying;
        currentTime = getCurrentTime();
      }
      if (!playing && pausedFramesDecoded) {
        return;
      }
      if (CMTimeGetSeconds(currentTime) >= composition->duration) {
        if (!completeEmitted) {
          completeEmitted = true;
          emit("complete", jsi::Value::null());
        }
        if (isLooping) {
          currentTime = kCMTimeZero;
          @synchronized(clockLock) {
            startDate = [NSDate date];
          }
          if (audioPlayer) {
            [audioPlayer seekToTime:kCMTimeZero
                    toleranceBefore:kCMTimeZero
                     toleranceAfter:kCMTimeZero
                  completionHandler:^(BOOL){
                  }];
          }
        } else {
          @synchronized(clockLock) {
            isPlaying = false;
          }
          // Under transportLock: a play() made since the clock was read would
          // have its audio player paused here, and the clock frozen with it.
          if (audioPlayer) {
            [audioPlayer pause];
          }
          return;
        }
      } else {
        completeEmitted = false;
      }
      // Before the decoding starts: a pass that a seek cancels set it before
      // the seek resets it (see seekTo), and is made again.
      pausedFramesDecoded = !playing;
      for (const auto& entry : itemDecoders) {
        auto decoder = entry.second;
        if (!decoder) {
          continue;
        }
        auto decodingTime = getDecodingTime(*decoder->getItem(), currentTime);
        if (!decodingTime) {
          // Not decoded: the reader and its frames are released, below.
          closing.push_back(decoder);
          continue;
        }
        // Read under `lock`, with the clock: a pass that read the clock from
        // before a seek read the generation from before it too, and the
        // decoders' seek, made outside of `lock`, cancels it (see seekTo and
        // advanceDecoder). So does release, once it set `released`.
        CMTime time = *decodingTime;
        bool nextLoop = decodesNextLoop(*decoder->getItem());
        uint64_t generation = decoder->getGeneration();
        dispatch_group_async(group, decodingQueue, ^{
          try {
            decoder->advanceDecoder(time, nextLoop, generation);
          } catch (NSError* error) {
            std::lock_guard<std::mutex> errorsLock(*errorsMutexPtr);
            errorsPtr->push_back(error);
          }
        });
      }
    }
  }
  // Outside of the lock decodeCompositionFrames takes on the UI thread:
  // cancelling a reader takes a while.
  for (const auto& decoder : closing) {
    decoder->release();
  }
  dispatch_group_wait(group, DISPATCH_TIME_FOREVER);
  for (NSError* error : errors) {
    // A reader that could not be set up (reported once, see advanceDecoder).
    emit("error", [=](jsi::Runtime& runtime) -> jsi::Value {
      return RNSkiaVideo::NSErrorToJSI(runtime, error);
    });
  }
}

void VideoCompositionFramesExtractorHostObject::init() {
  bool playNow = false;
  @synchronized(lock) {
    if (released.test()) {
      return;
    }
    try {
      // Assets are shared between the video decoders and the audio
      // composition so a same file is never opened twice.
      NSMutableDictionary<NSString*, AVURLAsset*>* assetCache =
          [NSMutableDictionary dictionary];
      for (const auto& item : composition->items) {
        if (!item->isVideo) {
          continue;
        }
        itemDecoders[item->id] = std::make_shared<VideoCompositionItemDecoder>(
            item, true, getOrCreateAsset(item->path, assetCache));
      }
      if (composition->hasAudio()) {
        auto audioComposition = buildAudioComposition(composition, assetCache);
        if (audioComposition.composition) {
          AVPlayerItem* playerItem =
              [AVPlayerItem playerItemWithAsset:audioComposition.composition];
          if (audioComposition.audioMix) {
            playerItem.audioMix = audioComposition.audioMix;
          }
          AVPlayer* player = [AVPlayer playerWithPlayerItem:playerItem];
          player.actionAtItemEnd = AVPlayerActionAtItemEndNone;
          player.automaticallyWaitsToMinimizeStalling = NO;
          // a volume set before init applies from the first sample
          player.volume = volume;
          CMTime position;
          @synchronized(clockLock) {
            audioPlayer = player;
            position = pausePosition;
          }
          if (CMTimeCompare(position, kCMTimeZero) > 0) {
            [player seekToTime:position
                toleranceBefore:kCMTimeZero
                 toleranceAfter:kCMTimeZero];
          }
        }
      }
      // The item decoders set their readers up where the clock is when they
      // first decode (see advanceDecoder): a seek issued before init (a
      // player positioned right after it is created, as when a change of the
      // composition rebuilds it) applies to them too.
    } catch (NSError* error) {
      itemDecoders.clear();
      @synchronized(clockLock) {
        audioPlayer = nil;
      }
      emit("error", [=](jsi::Runtime& runtime) -> jsi::Value {
        return RNSkiaVideo::NSErrorToJSI(runtime, error);
      });
      return;
    }
    initialized = true;
    playNow = playWhenReady;
  }
  // Outside of `lock`: play takes transportLock, which comes before it.
  if (playNow) {
    play();
  }
  this->emit("ready", jsi::Value::null());
}

// The clock (startDate, pausePosition, isPlaying) is read and written under
// `clockLock`, and so is `audioPlayer` by getCurrentTime: play, pause and
// seekTo run on the JS thread, getCurrentTime on the UI thread and the
// decoder queue, which also stops the clock at the end of the composition.
// startDate is a strong reference: read while another thread replaced it, it
// could be read once released. Not `lock`, which init holds while it opens
// the assets: reading the clock would wait for it.
//
// The audio player is driven outside of `clockLock`: getCurrentTime, called
// by the UI thread at every frame, would wait for it. play, pause and the end
// of the composition (decodeFrames) drive it, and change the clock, under
// `transportLock` instead: one at a time.
//
// Lock order: `transportLock`, `lock`, then `clockLock`.

void VideoCompositionFramesExtractorHostObject::play() {
  @synchronized(transportLock) {
    AVPlayer* player;
    @synchronized(clockLock) {
      // Already playing: nothing to do. Without an audio player, the clock
      // would restart from a zero pausePosition: a seek followed by play
      // would land at the beginning instead.
      if (isPlaying) {
        return;
      }
      player = audioPlayer;
    }
    // Before the clock starts: once it does, the audio player is the clock.
    if (player) {
      if (CMTimeGetSeconds(player.currentTime) >= composition->duration) {
        [player seekToTime:kCMTimeZero
            toleranceBefore:kCMTimeZero
             toleranceAfter:kCMTimeZero];
      }
      [player play];
    }
    @synchronized(clockLock) {
      startDate = [NSDate
          dateWithTimeIntervalSinceNow:-CMTimeGetSeconds(pausePosition)];
      pausePosition = kCMTimeZero;
      isPlaying = true;
    }
  }
}

void VideoCompositionFramesExtractorHostObject::pause() {
  @synchronized(transportLock) {
    AVPlayer* player;
    @synchronized(clockLock) {
      if (!isPlaying) {
        return;
      }
      pausePosition = getCurrentTime();
      isPlaying = false;
      pausedFramesDecoded = false;
      player = audioPlayer;
    }
    [player pause];
  }
}

void VideoCompositionFramesExtractorHostObject::seekTo(CMTime time) {
  std::vector<std::shared_ptr<VideoCompositionItemDecoder>> decoders;
  AVPlayer* player;
  // Under `lock`, which decodeFrames reads the clock and the decoders'
  // generations with: a pass that reads the clock from before the seek reads
  // the generations from before it too, and is cancelled by the decoders'
  // seek (see advanceDecoder).
  @synchronized(lock) {
    @synchronized(clockLock) {
      if (isPlaying) {
        startDate =
            [NSDate dateWithTimeIntervalSinceNow:-CMTimeGetSeconds(time)];
      } else {
        pausePosition = time;
      }
      player = audioPlayer;
    }
    for (const auto& entry : itemDecoders) {
      decoders.push_back(entry.second);
    }
  }
  if (player) {
    [player seekToTime:time
        toleranceBefore:kCMTimeZero
         toleranceAfter:kCMTimeZero];
  }
  // Not under the lock, which decodeCompositionFrames takes on the UI thread
  // at every frame: a decoder's seek waits for its decoding pass to give up
  // (one frame), and cancels its reader.
  VideoCompositionItemDecoder::seek(decoders);
  // After the decoders' seek: a pass made before it decoded for nothing.
  pausedFramesDecoded = false;
}

std::optional<CMTime>
VideoCompositionFramesExtractorHostObject::getDecodingTime(
    const VideoCompositionItem& item, CMTime time) {
  double seconds = CMTimeGetSeconds(time);
  if (item.isDecodedAt(seconds)) {
    return time;
  }
  // The items of the start of a looping composition are opened before it
  // loops, at the time of the next loop.
  if (isLooping && item.isDecodedAt(seconds - composition->duration)) {
    return CMTimeSubtract(
        time, CMTimeMakeWithSeconds(composition->duration, NSEC_PER_SEC));
  }
  return std::nullopt;
}

bool VideoCompositionFramesExtractorHostObject::decodesNextLoop(
    const VideoCompositionItem& item) {
  return isLooping && item.isDecodedAt(composition->duration) &&
         item.isDecodedAt(0);
}

CMTime VideoCompositionFramesExtractorHostObject::getCurrentTime() {
  @synchronized(clockLock) {
    if (isPlaying) {
      // When the composition has audio, the audio player is the master clock.
      if (audioPlayer) {
        CMTime time = audioPlayer.currentTime;
        if (CMTIME_IS_NUMERIC(time)) {
          return time;
        }
      }
      NSTimeInterval elapsedTime =
          [[NSDate date] timeIntervalSinceDate:startDate];
      return CMTimeMakeWithSeconds(elapsedTime, NSEC_PER_SEC);
    } else {
      return pausePosition;
    }
  }
}

void VideoCompositionFramesExtractorHostObject::release() {
  std::vector<std::shared_ptr<VideoCompositionItemDecoder>> decoders;
  @synchronized(lock) {
    if (released.test_and_set()) {
      return;
    }
    for (const auto& entry : itemDecoders) {
      if (entry.second) {
        decoders.push_back(entry.second);
      }
    }
    itemDecoders.clear();
    currentFrames.clear();
    AVPlayer* player;
    @synchronized(clockLock) {
      player = audioPlayer;
      audioPlayer = nil;
    }
    if (player) {
      [player pause];
      [player replaceCurrentItemWithPlayerItem:nil];
    }
  }
  // Outside of the lock, as in seekTo: each waits for its decoding pass to
  // give up, and cancels its reader.
  try {
    for (const auto& decoder : decoders) {
      decoder->release();
    }
  } catch (...) {
  }
  removeAllListeners();
  if (displayLink != nullptr) {
    [displayLink invalidate];
    displayLink = nullptr;
  }
}

} // namespace RNSkiaVideo

@implementation RNSVDisplayLinkWrapper

- (instancetype)initWithUpdateBlock:
    (void (^)(CADisplayLink* displayLink))updateBlock {
  self = [super init];
  if (self) {
    _updateBlock = [updateBlock copy];
    _displayLink =
        [CADisplayLink displayLinkWithTarget:self
                                    selector:@selector(displayLinkFired:)];
  }
  return self;
}

- (void)displayLinkFired:(CADisplayLink*)displayLink {
  // Under the lock invalidate takes: once it returns, no tick runs the block
  // anymore, and what the ticks queued was queued before.
  @synchronized(self) {
    if (self.updateBlock) {
      self.updateBlock(displayLink);
    }
  }
}

- (void)start {
  [self.displayLink addToRunLoop:[NSRunLoop mainRunLoop]
                         forMode:NSRunLoopCommonModes];
}

- (void)invalidate {
  @synchronized(self) {
    [self.displayLink invalidate];
    self.displayLink = nil;
    self.updateBlock = nil;
  }
}

@end
