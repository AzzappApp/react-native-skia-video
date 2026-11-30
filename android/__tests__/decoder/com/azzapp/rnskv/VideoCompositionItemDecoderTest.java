package com.azzapp.rnskv;

import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.view.Surface;

import java.util.ArrayList;
import java.util.List;
import java.util.Random;

/**
 * Tests the seeks of {@link VideoCompositionItemDecoder}, without a device: the decoder is compiled
 * against fakes of the Android classes it uses (see fakes/ and run.sh), a decoder decoding a frame
 * at a time as the test asks, and a 10 s, 30 fps video with a sync sample every second.
 *
 * A player is played at display refreshes: at each one, the decoder decodes a number of frames
 * (its speed), then the frames of the position are rendered. The frames the decoder renders to its
 * surface are the frames shown. Each scenario runs at decoding speeds from half a frame to 8 frames
 * a refresh (15 to 480 fps at 60 Hz): slower and faster than the seeks.
 */
public class VideoCompositionItemDecoderTest {

  private static final long FRAME_US = MediaExtractor.FRAME_US;

  private static final long LAST_FRAME_US = (MediaExtractor.FRAMES - 1) * FRAME_US;

  private static final long REFRESH_US = 16_667;

  // A frame is due 1/90 s before its time (see VideoCompositionItemDecoder#isFrameDue).
  private static final long MAX_FRAME_EARLINESS_US = 1_000_000 / 90;

  private static final double[] DECODING_SPEEDS = {0.5, 1, 2, 4, 8};

  /**
   * The frame shown at a time: the last one due then, less than 1/90 s after it at the latest.
   */
  private static long frameAt(long timeUs) {
    long frame = (timeUs + MAX_FRAME_EARLINESS_US - 1) / FRAME_US;
    return Math.max(0, Math.min(LAST_FRAME_US, frame * FRAME_US));
  }

  /**
   * A decoder of a single item, rendering the frames of its position at each display refresh.
   */
  private static class Player {
    final VideoCompositionItemDecoder decoder;
    final MediaCodec codec;
    // The frames decoded a refresh.
    final double speed;
    double decodingCredit = 0;
    long positionUs;
    long targetUs;
    // The frame shown last.
    long shownUs = Long.MIN_VALUE;
    int renderedFrames = 0;
    int refreshes = 0;
    int backwardJumps = 0;
    final List<String> violations = new ArrayList<>();

    Player(double speed, long startUs) throws Exception {
      VideoComposition.Item item = new VideoComposition.Item("item", "/video.mp4", 0, 0, 10);
      decoder = new VideoCompositionItemDecoder(item, false);
      decoder.prepare();
      decoder.setSurface(new Surface());
      decoder.open(startUs, null);
      decoder.start();
      codec = MediaCodec.instances.get(MediaCodec.instances.size() - 1);
      this.speed = speed;
      positionUs = startUs;
      targetUs = startUs;
    }

    void seek(long timeUs) {
      decoder.seekTo(timeUs);
      positionUs = timeUs;
      targetUs = timeUs;
    }

    /**
     * A display refresh: the decoder decodes, then the frames of the position are rendered.
     * Paused, a frame shown must be the target's, or one between the frame shown and the target.
     */
    void refresh(boolean playing) {
      refreshes++;
      decodingCredit += speed;
      while (decodingCredit >= 1) {
        if (!codec.decodeOne()) {
          decodingCredit = Math.min(decodingCredit, speed);
          break;
        }
        decodingCredit -= 1;
      }
      if (playing) {
        positionUs += REFRESH_US;
      }
      decoder.render(positionUs);
      for (int i = renderedFrames; i < codec.rendered.size(); i++) {
        long frameUs = codec.rendered.get(i);
        if (frameUs < shownUs) {
          backwardJumps++;
        }
        if (!playing) {
          boolean target = frameUs == frameAt(targetUs);
          boolean towardTarget = frameUs > shownUs && frameUs < targetUs;
          if (!target && !towardTarget) {
            violations.add("refresh " + refreshes + ": frame " + frameUs + " shown after "
              + shownUs + ", for the target " + targetUs);
          }
        }
        shownUs = frameUs;
      }
      renderedFrames = codec.rendered.size();
    }

