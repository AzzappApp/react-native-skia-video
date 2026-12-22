#include "VideoCompositionItemDecoder.h"

#import "AVAssetTrackUtils.h"
#import "AudioCompositionUtils.h"
#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>

namespace RNSkiaVideo {

VideoCompositionItemDecoder::VideoCompositionItemDecoder(
    std::shared_ptr<VideoCompositionItem> item, bool realTime,
    AVURLAsset* sharedAsset) {
  this->item = item;
  this->realTime = realTime;
  lock = [[NSObject alloc] init];
  NSString* path =
      [NSString stringWithCString:item->path.c_str()
                         encoding:[NSString defaultCStringEncoding]];
  asset = sharedAsset ?: getOrCreateAsset(item->path, nil);
  videoTrack = [[asset tracksWithMediaType:AVMediaTypeVideo] firstObject];
  if (!videoTrack) {
    throw [NSError
        errorWithDomain:@"com.azzapp.rnskv"
                   code:0
               userInfo:@{
                 NSLocalizedDescriptionKey : [NSString
                     stringWithFormat:@"No video track for path: %@", path]
               }];
  }
  segments = videoTrack.segments;
  width = videoTrack.naturalSize.width;
  height = videoTrack.naturalSize.height;
  rotation = AVAssetTrackUtils::GetTrackRotationInDegree(videoTrack);
  currentFrame = nullptr;
  // The reader is set up by advanceDecoder, while the item is live.
}

void VideoCompositionItemDecoder::setupReader(CMTime initialTime) {
  NSError* error = nil;
  assetReader = [AVAssetReader assetReaderWithAsset:asset error:&error];
  if (error) {
    throw error;
  }

  auto startTime = CMTimeMakeWithSeconds(item->startTime, NSEC_PER_SEC);
  double local =
      MAX((CMTimeGetSeconds(initialTime) - item->compositionStartTime), 0);
  double within = local;
  double passage = item->duration;
  cycleStart = item->compositionStartTime;
  if (item->loops()) {
    // position the reader inside the cycle that contains initialTime; past
    // the passage, the reader has nothing left to read (the last frame
    // holds) until advanceDecoder prepares the next cycle
    double cycle = floor(local / item->loopPeriod);
    within = MIN(local - cycle * item->loopPeriod, item->loopDuration);
    passage = item->loopDuration;
    cycleStart = item->compositionStartTime + cycle * item->loopPeriod;
  }
  assetReader.timeRange = CMTimeRangeMake(
      CMTimeAdd(startTime, CMTimeMakeWithSeconds(within, NSEC_PER_SEC)),
      CMTimeMakeWithSeconds(MAX(passage - within, 0), NSEC_PER_SEC));

  // NV12 is the decoder's native output: requesting BGRA would make
  // VideoToolbox convert every frame. The YUV to RGB conversion happens on the
  // GPU when the frame is drawn into a texture (React Native WebGPU's
  // importExternalTexture), which needs IOSurface-backed buffers. The frames
  // are SDR BT.709, HDR video (an iPhone's HLG) tone mapped by VideoToolbox:
  // the GPU conversion applies the BT.709 matrix only (see
  // src/frameImages/gpuConversion.ts).
  NSDictionary* pixBuffAttributes = @{
    (id)kCVPixelBufferPixelFormatTypeKey :
        @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
    (id)kCVPixelBufferIOSurfacePropertiesKey : @{},
    (id)kCVPixelBufferMetalCompatibilityKey : @YES,
    AVVideoColorPropertiesKey : @{
      AVVideoColorPrimariesKey : AVVideoColorPrimaries_ITU_R_709_2,
      AVVideoTransferFunctionKey : AVVideoTransferFunction_ITU_R_709_2,
      AVVideoYCbCrMatrixKey : AVVideoYCbCrMatrix_ITU_R_709_2,
    },
  };
  CGSize resolution = item->resolution;
  if ((resolution.width <= 0 || resolution.height <= 0) &&
      item->maxLongSide > 0) {
    // Resolved HERE and nowhere else: `naturalSize` is the file's encoded
    // frame, and the output settings below are read in that same orientation.
    // A caller capping the size itself would have to pass encoded dimensions,
    // the ones it cannot know, since every API hands it display dimensions
    // (a portrait phone clip is a 1920x1080 file with a 90° transform). Ask
    // it for the long side and there is nothing left to get wrong.
    CGSize natural = videoTrack.naturalSize;
    double longSide = MAX(natural.width, natural.height);
    if (longSide > item->maxLongSide) {
      // Even sizes: the frames are 4:2:0, their chroma planes half the size.
      double scale = item->maxLongSide / longSide;
      resolution = CGSizeMake(MAX(2, 2 * round(natural.width * scale / 2)),
                              MAX(2, 2 * round(natural.height * scale / 2)));
    }
  }
  if (resolution.width > 0 && resolution.height > 0) {
    pixBuffAttributes =
        [NSMutableDictionary dictionaryWithDictionary:pixBuffAttributes];
    [pixBuffAttributes setValue:@(resolution.width)
                         forKey:(id)kCVPixelBufferWidthKey];
    [pixBuffAttributes setValue:@(resolution.height)
                         forKey:(id)kCVPixelBufferHeightKey];
    width = resolution.width;
    height = resolution.height;
  }

  AVAssetReaderOutput* assetReaderOutput =
      [[AVAssetReaderTrackOutput alloc] initWithTrack:videoTrack
                                       outputSettings:pixBuffAttributes];
  // The decoded buffers are handed to the GPU as is, never modified: no need
  // for the reader to copy them.
  assetReaderOutput.alwaysCopiesSampleData = NO;
  [assetReader addOutput:assetReaderOutput];
  [assetReader startReading];
}

// Slow-motion videos (e.g. those recorded by the iPhone camera) store every
// frame in the short *source* (media) timeline but expose a stretched
// presentation duration through the track's segment time mappings. The raw
// AVAssetReaderTrackOutput hands us samples with their source timestamps and
// ignores those mappings, so we remap each sample into the *target*
// (presentation) timeline that the composition uses. For regular videos the
// single segment is an identity mapping and this is a no-op.
double VideoCompositionItemDecoder::mapSourceTimeToTarget(CMTime sourceTime) {
  if (segments == nil || segments.count == 0) {
    return CMTimeGetSeconds(sourceTime);
  }
  AVAssetTrackSegment* matching = nil;
  for (AVAssetTrackSegment* segment in segments) {
    if (segment.empty) {
      continue;
    }
    CMTimeRange source = segment.timeMapping.source;
    if (!CMTIMERANGE_IS_VALID(source) || source.duration.value == 0) {
      continue;
    }
    if (CMTimeCompare(sourceTime, source.start) >= 0) {
      // Keep the latest segment starting at or before the sample so that
      // samples falling past a segment's end extrapolate from the nearest
      // mapping instead of desyncing back to an identity timeline.
      matching = segment;
      if (CMTimeCompare(sourceTime, CMTimeRangeGetEnd(source)) < 0) {
        break;
      }
    } else if (matching == nil) {
      matching = segment;
      break;
    }
  }
  if (matching == nil) {
    return CMTimeGetSeconds(sourceTime);
  }
  CMTime target = CMTimeMapTimeFromRangeToRange(
      sourceTime, matching.timeMapping.source, matching.timeMapping.target);
  return CMTimeGetSeconds(target);
}

#define DECODER_INPUT_TIME_ADVANCE 0.1
// A looping item switches to its next cycle this long after its passage
// ended: the consumer has had a tick to acquire the passage's last frame.
#define LOOP_SWITCH_DELAY 0.1

double VideoCompositionItemDecoder::passageSeconds() const {
  return item->loops() ? item->loopDuration : item->duration;
}

void VideoCompositionItemDecoder::advanceDecoder(
    CMTime currentTime, bool decodeNextLoop,
    std::optional<uint64_t> expectedGeneration) {
  @synchronized(lock) {
    // A release (a seek included) bumps the generation before it waits for
    // this lock: the pass gives up at its next frame rather than decoding to
    // its end, hundreds of milliseconds from a keyframe far before the target.
    // A pass that read the generation after the bump, and took the lock
    // before the release, gives up as well (see pendingReleases).
    uint64_t passGeneration = generation;
    auto isStale = [&] {
      return generation != passGeneration || pendingReleases > 0;
    };
    if ((expectedGeneration && *expectedGeneration != passGeneration) ||
        isStale()) {
      return;
    }
    if (item->loops()) {
      double now = CMTimeGetSeconds(currentTime);
      double nextCycleStart = cycleStart + item->loopPeriod;
      double itemEnd = item->compositionStartTime + item->duration;
      bool jumpedBack = lastAdvanceTime >= 0 && now < lastAdvanceTime - 0.5;
      lastAdvanceTime = now;
      if (jumpedBack) {
        // the composition wrapped (or the clock jumped back): reposition the
        // reader where the clock is — explicit seeks come through seek
        {
          std::lock_guard<std::mutex> frames(framesMutex);
          releaseFrames();
          // the frames start over: no previous frame to be early against
          lastFrameTime.reset();
        }
        try {
          setupReader(currentTime);
        } catch (...) {
          return;
        }
      } else if (now - cycleStart > item->loopDuration + LOOP_SWITCH_DELAY &&
                 nextCycleStart < itemEnd) {
        // passage exhausted and another cycle lies within the item's life:
        // prepare the reader for it now — its first frame is decoded during
        // the hold while the consumer keeps showing the last one (a frame is
        // only acquired once its time comes). A clock already past that
        // cycle (long stall) goes straight to the cycle containing it.
        {
          std::lock_guard<std::mutex> frames(framesMutex);
          releaseFrames();
          // the frames start over: no previous frame to be early against
          lastFrameTime.reset();
        }
        try {
          setupReader(
              now >= nextCycleStart
                  ? currentTime
                  : CMTimeMakeWithSeconds(nextCycleStart, NSEC_PER_SEC));
        } catch (...) {
          return;
        }
      }
    }
    CMTime startTime = CMTimeMakeWithSeconds(item->startTime, NSEC_PER_SEC);
    CMTime cycleStartTime = CMTimeMakeWithSeconds(cycleStart, NSEC_PER_SEC);
    CMTime position =
        CMTimeAdd(startTime, CMTimeSubtract(currentTime, cycleStartTime));
    CMTime inputPosition =
        realTime
            ? CMTimeAdd(position, CMTimeMakeWithSeconds(
                                      DECODER_INPUT_TIME_ADVANCE, NSEC_PER_SEC))
            : position;
    CMTime duration = CMTimeMakeWithSeconds(passageSeconds(), NSEC_PER_SEC);
    CMTime endTime = CMTimeAdd(startTime, duration);

    // Opened where the composition is: on its first call, after a seek or
    // once the item is live again (see release).
    if (assetReader == nil) {
      if (openFailed || isStale()) {
        return;
      }
      try {
        setupReader(currentTime);
      } catch (...) {
        // Reported once, not with every frame.
        openFailed = true;
        throw;
      }
    }

    bool looped;
    {
      std::lock_guard<std::mutex> frames(framesMutex);
      looped = hasLooped;
    }
    // Not once stale: the release cancels the reader the pass would set up.
    // The composition-loop pre-decode is for items that end with the
    // composition; a looping item repositions itself when the clock wraps.
    if (decodeNextLoop && !item->loops() &&
        CMTimeCompare(endTime, inputPosition) < 0 && !looped && !isStale()) {
      setupReader(kCMTimeZero);
      {
        std::lock_guard<std::mutex> frames(framesMutex);
        hasLooped = true;
      }
      // we will loop so we want to decode the first frames of the next loop
      inputPosition =
          CMTimeAdd(position, CMTimeMakeWithSeconds(DECODER_INPUT_TIME_ADVANCE,
                                                    NSEC_PER_SEC));
    }

    CMTime latestSampleTime = kCMTimeInvalid;
    {
      std::lock_guard<std::mutex> frames(framesMutex);
      auto framesQueue = hasLooped ? &nextLoopFrames : &decodedFrames;
      if (framesQueue->size() > 0) {
        latestSampleTime =
            CMTimeMakeWithSeconds(framesQueue->back().first, NSEC_PER_SEC);
      }
    }

    bool recovered = false;
    while (!CMTIME_IS_VALID(latestSampleTime) ||
           (CMTimeCompare(latestSampleTime, inputPosition) < 0 &&
            CMTimeCompare(endTime, inputPosition) >= 0)) {
      if (isStale()) {
        break;
      }
      if (assetReader.status != AVAssetReaderStatusReading) {
        // An AVAssetReader interrupted by the system (app sent to the
        // background, media services reset) ends up Failed and never delivers
        // a frame again: the composition clock keeps running and the video
        // stays frozen. Rebuild it once, where the reader that died was (the
        // start of the next loop if it was decoding it ahead, otherwise the
        // current composition time), and keep decoding.
        if (!recovered &&
            (assetReader == nil ||
             assetReader.status == AVAssetReaderStatusFailed ||
             assetReader.status == AVAssetReaderStatusCancelled)) {
          recovered = true;
          bool aheadOfLoop;
          {
            std::lock_guard<std::mutex> frames(framesMutex);
            aheadOfLoop = hasLooped;
          }
          try {
            setupReader(aheadOfLoop ? kCMTimeZero : currentTime);
          } catch (...) {
            break;
          }
          continue;
        }
        break;
      }
      AVAssetReaderOutput* assetReaderOutput =
          [assetReader.outputs firstObject];
      CMSampleBufferRef sampleBuffer = [assetReaderOutput copyNextSampleBuffer];
      if (!sampleBuffer) {
        break;
      }
      if (CMSampleBufferGetNumSamples(sampleBuffer) == 0) {
        CFRelease(sampleBuffer);
        continue;
      }
      auto timeStamp = CMSampleBufferGetPresentationTimeStamp(sampleBuffer);
      double targetSeconds = this->mapSourceTimeToTarget(timeStamp);
      auto buffer = CMSampleBufferGetImageBuffer(sampleBuffer);
      if (buffer) {
        // The list is picked again for each frame: acquireFrameForTime may
        // have promoted the next loop's frames in between, and a frame
        // appended to the list it just emptied would never be shown.
        std::lock_guard<std::mutex> frames(framesMutex);
        // Checked under the mutex beginRelease drops the frames with, before
        // the release waits for this pass: a frame added after that would be
        // handed out until the pass gives up.
        if (isStale()) {
          CFRelease(sampleBuffer);
          break;
        }
        auto framesQueue = hasLooped ? &nextLoopFrames : &decodedFrames;
        framesQueue->push_back(std::make_pair(targetSeconds, sampleBuffer));
      } else {
        CFRelease(sampleBuffer);
      }

      latestSampleTime = CMTimeMakeWithSeconds(targetSeconds, NSEC_PER_SEC);
    }
  }
}

// How early a frame is due, before its timestamp: by less than a third of its
// interval to the previous frame, and less than 1/90 s (a third of a 30 fps
// frame).
//
// Camera recordings are variable frame rate. An iPhone stamps its frames with
// their capture times rounded to 1/600 s: the frames of a 30 fps clip are not
// all 20 ticks (1/30 s) apart, and land a tick or so off the times an export
// at the clip's rate asks for. Were a frame only due at its
// timestamp, one a tick late would miss its time: the previous frame would be
// exported twice and, once the next frame is on time again, this one never.
// Movement stutters (#89). With the margin, a frame that late is still due at
// its time, and the next one, a whole interval later, is not. A frame shown
// 11 ms early at most can't be seen.
static constexpr double FRAME_EARLINESS_RATIO = 1.0 / 3;
static constexpr double MAX_FRAME_EARLINESS = 1.0 / 90;

// Whether a frame (`frameTime`) is due at `time`, the frame of
// `previousFrameTime`, if any, handed out before it.
static bool isFrameDue(double frameTime,
                       std::optional<double> previousFrameTime, CMTime time) {
  CMTime timestamp = CMTimeMakeWithSeconds(frameTime, NSEC_PER_SEC);
  if (CMTimeCompare(timestamp, time) <= 0) {
    return true;
  }
  if (!previousFrameTime) {
    return false;
  }
  double earliness = frameTime - CMTimeGetSeconds(time);
  double interval = frameTime - *previousFrameTime;
  return earliness < MIN(interval * FRAME_EARLINESS_RATIO, MAX_FRAME_EARLINESS);
}

std::shared_ptr<VideoFrame>
VideoCompositionItemDecoder::acquireFrameForTime(CMTime currentTime,
                                                 bool force) {
  CMSampleBufferRef nextFrame = nil;
  // Everything that reads or mutates the frame lists happens here, under the
  // lock advanceDecoder takes to append to them (see the header).
  {
    std::lock_guard<std::mutex> frames(framesMutex);
    if (hasLooped && CMTIME_IS_VALID(lastRequestedTime) &&
        CMTimeCompare(currentTime, lastRequestedTime) < 0) {
      hasLooped = false;
      for (const auto& frame : decodedFrames) {
        CFRelease(frame.second);
      }
      decodedFrames = std::move(nextLoopFrames);
      nextLoopFrames.clear();
      // The last frame handed out is the previous loop's.
      lastFrameTime.reset();
    }
    lastRequestedTime = currentTime;

    // relative to the reader's cycle; for a looping item whose next cycle is
    // prepared ahead, the offset is negative and no frame is consumed yet
    double offset = CMTimeGetSeconds(currentTime) - cycleStart;
    if (!item->loops()) {
      offset = MAX(offset, 0);
    }
    CMTime position =
        CMTimeAdd(CMTimeMakeWithSeconds(item->startTime, NSEC_PER_SEC),
                  CMTimeMakeWithSeconds(offset, NSEC_PER_SEC));

    auto it = decodedFrames.begin();
    while (it != decodedFrames.end()) {
      if (isFrameDue(it->first, lastFrameTime, position) ||
          (force && nextFrame == nullptr)) {
        if (nextFrame != nullptr) {
          CFRelease(nextFrame);
        }
        nextFrame = it->second;
        lastFrameTime = it->first;
        it = decodedFrames.erase(it);
      } else {
        break;
      }
    }
  }
  if (nextFrame) {
    // The frame retains the decoded buffer itself (no copy).
    auto frame = std::make_shared<VideoFrame>(
        CMSampleBufferGetImageBuffer(nextFrame), width, height, rotation);
    CFRelease(nextFrame);
    return frame;
  }
  return nullptr;
}

void VideoCompositionItemDecoder::seek(
    const std::vector<std::shared_ptr<VideoCompositionItemDecoder>>& decoders) {
  for (const auto& decoder : decoders) {
    decoder->beginRelease();
  }
  // advanceDecoder sets the readers up again, at the time it decodes.
  for (const auto& decoder : decoders) {
    decoder->endRelease(true);
  }
}

void VideoCompositionItemDecoder::release() {
  beginRelease();
  endRelease(false);
}

void VideoCompositionItemDecoder::beginRelease() {
  // Before the lock: a decoding pass holding it gives up at its next frame
  // (see advanceDecoder), and one queued before is cancelled. The count
  // first: a pass that reads the new generation sees the release pending.
  pendingReleases++;
  generation++;
  // Now rather than once the pass gave up: meanwhile, acquireFrameForTime
  // would hand out the frames from before a seek at the time after it (the
  // clock is already moved), the next loop's ones included.
  resetFrames();
}

void VideoCompositionItemDecoder::endRelease(bool retryOpen) {
  @synchronized(lock) {
    if (retryOpen) {
      openFailed = false;
    }
    if (assetReader) {
      [assetReader cancelReading];
      assetReader = nullptr;
    }
    // Again: the pass may have set the next loop's reader up meanwhile.
    resetFrames();
    lastAdvanceTime = -1;
    currentFrame = nullptr;
    pendingReleases--;
  }
}

void VideoCompositionItemDecoder::resetFrames() {
  std::lock_guard<std::mutex> frames(framesMutex);
  releaseFrames();
  hasLooped = false;
  lastRequestedTime = kCMTimeInvalid;
  lastFrameTime.reset();
}

void VideoCompositionItemDecoder::releaseFrames() {
  for (const auto& frame : decodedFrames) {
    CFRelease(frame.second);
  }
  decodedFrames.clear();
  for (const auto& frame : nextLoopFrames) {
    CFRelease(frame.second);
  }
  nextLoopFrames.clear();
}

VideoCompositionItemDecoder::~VideoCompositionItemDecoder() {
  // The decoded frames are retained sample buffers: ARC doesn't release them.
  std::lock_guard<std::mutex> frames(framesMutex);
  releaseFrames();
}

} // namespace RNSkiaVideo
