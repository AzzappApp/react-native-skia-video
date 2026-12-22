package com.azzapp.rnskv;

import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.os.Looper;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Tests the frames an export gets of {@link VideoCompositionFramesExtractorSync}, without a device:
 * it is compiled against fakes of the Android classes it uses (see fakes/ and run.sh). It must hand
 * out the frame of each time asked for, however fast the decoder is: the export draws it.
 *
 * The decoders decode on the export thread, a frame at a time while no message is queued to it: as
 * many as needed while the export waits for its frames, and a number of them, `decodedAhead`, while
 * it draws them.
 */
public class VideoCompositionFramesExtractorSyncTest {

  private static final long FRAME_US = MediaExtractor.FRAME_US;

  // A frame is due 1/90 s before its time (see VideoCompositionItemDecoder#isFrameDue).
  private static final long MAX_FRAME_EARLINESS_US = 1_000_000 / 90;

  // From a decoder slower than the drawing to one that always has frames ahead.
  private static final int[] DECODED_AHEAD = {0, 1, 2, 3, 100};

  private static final double FRAME_RATE = 30;

  /** An extractor, and the decoding of its decoders. */
  private static class Export implements AutoCloseable {
    final VideoCompositionFramesExtractorSync extractor;
    final int decodedAhead;
    final int firstCodec = MediaCodec.instances.size();
    volatile boolean waiting = true;
    final AtomicInteger drawingDecodes = new AtomicInteger(0);

    Export(VideoComposition composition, int decodedAhead) throws Exception {
      this.decodedAhead = decodedAhead;
      extractor = new VideoCompositionFramesExtractorSync(composition);
      Looper.idleTask = this::decode;
      extractor.start();
    }

    private boolean decode() {
      if (!waiting && drawingDecodes.get() <= 0) {
        return false;
      }
      boolean decoded = false;
      for (int i = firstCodec; i < MediaCodec.instances.size(); i++) {
        decoded |= MediaCodec.instances.get(i).decodeOne();
      }
      if (!waiting && (!decoded || drawingDecodes.decrementAndGet() < 0)) {
        drawingDecodes.set(0);
      }
      return decoded;
    }

    /** The frames of a time, then drawn: the presentation time of each item's, by item id. */
    Map<String, VideoFrame> framesAt(double time) throws Exception {
      waiting = true;
      Map<String, VideoFrame> frames = extractor.decodeCompositionFrames(time);
      waiting = false;
      drawingDecodes.set(decodedAhead);
      while (drawingDecodes.get() > 0) {
        Thread.onSpinWait();
      }
      return frames;
    }

    @Override
    public void close() {
      Looper.idleTask = () -> false;
      extractor.release();
    }
  }

  private static VideoComposition.Item loopingItem(
    double compositionStartTime, double startTime, double duration, double loopPeriod,
    double loopDuration) throws Exception {
    VideoComposition.Item item = new VideoComposition.Item(
      "loop", "/video.mp4", compositionStartTime, startTime, duration);
    // Set by the JNI code, from the item in JS (see VideoComposition.cpp).
    for (Object[] field : new Object[][] {
      {"loopPeriod", loopPeriod}, {"loopDuration", loopDuration}}) {
      java.lang.reflect.Field itemField =
        VideoComposition.Item.class.getDeclaredField((String) field[0]);
      itemField.setAccessible(true);
      itemField.setDouble(item, (double) field[1]);
    }
    return item;
  }

  /**
   * The frame of an item at a time of the composition: the last one due since the start of its
   * passage, the first one of the passage at its start, the last one once it is over.
   */
  private static long frameAt(VideoComposition.Item item, double time) {
    double itemTime = Math.max(0, time - item.getCompositionStartTime());
    double passage = item.getDuration();
    if (item.loops()) {
      // The time of a cycle's start, computed, may be just before it.
      itemTime -= Math.floor(itemTime / item.getLoopPeriod() + 1e-6) * item.getLoopPeriod();
      passage = item.getLoopDuration();
    }
    long startUs = Math.round(item.getStartTime() * 1e6);
    long firstUs = (startUs + FRAME_US - 1) / FRAME_US * FRAME_US;
    long lastUs = (startUs + Math.round(passage * 1e6)) / FRAME_US * FRAME_US;
    long timeUs = startUs + Math.round(itemTime * 1e6);
    long dueUs = (timeUs + MAX_FRAME_EARLINESS_US - 1) / FRAME_US * FRAME_US;
    return Math.max(firstUs, Math.min(lastUs, dueUs));
  }

