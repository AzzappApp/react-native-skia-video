import type { SkCanvas, SkImage, SkSurface } from 'react-native-skia';
import { Skia, useGPU } from 'react-native-skia';
import {
  useSharedValue,
  useFrameCallback,
  runOnUI,
  type DerivedValue,
} from 'react-native-reanimated';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  FrameDrawer,
  VideoComposition,
  VideoCompositionFramesExtractor,
  VideoFrame,
} from './types';
import RNSkiaVideoModule from './RNSkiaVideoModule';
import {
  createFrameImagesKey,
  getFrameImageContext,
  makeVideoFrames,
  releaseFrameImages,
  type FrameImageContext,
} from './frameImages';
import useEventListener from './utils/useEventListener';
import reportFrameError from './utils/reportFrameError';
import skiaDeviceId from './utils/skiaDeviceId';
import { PixelRatio } from 'react-native';

type UseVideoCompositionPlayerOptions<T = undefined> = {
  /**
   * The video composition to play.
   * if null, the composition player won't be created.
   */
  composition: VideoComposition | null;
  /**
   * The function used to draw the composition frames.
   */
  drawFrame: FrameDrawer<T>;
  /**
   * A function that is called before drawing each frame.
   * the return value will be passed to the drawFrame function as context.
   */
  beforeDrawFrame?: () => T;
  /**
   * A function that is called after drawing each frame.
   * the context returned by the beforeDrawFrame function will be passed to this function.
   * This function can be used to clean up resources allocated during the drawFrame function.
   */
  afterDrawFrame?: (context: T) => void;
  /**
   * The width of rendered frames.
   */
  width: number;
  /**
   * The height of rendered frames.
   */
  height: number;
  /**
   * Whether the composition should start playing automatically.
   */
  autoPlay?: boolean;
  /**
   * Weather the composition should loop.
   */
  isLooping?: boolean;
  /**
   * Callback that is called when the composition is ready to play.
   */
  onReadyToPlay?: () => void;
  /**
   * Callback that is called when the composition playback completes.
   */
  onComplete?: () => void;
  /**
   * Callback that is called when an error occurs.
   * @param error the error that occurred.
   * @param retry a function that can be called to retry the operation.
   */
  onError?: (error: any, retry: () => void) => void;
  /**
   * When frames are drawn:
   * - `'continuous'` (default): at every vsync.
   * - `'onDemand'`: while playing, and otherwise only when there is something
   *   new to draw: another time (after a seek), a frame the decoders
   *   delivered, a new `drawFrame` or size, or a `redraw()` call. A paused
   *   player then costs no GPU work, which matters for previews that are
   *   mostly paused.
   */
  drawMode?: 'continuous' | 'onDemand';
};

type VideoCompositionPlayerController = Pick<
  VideoCompositionFramesExtractor,
  'currentTime' | 'play' | 'pause' | 'seekTo' | 'isPlaying' | 'volume'
>;

type UseVideoCompositionPlayerReturnType = {
  /**
   * The current drawn frame of the video composition.
   */
  currentFrame: DerivedValue<SkImage | null>;
  /**
   * The video player controller.
   */
  player: VideoCompositionPlayerController | null;
  /**
   * With `drawMode: 'onDemand'`, draws the current frame again: for a change
   * `drawFrame` can't see, like a shared value it reads. A worklet: callable
   * from the JS thread and from the UI thread.
   */
  redraw: () => void;
};

/**
 * Whether the frames are not those last drawn: the player hands out a new
 * image object for each new frame of an item (see makeVideoFrame).
 */
const framesChanged = (
  frames: Record<string, VideoFrame>,
  drawn: Record<string, SkImage>
) => {
  'worklet';
  const ids = Object.keys(frames);
  return (
    ids.length !== Object.keys(drawn).length ||
    ids.some((id) => frames[id]!.image !== drawn[id])
  );
};

