import { useEffect } from 'react';
import { PixelRatio } from 'react-native';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { useVideoCompositionPlayer } from '../videoCompositionPlayer';
import type { FrameDrawer, VideoComposition } from '../types';

// The frame callback the hook registered, run by the test as vsyncs would.
let mockFrameCallback: (() => void) | null = null;

jest.mock('react-native-reanimated', () => {
  const { useState } = require('react');
  return {
    useSharedValue: (initial: unknown) =>
      useState(() => {
        const holder = { value: initial };
        return {
          get value() {
            return holder.value;
          },
          set value(value) {
            holder.value = value;
          },
          get: () => holder.value,
          set: (value: unknown) => {
            holder.value = value;
          },
          modify: () => {},
        };
      })[0],
    useFrameCallback: (callback: () => void) => {
      mockFrameCallback = callback;
    },
    runOnUI:
      (fn: (...args: unknown[]) => void) =>
      (...args: unknown[]) =>
        fn(...args),
  };
});

// The surfaces made, in order. Like Skia's, their size is in whole pixels.
type MockSurface = {
  width: () => number;
  height: () => number;
  image: { dispose: jest.Mock } | null;
  dispose: jest.Mock;
};
const mockSurfaces: MockSurface[] = [];
// The same device from render to render: a new one makes the player again.
const mockGpu = {};

jest.mock('react-native-skia', () => ({
  Skia: {
    Surface: {
      MakeOffscreen: (width: number, height: number) => {
        const surface: MockSurface & Record<string, unknown> = {
          width: () => Math.trunc(width),
          height: () => Math.trunc(height),
          image: null,
          getCanvas: () => ({ save: () => 1, restoreToCount: () => {} }),
          flush: () => {},
          asImage: () => {
            surface.image = { dispose: jest.fn() };
            return surface.image;
          },
          dispose: jest.fn(),
        };
        mockSurfaces.push(surface);
        return surface;
      },
    },
  },
  useGPU: () => mockGpu,
}));

jest.mock('../utils/skiaDeviceId', () => () => 'device');

// Each decoded frame stands for its own image (see makeVideoFrames).
jest.mock('../frameImages', () => ({
  createFrameImagesKey: () => 'key',
  getFrameImageContext: () => ({}),
  makeVideoFrames: (
    _context: unknown,
    _key: string,
    frames: Record<string, unknown>
  ) =>
    Object.fromEntries(
      Object.entries(frames).map(([id, image]) => [id, { image }])
    ),
  releaseFrameImages: () => {},
}));

const extractor = {
  isPlaying: false,
  isLooping: false,
  currentTime: 0,
  frames: {} as Record<string, unknown>,
  prepare: () => {},
  play: () => {},
  pause: () => {},
  seekTo: () => {},
  dispose: () => {},
  on: () => () => {},
  decodeCompositionFrames: () => extractor.frames,
};

const mockCreateExtractor = jest.fn(() => extractor);

jest.mock('../RNSkiaVideoModule', () => ({
  createVideoCompositionFramesExtractor: () => mockCreateExtractor(),
}));

const composition: VideoComposition = {
  duration: 5,
  items: [
    {
      id: 'video',
      path: '/video.mp4',
      compositionStartTime: 0,
      startTime: 0,
      duration: 5,
    },
  ],
};

let redraw: () => void = () => {};
const setRedraw = (value: () => void) => {
  redraw = value;
};

const Player = ({
  drawFrame,
  drawMode,
  width = 100,
  height = 100,
}: {
  drawFrame: FrameDrawer;
  drawMode?: 'continuous' | 'onDemand';
  width?: number;
  height?: number;
}) => {
  const player = useVideoCompositionPlayer({
    composition,
    drawFrame,
    width,
    height,
    drawMode,
  });
  useEffect(() => setRedraw(player.redraw), [player.redraw]);
  return null;
};

const runFrame = () =>
  act(() => {
    mockFrameCallback?.();
  });

const render = async (element: React.ReactElement) => {
  let renderer: ReactTestRenderer | undefined;
  await act(() => {
    renderer = create(element);
  });
  return renderer!;
};

