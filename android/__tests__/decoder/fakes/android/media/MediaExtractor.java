package android.media;

import java.nio.ByteBuffer;

/**
 * A video of FRAMES frames, FRAME_US apart, with a sync sample every GOP frames, and no B-frames:
 * its samples come in presentation order.
 */
public class MediaExtractor {
  public static final int SEEK_TO_PREVIOUS_SYNC = 0;
  public static final int SEEK_TO_NEXT_SYNC = 1;
  public static final int SEEK_TO_CLOSEST_SYNC = 2;
  public static final int SAMPLE_FLAG_SYNC = 1;

  public static final long FRAME_US = 33_333;
  public static final int FRAMES = 300;
  public static final int GOP = 30;

  /** The times a file was opened, by any extractor. */
  public static int opened = 0;

  private int index = 0;

  public void setDataSource(String path) throws java.io.IOException {
    opened++;
  }

  public int getTrackCount() {
    return 1;
  }

  public MediaFormat getTrackFormat(int track) {
    MediaFormat format = new MediaFormat();
    format.setString(MediaFormat.KEY_MIME, "video/avc");
    format.setInteger(MediaFormat.KEY_WIDTH, 1920);
    format.setInteger(MediaFormat.KEY_HEIGHT, 1080);
    return format;
  }

  public void selectTrack(int track) {
    if (track < 0) {
      throw new IllegalArgumentException("No track");
    }
  }

  public void seekTo(long timeUs, int mode) {
    if (mode != SEEK_TO_PREVIOUS_SYNC) {
      throw new UnsupportedOperationException("Only SEEK_TO_PREVIOUS_SYNC");
    }
    int frame = (int) Math.max(0, Math.min(FRAMES - 1, timeUs / FRAME_US));
    index = frame - frame % GOP;
  }

  public long getSampleTime() {
    return index < FRAMES ? index * FRAME_US : -1;
  }

  public int getSampleFlags() {
    return index < FRAMES && index % GOP == 0 ? SAMPLE_FLAG_SYNC : 0;
  }

  public int readSampleData(ByteBuffer buffer, int offset) {
    return index < FRAMES ? 100 : -1;
  }

  public boolean advance() {
    if (index < FRAMES) {
      index++;
    }
    return index < FRAMES;
  }

  public void release() {}
}
