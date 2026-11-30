import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, ScrollView, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Slider from '@react-native-community/slider';
import ReactNativeBlobUtil from 'react-native-blob-util';
import {
  AlphaType,
  Canvas,
  ColorType,
  Image as SkiaImage,
  Skia,
  type SkCanvas,
  type SkImage,
  type SkPaint,
} from 'react-native-skia';
import { scheduleOnRN } from 'react-native-worklets';
import {
  exportVideoComposition,
  useVideoCompositionPlayer,
  type FrameDrawer,
  type VideoComposition,
} from '@azzapp/react-native-skia-video';
import { resolveEncoderConfig } from './benchmark/clips';
import { colors, sliderColors, spacing } from './theme';
import {
  AppText,
  Button,
  Card,
  ProgressBar,
  Screen,
  ToggleRow,
  styles,
} from './ui';

/**
 * Checks the frames shown while seeking often, as a timeline scrubber does
 * (see https://github.com/AzzappApp/react-native-skia-video/issues/93): the
 * preview should go from one seek position to the next, never back to a
 * position the scrubbing has left.
 *
 * The test clip is generated on the device: each frame shows its number, and
 * carries it in a code (blocks at its top) that this screen reads back from
 * each frame it shows. The frames shown are then counted, and those moving
 * against the scrubbing (back while scrubbing forward, forward while
 * scrubbing backward) as reversals.
 */

const CLIP = {
  width: 1280,
  height: 720,
  frameRate: 30,
  bitRate: 6_000_000,
  // A sync sample (keyframe) every second: the encoders' interval.
  duration: 20,
};
const FRAME_COUNT = CLIP.duration * CLIP.frameRate;

// Bump to generate the clip again when its content changes.
const CLIP_VERSION = 2;

// The colors of the clip, the app's.
const CLIP_COLORS = {
  background: colors.background,
  track: colors.border,
  position: colors.accent,
  text: colors.text,
};

const clipPath = () =>
  `${ReactNativeBlobUtil.fs.dirs.DocumentDir}/rnskv-scrubbing/v${CLIP_VERSION}-numbered-frames.mp4`;

const ITEM_ID = 'numbered-frames';

// The frame number in binary, a block per bit (white for 1), then a parity
// block: a frame misread is ignored.
const CODE_BITS = 11;
// The height of the band of the code, in frame heights.
const CODE_BAND_HEIGHT = 0.12;

// About as often as a slider seeks while dragged.
const SEEKS_PER_SECOND = 15;
const AUTO_SCRUB_SEEKS = 60;
// Seconds per seek: 3 frames (1.5x the playback speed), or 9 when fast.
const AUTO_SCRUB_STEP = 0.1;
const AUTO_SCRUB_FAST_STEP = 0.3;
// How long the last seek of a scrubbing gets to show its frame.
const SETTLE_MS = 1500;

/**
 * The frame of the clip shown at a time: the last one starting at or before
 * it. A player may show the next one when it starts less than 1/90 s later:
 * the frame shown is checked give or take a frame.
 */
const frameAt = (time: number) =>
  Math.max(
    0,
    Math.min(FRAME_COUNT - 1, Math.floor(time * CLIP.frameRate + 1e-6))
  );

// The segments (a to g, clockwise from the top, then the middle one) of each
// digit.
const DIGIT_SEGMENTS = [
  'abcdef',
  'bc',
  'abdeg',
  'abcdg',
  'bcfg',
  'acdfg',
  'acdefg',
  'abc',
  'abcdefg',
  'abcdfg',
];

/**
 * Draws `text` (digits) in seven-segment digits of height `height`, from
 * (x, y): no font to load, on any runtime.
 */
const drawDigits = (
  canvas: SkCanvas,
  text: string,
  x: number,
  y: number,
  height: number,
  paint: SkPaint
) => {
  'worklet';
  const thickness = height / 9;
  const width = height / 2;
  const half = height / 2;
  const spacing = width * 1.4;
  const vertical = half - thickness * 1.5;
  for (let i = 0; i < text.length; i++) {
    const segments = DIGIT_SEGMENTS[Number(text[i])] ?? '';
    const left = x + i * spacing;
    const rects: Record<string, [number, number, number, number]> = {
      a: [left + thickness, y, width - 2 * thickness, thickness],
      b: [left + width - thickness, y + thickness, thickness, vertical],
      c: [
        left + width - thickness,
        y + half + thickness / 2,
        thickness,
        vertical,
      ],
      d: [
        left + thickness,
        y + height - thickness,
        width - 2 * thickness,
        thickness,
      ],
      e: [left, y + half + thickness / 2, thickness, vertical],
      f: [left, y + thickness, thickness, vertical],
      g: [
        left + thickness,
        y + half - thickness / 2,
        width - 2 * thickness,
        thickness,
      ],
    };
    for (const segment of segments) {
      const rect = rects[segment];
      if (rect) {
        canvas.drawRect(Skia.XYWHRect(...rect), paint);
      }
    }
  }
};