describe('useVideoCompositionPlayer', () => {
  let drawFrame: jest.Mock;

  beforeEach(() => {
    drawFrame = jest.fn();
    extractor.isPlaying = false;
    extractor.currentTime = 0;
    extractor.frames = { video: 'frame 1' };
    mockSurfaces.length = 0;
    mockCreateExtractor.mockClear();
    jest.spyOn(PixelRatio, 'get').mockReturnValue(2);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('draws every frame by default, even paused', async () => {
    await render(<Player drawFrame={drawFrame} />);

    runFrame();
    runFrame();

    expect(drawFrame).toHaveBeenCalledTimes(2);
  });

  describe('a new size', () => {
    const lastDrawnSize = () => {
      const { width, height } = drawFrame.mock.calls.at(-1)[0];
      return { width, height };
    };

    it('is drawn at, without setting the composition again', async () => {
      const renderer = await render(
        <Player drawFrame={drawFrame} width={160} height={90} />
      );
      runFrame();
      expect(lastDrawnSize()).toEqual({ width: 320, height: 180 });

      await act(() => {
        renderer.update(
          <Player drawFrame={drawFrame} width={90} height={160} />
        );
      });
      runFrame();

      expect(mockSurfaces).toHaveLength(2);
      expect(mockSurfaces[1]!.width()).toBe(180);
      expect(mockSurfaces[1]!.height()).toBe(320);
      expect(lastDrawnSize()).toEqual({ width: 180, height: 320 });
      expect(mockCreateExtractor).toHaveBeenCalledTimes(1);
    });

    it('releases the replaced surface and its image one frame later', async () => {
      const renderer = await render(
        <Player drawFrame={drawFrame} width={160} height={90} />
      );
      runFrame();
      const [replaced] = mockSurfaces;

      await act(() => {
        renderer.update(
          <Player drawFrame={drawFrame} width={90} height={160} />
        );
      });
      runFrame();
      // still presented by the Canvas until the next frame
      expect(replaced!.dispose).not.toHaveBeenCalled();
      expect(replaced!.image!.dispose).not.toHaveBeenCalled();

      runFrame();
      expect(replaced!.dispose).toHaveBeenCalledTimes(1);
      expect(replaced!.image!.dispose).toHaveBeenCalledTimes(1);
      expect(mockSurfaces[1]!.dispose).not.toHaveBeenCalled();
    });

    it('is drawn at in onDemand mode too, while paused', async () => {
      const renderer = await render(
        <Player drawFrame={drawFrame} drawMode="onDemand" />
      );
      runFrame();

      await act(() => {
        renderer.update(
          <Player
            drawFrame={drawFrame}
            drawMode="onDemand"
            width={200}
            height={100}
          />
        );
      });
      runFrame();
      runFrame();

      expect(drawFrame).toHaveBeenCalledTimes(2);
      expect(lastDrawnSize()).toEqual({ width: 400, height: 200 });
    });

    it('is not found at every frame with a fractional pixel ratio', async () => {
      // a 440 dpi Android screen: 393 pt are 1080.75 px
      jest.spyOn(PixelRatio, 'get').mockReturnValue(2.75);
      await render(<Player drawFrame={drawFrame} width={393} height={221} />);

      runFrame();
      runFrame();
      runFrame();

      expect(mockSurfaces).toHaveLength(1);
      expect(mockSurfaces[0]!.width()).toBe(1081);
      expect(mockSurfaces[0]!.height()).toBe(608);
      expect(lastDrawnSize()).toEqual({ width: 1081, height: 608 });
    });
  });

  describe("drawMode 'onDemand'", () => {
    it('draws a paused composition once, then again for a new frame only', async () => {
      await render(<Player drawFrame={drawFrame} drawMode="onDemand" />);

      runFrame();
      runFrame();
      expect(drawFrame).toHaveBeenCalledTimes(1);

      // the decoder delivered the frame of a seek
      extractor.frames = { video: 'frame 2' };
      runFrame();
      runFrame();
      expect(drawFrame).toHaveBeenCalledTimes(2);
    });

    it('draws a paused composition again once seeked, without a new frame', async () => {
      // Nothing to decode there: only audio items, or a gap between two videos.
      extractor.frames = {};
      await render(<Player drawFrame={drawFrame} drawMode="onDemand" />);
      runFrame();

      extractor.currentTime = 2;
      runFrame();
      runFrame();

      expect(drawFrame).toHaveBeenCalledTimes(2);
      expect(drawFrame).toHaveBeenLastCalledWith(
        expect.objectContaining({ currentTime: 2 })
      );
    });

    it('tries a failed draw of a paused composition again', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      drawFrame.mockImplementationOnce(() => {
        throw new Error('not ready');
      });
      await render(<Player drawFrame={drawFrame} drawMode="onDemand" />);

      runFrame();
      runFrame();
      runFrame();

      // the one that failed, then the one that drew the frame
      expect(drawFrame).toHaveBeenCalledTimes(2);
    });

    it('draws every frame while playing', async () => {
      await render(<Player drawFrame={drawFrame} drawMode="onDemand" />);
      extractor.isPlaying = true;

      runFrame();
      runFrame();

      expect(drawFrame).toHaveBeenCalledTimes(2);
    });

    it('draws again on redraw(), for a change drawFrame reads', async () => {
      await render(<Player drawFrame={drawFrame} drawMode="onDemand" />);
      runFrame();

      redraw();
      runFrame();
      runFrame();

      expect(drawFrame).toHaveBeenCalledTimes(2);
    });

    it('draws again with a new drawFrame', async () => {
      const renderer = await render(
        <Player drawFrame={drawFrame} drawMode="onDemand" />
      );
      runFrame();

      const next = jest.fn();
      await act(() => {
        renderer.update(<Player drawFrame={next} drawMode="onDemand" />);
      });
      runFrame();
      runFrame();

      expect(next).toHaveBeenCalledTimes(1);
    });
  });
});
