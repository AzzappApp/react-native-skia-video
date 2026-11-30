import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, PixelRatio, View, useWindowDimensions } from 'react-native';
import { launchImageLibrary } from 'react-native-image-picker';
import { useAnimatedReaction } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { Canvas, Fill, Image, PaintStyle, Skia } from 'react-native-skia';
import {
  useVideoCompositionPlayer,
  type FrameDrawer,
  type VideoComposition,
} from '@azzapp/react-native-skia-video';
import { drawFrameFitted } from './helpers/frames';
import { pathFromUri } from './helpers/files';
import { AppText, Button, Card, ChipGroup, Screen, Tag, styles } from './ui';
import { colors, spacing } from './theme';

/**
 * Plays a clip of the library in a composition player whose size changes
 * while the composition stays the same: landscape, square, portrait.
 *
 * Made to check that the player follows `width` and `height` (see issue
 * #98): its frames must come out at the new size, with nothing stretched or
 * cropped, without setting the composition again. A test pattern is drawn
 * over the clip: its circle stays round and the frame's border shows on all
 * four sides only if the picture has the size of the view.
 */

const RATIOS = {
  '16:9': 16 / 9,
  '1:1': 1,
  '9:16': 9 / 16,
} as const;
type Ratio = keyof typeof RATIOS;
const RATIO_NAMES = Object.keys(RATIOS) as Ratio[];

// Switches to the next ratio on its own, to watch a few changes in a row.
const CYCLE_INTERVAL_MS = 2000;

// The clip is the composition's only item.
const CLIP_ID = 'clip';

/**
 * The clip, covering the frame, under a test pattern made to show a
 * stretched or cropped picture: a circle, the center lines and the border of
 * the frame.
 */
const drawFrame: FrameDrawer = ({ canvas, frames, width, height }) => {
  'worklet';
  const frame = frames[CLIP_ID];
  if (frame) {
    drawFrameFitted(canvas, frame, width, height, 'cover');
  }
  const stroke = Math.max(2, Math.round(Math.min(width, height) / 120));
  const paint = Skia.Paint();
  paint.setAntiAlias(true);
  paint.setStyle(PaintStyle.Stroke);
  paint.setStrokeWidth(stroke);
  paint.setColor(Skia.Color(colors.accent));
  canvas.drawRect(
    {
      x: stroke / 2,
      y: stroke / 2,
      width: width - stroke,
      height: height - stroke,
    },
    paint
  );
  canvas.drawCircle(
    width / 2,
    height / 2,
    Math.min(width, height) * 0.3,
    paint
  );
  paint.setColor(Skia.Color(colors.warning));
  canvas.drawLine(width / 2, 0, width / 2, height, paint);
  canvas.drawLine(0, height / 2, width, height / 2, paint);
  paint.dispose();
};

type Clip = { uri: string; duration: number };

const AspectRatioExample = () => {
  const [clip, setClip] = useState<Clip | null>(null);
  const [ratio, setRatio] = useState<Ratio>('16:9');
  const [cycling, setCycling] = useState(false);
  // The size of the frames the player hands out, in pixels.
  const [frameSize, setFrameSize] = useState<string | null>(null);

  const pickClip = useCallback(async () => {
    const result = await launchImageLibrary({
      mediaType: 'video',
      selectionLimit: 1,
    });
    if (result.didCancel) {
      return;
    }
    const asset = result.assets?.[0];
    if (result.errorCode || asset?.uri == null || !asset.duration) {
      Alert.alert(
        'Could not open the video',
        result.errorMessage ?? result.errorCode ?? 'No video was returned'
      );
      return;
    }
    setClip({ uri: asset.uri, duration: asset.duration });
  }, []);

  // The composition does not change with the size: only `width` and
  // `height` do.
  const composition = useMemo<VideoComposition | null>(
    () =>
      clip && {
        duration: clip.duration,
        items: [
          {
            id: CLIP_ID,
            path: pathFromUri(clip.uri),
            compositionStartTime: 0,
            startTime: 0,
            duration: clip.duration,
          },
        ],
      },
    [clip]
  );

  useEffect(() => {
    if (!cycling) {
      return;
    }
    const interval = setInterval(() => {
      setRatio(
        (current) =>
          RATIO_NAMES[(RATIO_NAMES.indexOf(current) + 1) % RATIO_NAMES.length]!
      );
    }, CYCLE_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [cycling]);

  // The largest frame of the ratio in the stage, in whole points.
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const stageWidth = windowWidth - 2 * spacing.lg;
  const stageHeight = Math.min(stageWidth * 1.25, windowHeight * 0.5);
  const scale = Math.min(stageWidth / RATIOS[ratio], stageHeight);
  const width = Math.round(scale * RATIOS[ratio]);
  const height = Math.round(scale);

  const onError = useCallback((error: unknown) => {
    Alert.alert(
      'Could not play the video',
      error instanceof Error ? error.message : String(error)
    );
  }, []);

  const { currentFrame } = useVideoCompositionPlayer({
    composition,
    drawFrame,
    width,
    height,
    autoPlay: true,
    isLooping: true,
    onError,
  });

  useAnimatedReaction(
    () => {
      const image = currentFrame.value;
      return image ? `${image.width()}×${image.height()}` : null;
    },
    (size, previous) => {
      if (size !== previous) {
        scheduleOnRN(setFrameSize, size);
      }
    }
  );

  if (clip == null) {
    return (
      <Screen>
        <Card>
          <Tag label="Player size" />
          <AppText variant="heading">Change the shape of the player</AppText>
          <AppText variant="muted">
            Pick a video: it plays in a composition player switched between
            landscape, square and portrait, its composition untouched. A test
            pattern is drawn over it: the circle must stay round, and the border
            of the frame show on all four sides.
          </AppText>
          <Button title="Choose a video" onPress={pickClip} />
        </Card>
      </Screen>
    );
  }

  const expected = `${Math.round(width * PixelRatio.get())}×${Math.round(
    height * PixelRatio.get()
  )}`;
  const matches = frameSize === expected;

  return (
    <Screen>
      <View
        style={{
          height: stageHeight,
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Canvas
          style={{ width, height }}
          android={{ backingView: 'SurfaceView' }}
        >
          <Fill color={colors.background} />
          <Image
            image={currentFrame}
            x={0}
            y={0}
            width={width}
            height={height}
            // The frame fills the view whatever its size: a frame of the
            // wrong size comes out stretched instead of letterboxed.
            fit="fill"
          />
        </Canvas>
      </View>
      <ChipGroup
        options={RATIO_NAMES}
        value={ratio}
        onChange={(value) => {
          setCycling(false);
          setRatio(value);
        }}
      />
      <View style={styles.row}>
        <Button
          title={cycling ? 'Stop switching' : 'Switch every 2 s'}
          variant="secondary"
          onPress={() => setCycling((value) => !value)}
          style={styles.grow}
        />
        <Button
          title="Another video"
          variant="ghost"
          onPress={pickClip}
          style={styles.grow}
        />
      </View>
      <Card>
        <AppText variant="mono">
          View {width}×{height} pt · expected frame {expected} px
        </AppText>
        <AppText
          variant="mono"
          style={{ color: matches ? colors.accent : colors.danger }}
        >
          Frame {frameSize ?? '…'} px {matches ? '✓' : '✗'}
        </AppText>
      </Card>
    </Screen>
  );
};

export default AspectRatioExample;
