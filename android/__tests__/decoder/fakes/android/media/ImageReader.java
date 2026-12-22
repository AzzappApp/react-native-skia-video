package android.media;

import android.os.Handler;
import android.os.Looper;
import android.view.Surface;

import java.util.ArrayDeque;

/**
 * Queues an image per frame rendered to its surface, reported by a message to the looper, as on a
 * device: after the messages already queued.
 */
public class ImageReader {
  public interface OnImageAvailableListener {
    void onImageAvailable(ImageReader reader);
  }

  private final Surface surface = new Surface();
  private final ArrayDeque<Image> images = new ArrayDeque<>();

  public static ImageReader newInstance(int width, int height, int format, int maxImages) {
    return new ImageReader();
  }

  public static ImageReader newInstance(
    int width, int height, int format, int maxImages, long usage) {
    return new ImageReader();
  }

  public void setOnImageAvailableListener(OnImageAvailableListener listener, Handler handler) {
    Handler listenerHandler = handler != null ? handler : new Handler(Looper.myLooper());
    surface.consumer = timeUs -> {
      images.add(new Image(timeUs * 1000));
      listenerHandler.post(() -> listener.onImageAvailable(this));
    };
  }

  public Surface getSurface() {
    return surface;
  }

  public Image acquireLatestImage() {
    Image latest = images.pollLast();
    images.clear();
    return latest;
  }

  public void discardFreeBuffers() {}

  public void close() {}
}