/**
 * Draws a frame of the test clip: its code, its number and a bar of its
 * position in the clip, with a tick at each second (the sync samples, which a
 * seek decodes from).
 */
const drawNumberedFrame: FrameDrawer = ({
  canvas,
  currentTime,
  width,
  height,
}) => {
  'worklet';
  const index = Math.round(currentTime * CLIP.frameRate);
  canvas.drawColor(Skia.Color(CLIP_COLORS.background));
  const paint = Skia.Paint();

  const bandHeight = height * CODE_BAND_HEIGHT;
  const blockWidth = width / (CODE_BITS + 1);
  let parity = 0;
  for (let bit = 0; bit <= CODE_BITS; bit++) {
    let value = parity;
    if (bit < CODE_BITS) {
      value = (index >> (CODE_BITS - 1 - bit)) & 1;
      parity ^= value;
    }
    paint.setColor(Skia.Color(value ? 'white' : 'black'));
    canvas.drawRect(
      Skia.XYWHRect(bit * blockWidth, 0, blockWidth + 1, bandHeight),
      paint
    );
  }

  const text = String(index).padStart(3, '0');
  const digitHeight = height * 0.4;
  const textWidth = text.length * digitHeight * 0.7 - digitHeight * 0.2;
  paint.setColor(Skia.Color(CLIP_COLORS.text));
  drawDigits(
    canvas,
    text,
    (width - textWidth) / 2,
    bandHeight + (height * 0.7 - bandHeight - digitHeight) / 2,
    digitHeight,
    paint
  );

  const barY = height * 0.8;
  const barHeight = height * 0.08;
  const margin = width * 0.05;
  const barWidth = width - 2 * margin;
  paint.setColor(Skia.Color(CLIP_COLORS.track));
  canvas.drawRect(Skia.XYWHRect(margin, barY, barWidth, barHeight), paint);
  paint.setColor(Skia.Color(CLIP_COLORS.position));
  canvas.drawRect(
    Skia.XYWHRect(
      margin,
      barY,
      (barWidth * index) / (FRAME_COUNT - 1),
      barHeight
    ),
    paint
  );
  paint.setColor(Skia.Color(CLIP_COLORS.text));
  for (let second = 0; second <= CLIP.duration; second++) {
    canvas.drawRect(
      Skia.XYWHRect(
        margin + (barWidth * second) / CLIP.duration - 1,
        barY + barHeight,
        3,
        barHeight / 2
      ),
      paint
    );
  }
};

/**
 * The frame number read from a row of pixels across the code of a frame, or
 * null if it can't be read.
 */
const readFrameNumber = (row: Uint8Array | Float32Array, width: number) => {
  'worklet';
  const blockWidth = width / (CODE_BITS + 1);
  let index = 0;
  let parity = 0;
  for (let bit = 0; bit <= CODE_BITS; bit++) {
    const x = Math.floor((bit + 0.5) * blockWidth) * 4;
    const luma = (row[x]! + row[x + 1]! + row[x + 2]!) / 3;
    const value = luma > 127 ? 1 : 0;
    if (bit < CODE_BITS) {
      index = index * 2 + value;
    }
    parity ^= value;
  }
  return parity === 0 ? index : null;
};

const generateClip = async (
  abortSignal: AbortSignal,
  onProgress: (progress: number) => void
) => {
  const config = resolveEncoderConfig(CLIP);
  if (config == null || config.frameRate !== CLIP.frameRate) {
    throw new Error('No encoder of this device encodes 30 fps videos');
  }
  const path = clipPath();
  await ReactNativeBlobUtil.fs
    .mkdir(path.slice(0, path.lastIndexOf('/')))
    .catch(() => {});
  // A file of its own: a generation aborted (the screen left meanwhile) may
  // still be writing its own when the next one starts.
  const tmpPath = `${path}.${Date.now()}.tmp.mp4`;
  try {
    await exportVideoComposition({
      videoComposition: { duration: CLIP.duration, items: [] },
      drawFrame: drawNumberedFrame,
      outPath: tmpPath,
      abortSignal,
      ...config,
      onProgress: ({ framesCompleted, nbFrames }) =>
        onProgress(framesCompleted / nbFrames),
    });
    await ReactNativeBlobUtil.fs.mv(tmpPath, path);
  } finally {
    // Gone once moved.
    await ReactNativeBlobUtil.fs.unlink(tmpPath).catch(() => {});
  }
};