    void settle(boolean playing) {
      for (int i = 0; i < 120; i++) {
        refresh(playing);
      }
    }
  }

  private static int checks = 0;

  private static final List<String> failures = new ArrayList<>();

  private static void check(String name, boolean passed, String details) {
    checks++;
    if (!passed) {
      failures.add(name + ": " + details);
      System.out.println("  FAIL " + name + ": " + details);
    }
  }

  private static String describe(List<String> violations) {
    return violations.isEmpty() ? "" : violations.size() + ", e.g. " + violations.get(0);
  }

  /**
   * Seeks every `refreshesPerSeek` refreshes, by `stepUs` (15 seeks a second at 4): a slider
   * dragged at a steady pace.
   */
  private static void scrub(double speed, long startUs, long stepUs, int seeks, int refreshesPerSeek)
    throws Exception {
    String name = (stepUs > 0 ? "forward" : "backward") + " scrub by " + stepUs / 1000
      + " ms, speed " + speed;
    Player player = new Player(speed, startUs);
    player.settle(false);
    long timeUs = startUs;
    for (int i = 0; i < seeks; i++) {
      timeUs = Math.max(0, Math.min(LAST_FRAME_US, timeUs + stepUs));
      player.seek(timeUs);
      for (int k = 0; k < refreshesPerSeek; k++) {
        player.refresh(false);
      }
    }
    player.settle(false);
    check(name + ": settles on the target's frame", player.shownUs == frameAt(timeUs),
      "shown " + player.shownUs + ", expected " + frameAt(timeUs));
    check(name + ": only the target's frame, or frames toward it",
      player.violations.isEmpty(), describe(player.violations));
    if (stepUs > 0) {
      check(name + ": never goes back", player.backwardJumps == 0,
        player.backwardJumps + " backward jumps");
    }
  }

  /** Seeks around at random, a few refreshes apart, sometimes long enough to settle. */
  private static void randomSeeks(double speed, long seed) throws Exception {
    String name = "random seeks " + seed + ", speed " + speed;
    Random random = new Random(seed);
    Player player = new Player(speed, 0);
    player.settle(false);
    long timeUs = 0;
    for (int i = 0; i < 200; i++) {
      timeUs = random.nextBoolean()
        ? Math.max(0, Math.min(LAST_FRAME_US, timeUs + (long) (random.nextGaussian() * 300_000)))
        : (long) (random.nextDouble() * LAST_FRAME_US);
      player.seek(timeUs);
      int refreshes = 1 + random.nextInt(8);
      for (int k = 0; k < refreshes; k++) {
        player.refresh(false);
      }
      if (random.nextInt(10) == 0) {
        player.settle(false);
        if (player.shownUs != frameAt(timeUs)) {
          player.violations.add("settled on " + player.shownUs + " for the target " + timeUs);
        }
      }
    }
    player.settle(false);
    check(name + ": settles on the target's frame", player.shownUs == frameAt(timeUs),
      "shown " + player.shownUs + ", expected " + frameAt(timeUs));
    check(name + ": only the targets' frames, or frames toward them",
      player.violations.isEmpty(), describe(player.violations));
  }

  /** Seeks back and forward while playing: no frame before a seek's target, then in step. */
  private static void seeksWhilePlaying(double speed) throws Exception {
    String name = "seeks while playing, speed " + speed;
    Player player = new Player(speed, 0);
    player.settle(true);
    long[] seeks = {1_500_000, 4_200_000, 3_100_000, 3_150_000, 6_000_000};
    for (long seekUs : seeks) {
      int shownBefore = player.codec.rendered.size();
      player.seek(seekUs);
      for (int i = 0; i < 60; i++) {
        player.refresh(true);
      }
      List<Long> shown = player.codec.rendered.subList(shownBefore, player.codec.rendered.size());
      boolean beforeTarget = shown.stream().anyMatch(frameUs -> frameUs < frameAt(seekUs));
      check(name + ": no frame before the target " + seekUs, !beforeTarget, "shown " + shown);
      check(name + ": plays in step after the seek to " + seekUs,
        Math.abs(player.shownUs - frameAt(player.positionUs)) <= 2 * FRAME_US,
        "shown " + player.shownUs + " at " + player.positionUs);
    }
  }

