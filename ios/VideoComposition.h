#pragma once

#include <algorithm>
#include <cmath>
#include <jsi/jsi.h>

namespace RNSkiaVideo {
using namespace facebook;

class VideoCompositionItem {
public:
  std::string id;
  std::string path;
  double compositionStartTime;
  double startTime;
  double duration;
  CGSize resolution;
  // Cap on the decoded long side, resolved against the track's natural size
  // by the decoder (see types.ts): unlike `resolution`, it says nothing about
  // orientation, so a caller holding display dimensions cannot get it wrong.
  double maxLongSide = 0;
  bool isVideo = true;
  bool audioEnabled = false;
  double audioVolume = 1.0;
  // Fades of an audio item, in seconds (see types.ts).
  double audioFadeIn = 0;
  double audioFadeOut = 0;
  // A looping item (see types.ts): every loopPeriod seconds of the
  // composition, a cycle, its decoder plays its passage again, the loopDuration
  // seconds of the file from startTime.
  double loopPeriod = 0;
  double loopDuration = 0;
  bool loops() const {
    return loopPeriod > 0 && loopDuration > 0;
  }

  // How long before the start of a cycle a time is in it already, in seconds:
  // the times of a cycle's start computed one way (k * loopPeriod) and another
  // (a frame index over a frame rate) are not equal.
  static constexpr double cycleTolerance = 0.001;

  // The cycle of a looping item that contains a time of the composition
  // (seconds), the first one before the item starts.
  int64_t cycleAt(double compositionTime) const {
    double elapsed = std::max(compositionTime - compositionStartTime, 0.0);
    return (int64_t)std::floor((elapsed + cycleTolerance) / loopPeriod);
  }

  // The time of the composition a cycle of a looping item starts at.
  double cycleStartTime(int64_t cycle) const {
    return compositionStartTime + cycle * loopPeriod;
  }

  // How long before it starts and after it ends an item is live, in seconds
  // (see isLiveAt).
  static constexpr double liveMargin = 1;

  // Whether the item is live at a time of the composition (seconds): from
  // liveMargin before it starts to liveMargin after it ends. Its frames are
  // only handed out then, the resources of the frames of an item that is not
  // live can be released.
  bool isLiveAt(double compositionTime) const {
    return compositionTime >= compositionStartTime - liveMargin &&
           compositionTime <= compositionStartTime + duration + liveMargin;
  }

  // How long before the item is live its reader is set up, in seconds (see
  // isDecodedAt).
  static constexpr double decoderLead = 1;

  // Whether the item is decoded at a time of the composition: from
  // decoderLead before it is live (its first frame is ready when it is) to
  // its end. Its last frame is still handed out after its end, while it is
  // live: a sequence of short clips keeps two readers, not three.
  bool isDecodedAt(double compositionTime) const {
    return compositionTime >= compositionStartTime - liveMargin - decoderLead &&
           compositionTime <= compositionStartTime + duration;
  }
};

class VideoComposition {
public:
  double duration;
  std::vector<std::shared_ptr<VideoCompositionItem>> items;

  bool hasAudio() const {
    for (const auto& item : items) {
      if (item->audioEnabled) {
        return true;
      }
    }
    return false;
  }

  static std::shared_ptr<VideoComposition> fromJS(jsi::Runtime& runtime,
                                                  jsi::Object& jsComposition) {
    auto composition = std::make_shared<VideoComposition>();
    composition->duration =
        jsComposition.getProperty(runtime, "duration").asNumber();
    auto jsItems = jsComposition.getProperty(runtime, "items")
                       .asObject(runtime)
                       .asArray(runtime);
    auto size = jsItems.size(runtime);
    for (int i = 0; i < size; i++) {
      auto jsItem = jsItems.getValueAtIndex(runtime, i).asObject(runtime);
      auto item = std::make_shared<VideoCompositionItem>();
      item->id =
          jsItem.getProperty(runtime, "id").asString(runtime).utf8(runtime);
      item->path =
          jsItem.getProperty(runtime, "path").asString(runtime).utf8(runtime);
      item->compositionStartTime =
          jsItem.getProperty(runtime, "compositionStartTime").asNumber();
      item->startTime = jsItem.getProperty(runtime, "startTime").asNumber();
      item->duration = jsItem.getProperty(runtime, "duration").asNumber();
      item->resolution = CGSize();
      if (jsItem.hasProperty(runtime, "resolution")) {
        auto resProp = jsItem.getProperty(runtime, "resolution");
        if (resProp.isObject()) {
          auto res = resProp.asObject(runtime);
          item->resolution.width = res.getProperty(runtime, "width").asNumber();
          item->resolution.height =
              res.getProperty(runtime, "height").asNumber();
        }
      }

      if (jsItem.hasProperty(runtime, "maxLongSide")) {
        auto prop = jsItem.getProperty(runtime, "maxLongSide");
        if (prop.isNumber()) {
          item->maxLongSide = prop.asNumber();
        }
      }
      if (jsItem.hasProperty(runtime, "loopPeriod")) {
        auto prop = jsItem.getProperty(runtime, "loopPeriod");
        if (prop.isNumber()) {
          item->loopPeriod = prop.asNumber();
        }
      }
      if (jsItem.hasProperty(runtime, "loopDuration")) {
        auto prop = jsItem.getProperty(runtime, "loopDuration");
        if (prop.isNumber()) {
          item->loopDuration = prop.asNumber();
        }
      }

      if (jsItem.hasProperty(runtime, "kind")) {
        auto kindProp = jsItem.getProperty(runtime, "kind");
        if (kindProp.isString()) {
          item->isVideo = kindProp.asString(runtime).utf8(runtime) != "audio";
        }
      }
      if (!item->isVideo) {
        item->audioEnabled = true;
        if (jsItem.hasProperty(runtime, "volume")) {
          auto volumeProp = jsItem.getProperty(runtime, "volume");
          if (volumeProp.isNumber()) {
            item->audioVolume = volumeProp.asNumber();
          }
        }
        if (jsItem.hasProperty(runtime, "audioFadeIn")) {
          auto fadeInProp = jsItem.getProperty(runtime, "audioFadeIn");
          if (fadeInProp.isNumber()) {
            item->audioFadeIn = fadeInProp.asNumber();
          }
        }
        if (jsItem.hasProperty(runtime, "audioFadeOut")) {
          auto fadeOutProp = jsItem.getProperty(runtime, "audioFadeOut");
          if (fadeOutProp.isNumber()) {
            item->audioFadeOut = fadeOutProp.asNumber();
          }
        }
      } else if (jsItem.hasProperty(runtime, "audio")) {
        auto audioProp = jsItem.getProperty(runtime, "audio");
        if (audioProp.isBool()) {
          item->audioEnabled = audioProp.getBool();
        } else if (audioProp.isObject()) {
          item->audioEnabled = true;
          auto audio = audioProp.asObject(runtime);
          if (audio.hasProperty(runtime, "volume")) {
            auto volumeProp = audio.getProperty(runtime, "volume");
            if (volumeProp.isNumber()) {
              item->audioVolume = volumeProp.asNumber();
            }
          }
        }
      }

      composition->items.push_back(item);
    }
    return composition;
  }
};

} // namespace RNSkiaVideo
