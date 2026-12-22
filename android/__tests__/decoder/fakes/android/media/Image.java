package android.media;

import android.graphics.Rect;
import android.hardware.HardwareBuffer;
import android.hardware.SyncFence;

public class Image implements AutoCloseable {
  private final long timestampNs;

  Image(long timestampNs) {
    this.timestampNs = timestampNs;
  }

  public long getTimestamp() {
    return timestampNs;
  }

  public HardwareBuffer getHardwareBuffer() {
    return new HardwareBuffer();
  }

  public Rect getCropRect() {
    return new Rect(0, 0, 1920, 1080);
  }

  public SyncFence getFence() throws java.io.IOException {
    return new SyncFence();
  }

  @Override
  public void close() {}
}