/**
 * A hook that creates a video composition player.
 */
export const useVideoCompositionPlayer = <T = undefined>({
  composition,
  drawFrame,
  beforeDrawFrame,
  afterDrawFrame,
  width,
  height,
  autoPlay = false,
  isLooping = false,
  onReadyToPlay,
  onComplete,
  onError,
  drawMode = 'continuous',
}: UseVideoCompositionPlayerOptions<T>): UseVideoCompositionPlayerReturnType => {
  const [isErrored, setIsErrored] = useState(false);
  const retry = useCallback(() => {
    setIsErrored(false);
  }, []);

  const errorHandler = useCallback(
    (error: any) => {
      onError?.(error, retry);
      setIsErrored(true);
    },
    [onError, retry]
  );

  // Skia's GPU device, followed: once a lost device has been replaced, the
  // player is made again, its frames turned into images on the new device
  // (see getFrameImageContext). Its surface does not wait for this render:
  // see `surfaceDevice`.
  const gpu = useGPU();

  // The context the frames are turned into images with comes first: on a
  // device whose GPU can't draw them, there is no player, and the error goes
  // to onError (below) rather than failing the render.
  const { framesExtractor, frameImageContext, contextError } = useMemo(() => {
    // a dependency only: what follows is made on the device in use
    void gpu;
    if (!composition || isErrored) {
      return {
        framesExtractor: null,
        frameImageContext: null,
        contextError: null,
      };
    }
    let context: FrameImageContext;
    try {
      context = getFrameImageContext();
    } catch (error) {
      return {
        framesExtractor: null,
        frameImageContext: null,
        contextError: { error },
      };
    }
    return {
      framesExtractor:
        RNSkiaVideoModule.createVideoCompositionFramesExtractor(composition),
      frameImageContext: context,
      contextError: null,
    };
  }, [gpu, isErrored, composition]);

  useEffect(() => {
    if (contextError) {
      errorHandler(contextError.error);
    }
  }, [contextError, errorHandler]);

  useEffect(() => {
    runOnUI(() => {
      framesExtractor?.prepare();
    })();
  }, [framesExtractor]);

  const framesKey = useMemo(() => createFrameImagesKey(), []);

  // The offscreen surface the frames are drawn into. `currentFrame` is its
  // image (surface.asImage()): the same image for every frame, sharing the
  // texture of the surface.
  const surfaceSharedValue = useSharedValue<SkSurface | null>(null);
  // The canvas of the surface.
  const canvasSharedValue = useSharedValue<SkCanvas | null>(null);
  const currentFrame = useSharedValue<SkImage | null>(null);
  // The surface and image a new size has just replaced. They outlive their
  // replacement by ONE frame: the Canvas may still be presenting the image
  // made from the old texture, which must not be used once its surface is
  // deleted. Released at the start of the next frame.
  const staleSurface = useSharedValue<SkSurface | null>(null);
  const staleImage = useSharedValue<SkImage | null>(null);
  // The GPU device the surface was made on (see skiaDeviceId). Checked at
  // every frame, on the UI runtime: once that device has been replaced, React
  // Native Skia destroys it as soon as a view presents on the new one, and
  // drawing into the surface then writes into freed GPU buffers. The render
  // that `useGPU` brings comes frames later.
  const surfaceDevice = useSharedValue('');
  // 'onDemand': whether a draw was asked for, the time last drawn, and the
  // images of the frames last drawn, by item.
  const pendingRedraw = useSharedValue(true);
  const drawnTime = useSharedValue(-1);
  const drawnImages = useSharedValue<Record<string, SkImage>>({});
  const redraw = useCallback(() => {
    'worklet';
    pendingRedraw.value = true;
  }, [pendingRedraw]);
  useEffect(
    () => () => {
      framesExtractor?.dispose();
      runOnUI(() => {
        'worklet';
        releaseFrameImages(framesKey);
        // Released now rather than when the UI runtime collects them: a
        // collected surface is only destroyed once the UI thread creates
        // another Skia surface or image. Disposing the surface detaches its
        // canvas, which no longer keeps it alive.
        const frame = currentFrame.value;
        currentFrame.value = null;
        frame?.dispose();
        const surface = surfaceSharedValue.value;
        surfaceSharedValue.value = null;
        canvasSharedValue.value = null;
        surface?.dispose();
        staleImage.value?.dispose();
        staleImage.value = null;
        staleSurface.value?.dispose();
        staleSurface.value = null;
      })();
    },
    [
      canvasSharedValue,
      currentFrame,
      framesExtractor,
      framesKey,
      staleImage,
      staleSurface,
      surfaceSharedValue,
    ]
  );

  useEffect(() => {
    if (framesExtractor) {
      framesExtractor.isLooping = isLooping;
    }
  }, [framesExtractor, isLooping]);

  useEventListener(framesExtractor, 'ready', onReadyToPlay);
  useEventListener(framesExtractor, 'complete', onComplete);
  useEventListener(framesExtractor, 'error', errorHandler);

  useEffect(() => {
    if (autoPlay) {
      framesExtractor?.play();
    }
  }, [framesExtractor, autoPlay]);

  const pixelRatio = PixelRatio.get();
  // Memoized: Reanimated registers the frame callback again on the UI runtime
  // whenever its identity changes, which an inline one does at every render.
  const onFrame = useCallback(() => {
    'worklet';
    if (!framesExtractor || !frameImageContext) {
      return;
    }

    // Replaced by a new size at the previous frame (see `staleSurface`).
    const oldSurface = staleSurface.value;
    if (oldSurface) {
      staleImage.value?.dispose();
      staleImage.value = null;
      oldSurface.dispose();
      staleSurface.value = null;
    }

    // In WHOLE pixels: a surface is made with integer dimensions (Skia
    // truncates), so comparing its size to a fractional product — 393 pt ×
    // 2.75 = 1080.75 on a 440 dpi Android screen — would find it resized at
    // every frame, and make it again 60 times a second.
    const targetWidth = Math.round(width * pixelRatio);
    const targetHeight = Math.round(height * pixelRatio);

    let surface: SkSurface | null = surfaceSharedValue.value;
    let canvas: SkCanvas | null = canvasSharedValue.value;
    // Made on a device that was lost and replaced since (see
    // `surfaceDevice`): never drawn into again, the surface is made again on
    // the device in use. Its texture went with its device: the old one is
    // released now, with its image.
    const device = skiaDeviceId();
    if (surface && surfaceDevice.value !== device) {
      const image = currentFrame.value;
      currentFrame.value = null;
      image?.dispose();
      surfaceSharedValue.value = null;
      canvasSharedValue.value = null;
      surface.dispose();
      surface = null;
      canvas = null;
    }
    // A new size (`width` or `height` changed while the composition stays the
    // same): drawn into, the kept surface would hold the new size in the old
    // texture, and the picture would come out stretched or cropped. It is
    // made again at the new size; the old one and its image are released at
    // the next frame (see `staleSurface`), the new surface publishing its own
    // image below.
    if (
      surface &&
      (surface.width() !== targetWidth || surface.height() !== targetHeight)
    ) {
      staleSurface.value = surface;
      staleImage.value = currentFrame.value;
      currentFrame.value = null;
      surfaceSharedValue.value = null;
      canvasSharedValue.value = null;
      surface = null;
      canvas = null;
    }
    const newSurface = !surface;
    if (!surface) {
      surface = Skia.Surface.MakeOffscreen(targetWidth, targetHeight);
      surfaceDevice.value = device;
      surfaceSharedValue.value = surface;
      canvas = surface?.getCanvas() ?? null;
      canvasSharedValue.value = canvas;
    }
    if (!surface || !canvas) {
      console.warn('Failed to create surface');
      return;
    }

    // An exception thrown by a frame callback is fatal: in release builds,
    // Worklets does not catch it and the app aborts. Frames that cannot be
    // turned into images are left out (the frame is drawn without them), a
    // frame that cannot be drawn is skipped, and each error is reported once.
    let frames: Record<string, VideoFrame> = {};
    try {
      frames = makeVideoFrames(
        frameImageContext,
        framesKey,
        framesExtractor.decodeCompositionFrames(),
        (itemId, error) =>
          reportFrameError(
            `failed to turn the frame of the item ${itemId} into an image`,
            error
          )
      );
    } catch (error) {
      reportFrameError('failed to turn the decoded frames into images', error);
    }
    const currentTime = framesExtractor.currentTime;
    // The frames are made all the same: until a new frame comes, the decoders
    // hand back the last one, which is released here. The time is compared
    // too: a seek brings no frame where no video plays, and drawFrame draws
    // from the time as well.
    if (
      drawMode === 'onDemand' &&
      !newSurface &&
      !framesExtractor.isPlaying &&
      !pendingRedraw.value &&
      currentTime === drawnTime.value &&
      !framesChanged(frames, drawnImages.value)
    ) {
      return;
    }
    // Before the drawing, which may itself ask for another; a drawing that
    // fails asks for one too, or a paused player would never try it again.
    pendingRedraw.value = false;
    drawnTime.value = currentTime;
    drawnImages.value = Object.fromEntries(
      Object.keys(frames).map((id) => [id, frames[id]!.image])
    );
    let context: T;
    try {
      context = beforeDrawFrame?.() as T;
    } catch (error) {
      pendingRedraw.value = true;
      reportFrameError('beforeDrawFrame failed', error);
      return;
    }
    try {
      // The surface, hence its canvas, is kept from frame to frame: a drawing
      // interrupted by an exception must not leave its save() calls behind.
      const saveCount = canvas.save();
      try {
        drawFrame({
          canvas,
          context,
          videoComposition: composition!,
          currentTime,
          frames,
          // the size of the surface, not a fractional product
          width: targetWidth,
          height: targetHeight,
        });
      } catch (error) {
        pendingRedraw.value = true;
        reportFrameError('failed to draw the composition frame', error);
        return;
      } finally {
        canvas.restoreToCount(saveCount);
      }
      try {
        // Submits the frame's recording: the image shares the texture of the
        // surface (no copy), so a canvas drawing it shows this frame once the
        // drawing reaches the GPU.
        surface.flush();
        if (currentFrame.value == null) {
          currentFrame.value = surface.asImage();
        } else {
          // The image keeps the same identity from frame to frame, so the
          // listeners (the Skia canvas) must be forced to re-run.
          currentFrame.modify(undefined, true);
        }
      } catch (error) {
        pendingRedraw.value = true;
        console.warn('Failed to flush the composition frame', error);
      }
    } finally {
      // Also when the frame could not be drawn: what beforeDrawFrame made for
      // the frame is released all the same.
      try {
        afterDrawFrame?.(context);
      } catch (error) {
        reportFrameError('afterDrawFrame failed', error);
      }
    }
  }, [
    afterDrawFrame,
    beforeDrawFrame,
    canvasSharedValue,
    composition,
    currentFrame,
    drawFrame,
    drawMode,
    drawnImages,
    drawnTime,
    frameImageContext,
    framesExtractor,
    framesKey,
    height,
    pendingRedraw,
    pixelRatio,
    staleImage,
    staleSurface,
    surfaceDevice,
    surfaceSharedValue,
    width,
  ]);
  useFrameCallback(onFrame, true);
  // What is drawn changed (a new composition, drawFrame, size...): drawn again.
  useEffect(() => {
    redraw();
  }, [onFrame, redraw]);

  return {
    currentFrame,
    player: framesExtractor,
    redraw,
  };
};