type Stats = {
  seeks: number;
  // The frame of the last seek.
  target: number | null;
  // The direction of the last seek that moved: 1 forward, -1 backward.
  direction: number;
  // The frames shown since the counters were reset.
  shown: number;
  // The frames shown moving against the scrubbing, while paused.
  reversals: number;
  lastShown: number | null;
};

const newStats = (): Stats => ({
  seeks: 0,
  target: null,
  direction: 0,
  shown: 0,
  reversals: 0,
  lastShown: null,
});

const ScrubbingExample = () => {
  const [path, setPath] = useState<string | null>(null);
  const [generationProgress, setGenerationProgress] = useState(0);
  const [generationError, setGenerationError] = useState<string | null>(null);

  useEffect(() => {
    let canceled = false;
    const abortController = new AbortController();
    (async () => {
      try {
        if (!(await ReactNativeBlobUtil.fs.exists(clipPath()))) {
          await generateClip(abortController.signal, (progress) => {
            if (!canceled) {
              setGenerationProgress(progress);
            }
          });
        }
        if (!canceled) {
          setPath(clipPath());
        }
      } catch (error) {
        if (!canceled) {
          setGenerationError(String((error as Error)?.message ?? error));
        }
      }
    })();
    return () => {
      canceled = true;
      abortController.abort();
    };
  }, []);

  if (path == null) {
    return (
      <Screen>
        <Card>
          {generationError ? (
            <>
              <AppText variant="heading">
                Could not generate the test clip
              </AppText>
              <AppText style={{ color: colors.danger }}>
                {generationError}
              </AppText>
            </>
          ) : (
            <>
              <AppText variant="heading">Generating the test clip…</AppText>
              <ProgressBar progress={generationProgress} />
              <AppText variant="muted">
                {CLIP.duration} s of numbered frames at {CLIP.frameRate} fps,
                encoded once on this device.
              </AppText>
            </>
          )}
        </Card>
      </Screen>
    );
  }
  return <ScrubbingTest path={path} />;
};

export default ScrubbingExample;