  private static int checks = 0;

  private static final List<String> failures = new ArrayList<>();

  /** Checks the frames of a composition's items live at each time. */
  private static void checkFrames(
    String name, VideoComposition composition, int decodedAhead, double... times)
    throws Exception {
    List<String> wrong = new ArrayList<>();
    try (Export export = new Export(composition, decodedAhead)) {
      for (double time : times) {
        Map<String, VideoFrame> frames = export.framesAt(time);
        for (VideoComposition.Item item : composition.getItems()) {
          boolean onScreen = time >= item.getCompositionStartTime()
            && time < item.getCompositionStartTime() + item.getDuration();
          if (!onScreen) {
            continue;
          }
          VideoFrame frame = frames.get(item.getId());
          long expectedUs = frameAt(item, time);
          long frameUs = frame == null ? -1 : TimeHelpers.nsecToUs(frame.getTimestampNs());
          if (frameUs != expectedUs) {
            wrong.add("frame " + frameUs + " of " + item.getId() + " at " + time + ", expected "
              + expectedUs);
          }
        }
      }
    }
    checks++;
    if (!wrong.isEmpty()) {
      String failure = name + ", " + decodedAhead + " frames decoded while drawing: "
        + wrong.size() + " wrong, e.g. " + wrong.get(0);
      failures.add(failure);
      System.out.println("  FAIL " + failure);
    }
  }

  /** Checks every frame of an export. */
  private static void checkExport(String name, VideoComposition composition, int decodedAhead)
    throws Exception {
    double[] times = new double[(int) Math.round(composition.getDuration() * FRAME_RATE)];
    for (int i = 0; i < times.length; i++) {
      times[i] = i / FRAME_RATE;
    }
    checkFrames("export of " + name, composition, decodedAhead, times);
  }

  private static VideoComposition composition(double duration, VideoComposition.Item... items) {
    return new VideoComposition(duration, List.of(items));
  }

  public static void main(String[] args) throws Exception {
    // From a time of the file off its frames and its sync samples.
    double startTime = 2.42;
    for (int decodedAhead : DECODED_AHEAD) {
      checkExport("an item",
        composition(4, new VideoComposition.Item("item", "/video.mp4", 0, startTime, 4)),
        decodedAhead);
      checkExport("a looping item",
        composition(8, loopingItem(0, startTime, 8, 2, 1.5)), decodedAhead);
      checkExport("a looping item without a pause between its cycles",
        composition(8, loopingItem(0, startTime, 8, 2, 2)), decodedAhead);
      checkExport("a looping item whose cycles don't start on a frame",
        composition(10, loopingItem(0, startTime, 10, 5.0 / 3, 1.25)), decodedAhead);
      checkExport("a looping item starting after its first period",
        composition(12, loopingItem(5, startTime, 7, 3, 1)), decodedAhead);
      checkExport("two looping items half a period apart", composition(10,
        loopingItem(0, startTime, 10, 3, 2),
        new VideoComposition.Item("item", "/video.mp4", 1.5, 0, 8)), decodedAhead);

      // Stills: opened between two cycles, further in the same pause, in other cycles, then back.
      VideoComposition stills = composition(20, loopingItem(0, startTime, 20, 3, 2));
      checkFrames("stills of a looping item", stills, decodedAhead,
        5.5, 5.8, 6, 7.1, 11.9, 12, 18.5, 1.2, 2.5);
      checkFrames("a still of a looping item in a cycle", stills, decodedAhead, 10);
    }

    // Another thread asks for the next frames while messages of the previous ones are queued.
    Looper.pauseNs = 100_000;
    VideoComposition.Item[] clips = new VideoComposition.Item[5];
    for (int i = 0; i < clips.length; i++) {
      clips[i] = new VideoComposition.Item("clip" + i, "/video.mp4", i * 2, startTime, 2);
    }
    for (int decodedAhead : DECODED_AHEAD) {
      checkExport("a sequence of clips", composition(10, clips), decodedAhead);
    }
    Looper.pauseNs = 0;

    checks++;
    if (!MediaCodec.errors.isEmpty()) {
      failures.add("the decoders used as MediaCodec does not allow: " + MediaCodec.errors.get(0));
      System.out.println("  FAIL " + failures.get(failures.size() - 1));
    }
    if (!failures.isEmpty()) {
      System.out.println(failures.size() + " of " + checks + " checks failed");
      System.exit(1);
    }
    System.out.println(checks + " checks passed");
    System.exit(0);
  }
}