  /** Seeks again to the frame shown, as at the end of a drag: no flush, nothing rendered. */
  private static void seekAgain(double speed) throws Exception {
    String name = "seek again to the frame shown, speed " + speed;
    Player player = new Player(speed, 0);
    player.settle(false);
    // At 3.21 s, frame 96 (3.2 s); 5 ms before frame 100, frame 100, due early (see isFrameDue).
    for (long targetUs : new long[] {3_210_000, 100 * FRAME_US - 5_000}) {
      player.seek(targetUs);
      player.settle(false);
      int flushes = player.codec.flushes;
      int rendered = player.codec.rendered.size();
      player.seek(targetUs);
      player.settle(false);
      check(name + " at " + targetUs + ": no flush", player.codec.flushes == flushes,
        (player.codec.flushes - flushes) + " flushes");
      check(name + " at " + targetUs + ": nothing rendered", player.codec.rendered.size() == rendered,
        (player.codec.rendered.size() - rendered) + " frames rendered");
      check(name + " at " + targetUs + ": still the target's frame",
        player.shownUs == frameAt(targetUs), "shown " + player.shownUs);
    }
    // A step forward, to the next frame: decoded ahead already.
    int flushes = player.codec.flushes;
    long nextUs = player.targetUs + 40_000;
    player.seek(nextUs);
    player.settle(false);
    check(name + ": a step forward, no flush", player.codec.flushes == flushes,
      (player.codec.flushes - flushes) + " flushes");
    check(name + ": a step forward, the next frame", player.shownUs == frameAt(nextUs),
      "shown " + player.shownUs + ", expected " + frameAt(nextUs));
  }

  /** The same seek twice before it is reached: not scrubbing, the target's frame only. */
  private static void sameSeekTwice(double speed) throws Exception {
    String name = "the same seek twice, speed " + speed;
    Player player = new Player(speed, 0);
    player.settle(false);
    player.seek(1_000_000);
    player.settle(false);
    int rendered = player.codec.rendered.size();
    player.seek(3_900_000);
    player.refresh(false);
    player.seek(3_900_000);
    player.settle(false);
    List<Long> shown = player.codec.rendered.subList(rendered, player.codec.rendered.size());
    check(name + ": only the target's frame", shown.size() == 1
      && shown.get(0) == frameAt(3_900_000), "shown " + shown);
  }

  /** A decoder opened in the middle of its item: a frame decoded meanwhile, then the target's. */
  private static void openInTheMiddle(double speed) throws Exception {
    String name = "opened at 4.5 s, speed " + speed;
    int opened = MediaExtractor.opened;
    Player player = new Player(speed, 4_500_000);
    player.settle(false);
    List<Long> shown = player.codec.rendered;
    long syncUs = 4 * MediaExtractor.GOP * FRAME_US;
    check(name + ": a frame decoded meanwhile, then the target's", shown.size() == 2
        && shown.get(0) >= syncUs && shown.get(0) < frameAt(4_500_000)
        && shown.get(1) == frameAt(4_500_000), "shown " + shown);
    check(name + ": the file opened twice (decoding, sync samples)",
      MediaExtractor.opened - opened == 2, (MediaExtractor.opened - opened) + " times");
  }

  public static void main(String[] args) throws Exception {
    for (double speed : DECODING_SPEEDS) {
      scrub(speed, 2_000_000, 50_000, 60, 4);
      scrub(speed, 2_000_000, 150_000, 40, 4);
      scrub(speed, 8_000_000, -50_000, 60, 4);
      scrub(speed, 8_000_000, -150_000, 40, 4);
      randomSeeks(speed, 1);
      randomSeeks(speed, 2);
      if (speed >= 1) {
        seeksWhilePlaying(speed);
      }
      seekAgain(speed);
      sameSeekTwice(speed);
      openInTheMiddle(speed);
    }
    check("the decoders used as MediaCodec allows", MediaCodec.errors.isEmpty(),
      MediaCodec.errors.size() + ", e.g. " + MediaCodec.errors);
    if (!failures.isEmpty()) {
      System.out.println(failures.size() + " of " + checks + " checks failed");
      System.exit(1);
    }
    System.out.println(checks + " checks passed");
  }
}
