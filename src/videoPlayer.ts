import {
  runOnUI,
  useSharedValue,
  useFrameCallback,
  type SharedValue,
} from 'react-native-reanimated';
import { useCallback, useEffect, useMemo, useState } from 'react';
import useEventListener from './utils/useEventListener';
import reportFrameError from './utils/reportFrameError';
import type {
  BufferingRange,
  VideoDimensions,
  VideoFrame,
  VideoPlayer,
} from './types';
import RNSkiaVideoModule from './RNSkiaVideoModule';
import {
  createFrameImagesKey,
  getFrameImageContext,
  makeVideoFrame,
  releaseFrameImages,
  type FrameImageContext,
} from './frameImages';

type UseVideoPlayerOptions = {
  /**
   * The URL of the video to play: a remote one, or `file://...` for a local
   * file.
   * if null, the video player won't be created.
   */
  uri: string | null;
  /**
   * If provided, the resolution to scale the video to.
   * If not provided, the original resolution of the video will be used.
   * Downscaling the video can improve performance.
   * Changing the resolution after the video player will lead to re-creating the video player.
   *
   * CAREFUL: on iOS, it is read in the file's ENCODED orientation: a clip
   * filmed in portrait on a phone is a 1920x1080 file with a 90° rotation. To
   * simply bound the decoded size, use {@link maxLongSide}.
   */
  resolution?: { width: number; height: number } | null;
  /**
   * If provided, caps the LONG SIDE of the decoded frames: the video is
   * scaled down, keeping its aspect ratio, so that neither side exceeds this
   * many pixels. A smaller video is decoded as is. Ignored when
   * {@link resolution} is set. Changing it re-creates the video player.
   */
  maxLongSide?: number | null;
  /**
   * Whether the video should start playing automatically.
   */
  autoPlay?: boolean;
  /**
   * Weather the video should loop.
   */
  isLooping?: boolean;
  /**
   * The volume of the video.
   */
  volume?: number;
  /**
   * The playback speed of the video.
   * The value should be greater than 0. 1.0 is normal speed, 2.0 is double speed, 0.5 is half speed.
   */
  playbackSpeed?: number;
  /**
   * Callback that is called when the video is ready to play.
   * @param dimensions The dimensions of the video.
   */
  onReadyToPlay?: (dimensions: VideoDimensions) => void;
  /**
   * Callback that is called when the video starts buffering.
   */
  onBufferingStart?: () => void;
  /**
   * Callback that is called when the video stops buffering.
   */
  onBufferingEnd?: () => void;
  /**
   * Callback that is called when the buffered ranges are updated.
   * @param loadedRanges The buffered ranges.
   */
  onBufferingUpdate?: (loadedRanges: BufferingRange[]) => void;
  /**
   * Callback that is called when the video playback completes.
   */
  onComplete?: () => void;
  /**
   * Callback that is called when an error occurs.
   * @param error the error that occurred.
   * @param retry a function that can be called to retry the operation.
   */
  onError?: (error: any, retry: () => void) => void;
  /**
   * Callback that is called when the playing status changes.
   * @param playing Whether the video is playing.
   */
  onPlayingStatusChange?: (playing: boolean) => void;
  /**
   * Callback that is called when a seek operation completes.
   * @returns
   */
  onSeekComplete?: () => void;
};

type VideoPlayerController = Pick<
  VideoPlayer,
  'currentTime' | 'duration' | 'play' | 'pause' | 'seekTo' | 'isPlaying'
>;

type UseVideoPlayerReturnType = {
  /**
   * The current frame of the playing video.
   */
  currentFrame: SharedValue<VideoFrame | null>;
  /**
   * The video player controller.
   */
  player: VideoPlayerController | null;
};

/**
 * Hook that creates a video player and manages its state.
 * @param options The options for the video player.
 * @returns
 */
export const useVideoPlayer = ({
  uri,
  resolution,
  maxLongSide,
  autoPlay = false,
  isLooping = false,
  volume = 1,
  playbackSpeed = 1,
  onReadyToPlay,
  onBufferingStart,
  onBufferingEnd,
  onBufferingUpdate,
  onComplete,
  onError,
  onPlayingStatusChange,
  onSeekComplete,
}: UseVideoPlayerOptions): UseVideoPlayerReturnType => {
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

  // The context the frames are turned into images with comes first: on a
  // device whose GPU can't draw them, there is no player, and the error goes
  // to onError (below) rather than failing the render.
  const { player, frameImageContext, contextError } = useMemo(() => {
    if (!uri || isErrored) {
      return { player: null, frameImageContext: null, contextError: null };
    }
    let context: FrameImageContext;
    try {
      context = getFrameImageContext();
    } catch (error) {
      return { player: null, frameImageContext: null, contextError: { error } };
    }
    return {
      player: RNSkiaVideoModule.createVideoPlayer(uri, resolution, maxLongSide),
      frameImageContext: context,
      contextError: null,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isErrored, resolution?.width, resolution?.height, maxLongSide, uri]);

  useEffect(() => {
    if (contextError) {
      errorHandler(contextError.error);
    }
  }, [contextError, errorHandler]);

  const framesKey = useMemo(() => createFrameImagesKey(), []);

  const currentFrame = useSharedValue<null | VideoFrame>(null);
  useEffect(
    () => () => {
      currentFrame.value = null;
      player?.dispose();
      runOnUI(releaseFrameImages)(framesKey);
    },
    [player, currentFrame, framesKey]
  );

  useEffect(() => {
    if (player) {
      player.isLooping = isLooping;
    }
  }, [player, isLooping]);

  useEffect(() => {
    if (player) {
      player.volume = volume;
    }
  }, [player, volume]);

  useEffect(() => {
    if (player) {
      player.playbackSpeed = playbackSpeed;
    }
  }, [player, playbackSpeed]);

  useEventListener(player, 'ready', onReadyToPlay);
  useEventListener(player, 'bufferingStart', onBufferingStart);
  useEventListener(player, 'bufferingEnd', onBufferingEnd);
  useEventListener(player, 'bufferingUpdate', onBufferingUpdate);
  useEventListener(player, 'complete', onComplete);
  useEventListener(player, 'error', errorHandler);
  useEventListener(player, 'playingStatusChange', onPlayingStatusChange);
  useEventListener(player, 'seekComplete', onSeekComplete);

  useEffect(() => {
    if (autoPlay) {
      player?.play();
    }
  }, [player, autoPlay]);

  // Memoized: Reanimated registers the frame callback again on the UI runtime
  // whenever its identity changes, which an inline one does at every render.
  const onFrame = useCallback(() => {
    'worklet';
    if (
      !player ||
      !frameImageContext ||
      (!player.isPlaying && currentFrame.value)
    ) {
      return;
    }
    // An exception thrown by a frame callback is fatal: in release builds,
    // Worklets does not catch it and the app aborts. A frame that cannot be
    // shown is skipped.
    try {
      const decodedFrame = player.decodeNextFrame();
      if (decodedFrame) {
        currentFrame.value = makeVideoFrame(
          frameImageContext,
          framesKey,
          decodedFrame
        );
      }
    } catch (error) {
      reportFrameError('failed to show the video frame', error);
    }
  }, [currentFrame, frameImageContext, framesKey, player]);
  useFrameCallback(onFrame, true);

  return {
    currentFrame,
    player,
  };
};
