# React Native Skia Video

Video encoding/decoding support for [React Native Skia](https://github.com/wcandillon/react-native-skia)

> 📖 **[Documentation](https://azzappapp.github.io/react-native-skia-video/)** — getting started, guides (video player, compositions, audio, exporting), full API reference and a [complete example app](https://azzappapp.github.io/react-native-skia-video/docs/example).

> [!NOTE]
> Version 1.0, for React Native Skia v3, is in release candidate (published
> under the `next` tag): 1.0.0 is coming soon. To use React Native Skia v2
> (`@shopify/react-native-skia`), stay on
> [0.10.1](https://www.npmjs.com/package/@azzapp/react-native-skia-video/v/0.10.1).

## Installation

```sh
npm install @azzapp/react-native-skia-video@next react-native-skia react-native-webgpu react-native-reanimated react-native-worklets
```

This library requires [React Native Skia](https://wcandillon.github.io/react-native-skia/) v3
(`react-native-skia` 3.15.0 or above, Graphite backend),
[React Native WebGPU](https://wcandillon.github.io/react-native-webgpu/) 0.24.0 or above (built
against the same Dawn release as React Native Skia), [Reanimated](https://docs.swmansion.com/react-native-reanimated/) 4
and [Worklets](https://docs.swmansion.com/react-native-worklets/). It requires iOS 16 or above and Android
9 (API level 28) or above. On Android, React Native Skia requires Vulkan 1.1 (see
[Vulkan on Android](https://azzappapp.github.io/react-native-skia-video/docs/getting-started#vulkan-on-android)),
and the app must be built with NDK 27, the React Native template's, or with NDK 28 and React
Native WebGPU 0.29.0 or above (see
[Android NDK](https://azzappapp.github.io/react-native-skia-video/docs/getting-started#android-ndk)).

Video frames are handed to Skia as images: the library copies each decoded frame on the GPU into
a texture of Skia's device with React Native WebGPU, without going through the CPU.

> Upgrading from 0.x (React Native Skia v2)? See [Migrating to 1.0](#migrating-to-10).

## Usage

### VideoPlayer

The `useVideoPlayer` is a custom React hook used in the context of a video player component. This hook encapsulates the logic for playing, pausing, and controlling video playback. It returns a [Reanimated](https://docs.swmansion.com/react-native-reanimated/) shared value that holds the current frame of the playing video.

```js
import { Canvas, Image } from 'react-native-skia';
import { useDerivedValue } from 'react-native-reanimated';
import { useVideoPlayer } from '@azzapp/react-native-skia-video';

const MyVideoPlayer = ({ uri, width, height }) =>{

  const { currentFrame } = useVideoPlayer({ uri, autoPlay: true })

  const videoImage = useDerivedValue(() => currentFrame.value?.image ?? null);

  return (
    <Canvas style={{ width, height }}>
      <Image image={videoImage} width={width} height={height}  />
    </Canvas>
  );
}

```

### VideoComposition

This library offers a mechanism for previewing and exporting videos created by compositing frames from other videos, utilizing the React Native Skia imperative API.

To preview a composition, use the `useVideoCompositionPlayer` hook:

```tsx
import { Canvas, Image, Skia } from 'react-native-skia';
import {
  useVideoCompositionPlayer,
  type FrameDrawer,
  type VideoComposition,
} from '@azzapp/react-native-skia-video'

const videoComposition: VideoComposition = {
  duration: 10,
  items: [{
    id: 'video1',
    path: '/local/path/to/video.mp4',
    compositionStartTime: 0,
    startTime: 0,
    duration: 5,
    // decodes at most 1280 pixels on the long side (only scales down)
    maxLongSide: 1280
  }, {
    id: 'video2',
    path: '/local/path/to/video2.mp4',
    compositionStartTime: 5,
    startTime: 5,
    duration: 5
  }]
}

const drawFrame: FrameDrawer = ({
  videoComposition,
  canvas,
  currentTime,
  frames,
  height,
  width,
}) => {
  'worklet';
  const frame = frames[currentTime < 5 ? 'video1' : 'video2'];
  if (!frame) {
    return;
  }
  canvas.drawImageRect(
    frame.image,
    { x: 0, y: 0, width: frame.width, height: frame.height },
    { x: 0, y: 0, width, height },
    Skia.Paint()
  );
}


const MyVideoCompositionPlayer = ({ width, height }) =>{
  const { currentFrame } = useVideoCompositionPlayer({
    composition: videoComposition,
    autoPlay: true,
    drawFrame,
    width,
    height,
    // draws while playing, and paused only when something changed
    // (a new frame after a seek, drawFrame, size, or a redraw() call)
    drawMode: 'onDemand',
  });

  return (
    <Canvas style={{ width, height }}>
      <Image image={currentFrame} x={0} y={0} width={width} height={height} />
    </Canvas>
  );
}
```

To export a composition, use the `exportVideoComposition` function:

```js
import { exportVideoComposition } from '@azzapp/react-native-skia-video'

exportVideoComposition({
  videoComposition,
  drawFrame,
  outPath: '/path/to/output',
  bitRate: 3500000,
  frameRate: 60,
  width: 1920,
  height: 1080,
}).then(() => {
  console.log('Video exported successfully!')
})
```

To repeat a passage of a clip, set `loopPeriod` and `loopDuration` on its item: it
keeps a single decoder, see
[Looping an item](https://azzappapp.github.io/react-native-skia-video/docs/video-composition#looping-an-item).

To decode and draw the frames of a composition in a loop of your own (a still, the
analysis of a video), use `createVideoCompositionFramesExtractorSync` with the
functions of `@azzapp/react-native-skia-video/frameImages`, see
[Frame images](https://azzappapp.github.io/react-native-skia-video/docs/api#frame-images).

#### Audio

Video items are silent by default. To play the audio track of a video item
(both during playback and export), set its `audio` option:

```js
const videoComposition = {
  duration: 10,
  items: [
    {
      id: 'video1',
      path: 'path/to/video.mp4',
      compositionStartTime: 0,
      startTime: 0,
      duration: 10,
      // plays the audio track of video.mp4, in sync with its frames
      audio: { volume: 0.8 }, // or simply `audio: true`
    },
    // additional audio (music, voice over...) can be added with an audio
    // item; the source can be an audio file or the audio track of any
    // video file
    {
      id: 'music',
      kind: 'audio',
      path: 'path/to/music.mp3',
      compositionStartTime: 0,
      startTime: 12,
      duration: 10,
      volume: 0.3,
    },
  ],
};
```

Audio items never appear in the `frames` map passed to `drawFrame`.
Overlapping audio is mixed together. During playback the audio is played in
sync with the composition; during export it is encoded (AAC) into the output
file. The exported audio can be configured through the `audioBitRate`
(default 128kbps), `audioSampleRate` (default 44100Hz) and
`audioChannelCount` (default 2) export options.

The video track is H.264 by default. Pass `codec: 'hevc'` to export HEVC
(H.265) instead — about half the size at the same quality, which matters
most above 1080p — after checking `isExportCodecSupported('hevc')`: an
export whose codec the device cannot encode fails when it starts. HEVC is
read by iOS 11+ and Android 5+ devices and by the main video platforms, but
not by every browser nor every desktop player.


### Video Capabilities (Android only)

On android you might needs to check the video capabilities of your device before exporting a video. This library provides 2 android specific functions for this purpose : 

#### getDecodingCapabilitiesFor(mimetype: string)

This function will returns the decoding capabilities of this device for the given mime type (most of the time you should check `video/avc`).

#### getValidEncoderConfigurations(width: number, height: number, frameRate: number, bitRate: number, codec?: 'h264' | 'hevc')

This function will returns a list of valid configuration in regards of your device encoding capabilities with the corresponding encoder, for the given codec (H.264 by default). An encoder named by this function has to be used with the same `codec` export option.
If the provided parameters are not supported the returned configurations will be overridden with valid parameters (by decreasing, resolution, framerate or bitrate) while keeping the same aspect ratio. The best configuration comes first.


## Migrating to 1.0

Version 1.0 targets React Native Skia v3, which renders with Skia Graphite
(Metal on iOS, Vulkan on Android) and no longer accepts native textures: video
frames reach Skia through textures of its GPU device, created with React Native
WebGPU.

- Replace `@shopify/react-native-skia` with `react-native-skia` (v3), see
  [the React Native Skia migration guide](https://wcandillon.github.io/react-native-skia/docs/getting-started/migration/),
  and install `react-native-webgpu`.
- `VideoFrame.texture` (a native texture) is replaced by `VideoFrame.image`,
  an `SkImage` ready to be drawn:

  ```diff
  - Skia.Image.MakeImageFromNativeTextureUnstable(frame.texture, frame.width, frame.height)
  + frame.image
  ```

  `VideoFrame.texture` still exists, but it is now the WebGPU `GPUTexture` the
  image samples (for a WebGPU pass that reads the frame): it can no longer be
  wrapped into an image.

- The images are owned by the player: an image only shows its frame until the
  next one is produced, so draw it instead of keeping it around (use
  `await image.makeRasterImage()` to keep a copy).
- iOS 16 and Android 9 (API level 28) or above are required.
- On Android, frames are now upright: their `rotation` is always 0 (iOS frames
  keep the rotation to apply).
- The low-level native objects changed: `decodeNextFrame()` and
  `decodeCompositionFrames()` return native buffers, and the encoder's
  `encodeFrame` is replaced by `beginFrame` / `endFrame`.
- `useVideoPlayer`, `useVideoCompositionPlayer` and `exportVideoComposition`
  keep the same API.

See the [full migration guide](https://azzappapp.github.io/react-native-skia-video/docs/migration).

## Contributing

See the [contributing guide](CONTRIBUTING.md) to learn how to contribute to the repository and the development workflow.

## License

MIT

---

Made with [create-react-native-library](https://github.com/callstack/react-native-builder-bob)