const ScrubbingTest = ({ path }: { path: string }) => {
  const { width: windowWidth } = useWindowDimensions();
  const height = Math.round((windowWidth * CLIP.height) / CLIP.width);

  const composition = useMemo<VideoComposition>(
    () => ({
      duration: CLIP.duration,
      items: [
        {
          id: ITEM_ID,
          path,
          compositionStartTime: 0,
          startTime: 0,
          duration: CLIP.duration,
        },
      ],
    }),
    [path]
  );

  const stats = useRef(newStats());
  // Playing, the frames move forward whatever the last seek.
  const playing = useRef(false);
  // The readbacks settle in turn, but a late one is ignored all the same.
  const lastReadback = useRef(-1);
  const onFrameShown = useCallback((readback: number, frame: number) => {
    if (readback <= lastReadback.current) {
      return;
    }
    lastReadback.current = readback;
    const current = stats.current;
    if (
      !playing.current &&
      current.lastShown != null &&
      Math.sign(frame - current.lastShown) === -current.direction
    ) {
      current.reversals++;
    }
    current.lastShown = frame;
    current.shown++;
  }, []);

  const drawFrame = useCallback<FrameDrawer>(
    ({ canvas, frames, width, height: frameHeight }) => {
      'worklet';
      const frame = frames[ITEM_ID];
      if (!frame) {
        return;
      }
      canvas.drawImageRect(
        frame.image,
        Skia.XYWHRect(0, 0, frame.width, frame.height),
        Skia.XYWHRect(0, 0, width, frameHeight),
        Skia.Paint()
      );
      // The player hands out a new image for each new frame: read back once.
      const state = globalThis as unknown as {
        __rnskvScrubbingImage?: SkImage;
        __rnskvScrubbingReadbacks?: number;
      };
      if (state.__rnskvScrubbingImage === frame.image) {
        return;
      }
      state.__rnskvScrubbingImage = frame.image;
      const readback = (state.__rnskvScrubbingReadbacks ?? 0) + 1;
      state.__rnskvScrubbingReadbacks = readback;
      const frameWidth = frame.width;
      // A row across the middle of the code, read back as of this call.
      frame.image
        .readPixels(0, Math.floor((frame.height * CODE_BAND_HEIGHT) / 2), {
          width: frameWidth,
          height: 1,
          colorType: ColorType.RGBA_8888,
          alphaType: AlphaType.Unpremul,
        })
        .then(
          (row) => {
            const number = row ? readFrameNumber(row, frameWidth) : null;
            if (number != null) {
              scheduleOnRN(onFrameShown, readback, number);
            }
          },
          () => {}
        );
    },
    [onFrameShown]
  );

  const onError = useCallback((error: unknown) => {
    Alert.alert('Player error', String((error as Error)?.message ?? error));
  }, []);

  const [isPlaying, setIsPlayingState] = useState(false);
  const setIsPlaying = useCallback((value: boolean) => {
    playing.current = value;
    setIsPlayingState(value);
  }, []);
  // Paused at its end.
  const onComplete = useCallback(() => setIsPlaying(false), [setIsPlaying]);

  const { currentFrame, player } = useVideoCompositionPlayer({
    composition,
    drawFrame,
    width: windowWidth,
    height,
    autoPlay: false,
    isLooping: false,
    onComplete,
    onError,
  });

  const [fast, setFast] = useState(false);
  const [autoScrub, setAutoScrub] = useState<'forward' | 'backward' | null>(
    null
  );
  const [result, setResult] = useState<{
    passed: boolean;
    summary: string;
  } | null>(null);
  const [display, setDisplay] = useState(newStats());

  // Refreshed a few times a second: re-rendered on each frame, the screen
  // would slow the slider down.
  useEffect(() => {
    const interval = setInterval(() => setDisplay({ ...stats.current }), 100);
    return () => clearInterval(interval);
  }, []);

  const seekTo = useCallback(
    (time: number) => {
      const current = stats.current;
      const target = frameAt(time);
      if (current.target != null && target !== current.target) {
        current.direction = Math.sign(target - current.target);
      }
      current.target = target;
      current.seeks++;
      player?.seekTo(time);
    },
    [player]
  );

  const pause = useCallback(() => {
    player?.pause();
    setIsPlaying(false);
  }, [player, setIsPlaying]);

  const resetCounters = useCallback(() => {
    const { target, lastShown } = stats.current;
    stats.current = { ...newStats(), target, lastShown };
    setResult(null);
  }, []);

  // Seeks SEEKS_PER_SECOND times a second, as a slider dragged at a steady
  // pace, then checks the frame the last seek settles on.
  useEffect(() => {
    if (autoScrub == null || player == null) {
      return;
    }
    const step =
      (fast ? AUTO_SCRUB_FAST_STEP : AUTO_SCRUB_STEP) *
      (autoScrub === 'forward' ? 1 : -1);
    // A second away from the ends of the clip: (AUTO_SCRUB_SEEKS - 1) steps
    // fit in between.
    let time = autoScrub === 'forward' ? 1 : CLIP.duration - 1;
    player.pause();
    setIsPlaying(false);
    seekTo(time);
    let seeks = 1;
    let interval: ReturnType<typeof setInterval> | undefined;
    let settleTimeout: ReturnType<typeof setTimeout> | undefined;
    // The counters start once the first seek is shown.
    const startTimeout = setTimeout(() => {
      resetCounters();
      stats.current.direction = Math.sign(step);
      interval = setInterval(() => {
        time += step;
        seekTo(time);
        seeks++;
        if (seeks >= AUTO_SCRUB_SEEKS) {
          clearInterval(interval);
          settleTimeout = setTimeout(() => {
            const {
              lastShown,
              reversals,
              shown,
              target: expected,
            } = stats.current;
            const settled =
              lastShown != null &&
              expected != null &&
              Math.abs(lastShown - expected) <= 1;
            setResult({
              passed: reversals === 0 && settled,
              summary:
                `${fast ? 'Fast ' : ''}${autoScrub} scrub: ${shown} frames ` +
                `shown, ${reversals} reversal${reversals === 1 ? '' : 's'}, ` +
                `settled on frame ${lastShown ?? '–'} for frame ` +
                `${expected ?? '–'}.`,
            });
            setAutoScrub(null);
          }, SETTLE_MS);
        }
      }, 1000 / SEEKS_PER_SECOND);
    }, SETTLE_MS);
    return () => {
      clearTimeout(startTimeout);
      clearInterval(interval);
      clearTimeout(settleTimeout);
    };
  }, [autoScrub, fast, player, resetCounters, seekTo, setIsPlaying]);

  const settled =
    display.lastShown != null &&
    display.target != null &&
    Math.abs(display.lastShown - display.target) <= 1;

  const insets = useSafeAreaInsets();
  const scrubbing = autoScrub != null;

  // Not rendered again with the counters (see VideoPlayerExample).
  const canvas = useMemo(
    () => (
      <Canvas
        style={{ width: windowWidth, height }}
        android={{ backingView: 'SurfaceView' }}
      >
        <SkiaImage
          image={currentFrame}
          x={0}
          y={0}
          width={windowWidth}
          height={height}
        />
      </Canvas>
    ),
    [currentFrame, height, windowWidth]
  );

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      {canvas}
      <ScrollView
        contentContainerStyle={{
          padding: spacing.lg,
          paddingBottom: spacing.xl + insets.bottom,
          gap: spacing.lg,
        }}
      >
        <Slider
          {...sliderColors}
          minimumValue={0}
          maximumValue={CLIP.duration}
          disabled={scrubbing}
          onSlidingStart={pause}
          // Seeks on each move, on both platforms: as often as the slider
          // reports them.
          onValueChange={seekTo}
        />
        <Card>
          <Stat label="Seek target" value={`frame ${display.target ?? '–'}`} />
          <Stat
            label="Shown"
            value={`frame ${display.lastShown ?? '–'}${settled ? ' ✓' : ''}`}
          />
          <Stat label="Seeks" value={String(display.seeks)} />
          <Stat label="Frames shown" value={String(display.shown)} />
          <Stat
            label="Reversals"
            value={String(display.reversals)}
            color={display.reversals > 0 ? colors.danger : colors.accent}
          />
        </Card>
        <View style={styles.row}>
          <Button
            title="Scrub forward"
            disabled={scrubbing}
            onPress={() => setAutoScrub('forward')}
            style={styles.grow}
          />
          <Button
            title="Scrub backward"
            disabled={scrubbing}
            onPress={() => setAutoScrub('backward')}
            style={styles.grow}
          />
        </View>
        <ToggleRow
          label="Fast: 9 frames a seek"
          value={fast}
          onValueChange={setFast}
          disabled={scrubbing}
        />
        {scrubbing && (
          <AppText variant="muted" style={styles.center}>
            Scrubbing {autoScrub}…
          </AppText>
        )}
        {result != null && (
          <Card style={!result.passed && { borderColor: colors.danger }}>
            <AppText
              variant="heading"
              style={{ color: result.passed ? colors.accent : colors.danger }}
            >
              {result.passed ? 'Passed' : 'Failed'}
            </AppText>
            <AppText variant="muted">{result.summary}</AppText>
          </Card>
        )}
        <View style={styles.row}>
          <Button
            title={isPlaying ? 'Pause' : 'Play'}
            variant="secondary"
            disabled={scrubbing}
            onPress={() => {
              if (isPlaying) {
                pause();
              } else {
                player?.play();
                setIsPlaying(true);
              }
            }}
            style={styles.grow}
          />
          <Button
            title="Reset counters"
            variant="secondary"
            disabled={scrubbing}
            onPress={resetCounters}
            style={styles.grow}
          />
        </View>
        <AppText variant="muted">
          Each frame shows its number, and the bar its position, with a tick at
          each keyframe. While scrubbing, the frames should only move with the
          slider: a reversal is a frame moving back while scrubbing forward, or
          forward while scrubbing backward (counted while paused only). Scrub
          forward and Scrub backward seek {AUTO_SCRUB_SEEKS} times at{' '}
          {SEEKS_PER_SECOND} seeks a second, then check that the last seek
          settles on its own frame.
        </AppText>
      </ScrollView>
    </View>
  );
};

/** A counter of the test: its label, and its value on the right. */
const Stat = ({
  label,
  value,
  color,
}: {
  label: string;
  value: string;
  color?: string;
}) => (
  <View style={styles.row}>
    <AppText variant="muted" style={styles.grow}>
      {label}
    </AppText>
    <AppText variant="mono" style={color != null && { color }}>
      {value}
    </AppText>
  </View>
);
