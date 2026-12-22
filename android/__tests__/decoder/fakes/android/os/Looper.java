package android.os;

import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.LockSupport;
import java.util.function.BooleanSupplier;

/** The message queue of a thread: its messages run in turn. */
public final class Looper {
  /**
   * Run on the looper's thread while no message is queued, until it returns false: the decoders
   * decode there (see MediaCodec#decodeOne).
   */
  public static volatile BooleanSupplier idleTask = () -> false;

  /** How long the looper pauses between two messages: another thread runs meanwhile. */
  public static volatile long pauseNs = 0;

  private static final ThreadLocal<Looper> CURRENT = new ThreadLocal<>();

  private final LinkedBlockingQueue<Runnable> messages = new LinkedBlockingQueue<>();
  private volatile boolean quitting = false;

  public static Looper myLooper() {
    return CURRENT.get();
  }

  void post(Runnable message) {
    messages.add(message);
  }

  void quitSafely() {
    quitting = true;
  }

  void loop() throws InterruptedException {
    CURRENT.set(this);
    while (true) {
      Runnable message = messages.poll();
      if (message == null && !quitting && !idleTask.getAsBoolean()) {
        message = messages.poll(1, TimeUnit.MILLISECONDS);
      }
      if (message != null) {
        message.run();
        if (pauseNs > 0) {
          LockSupport.parkNanos(pauseNs);
        }
      } else if (quitting && messages.isEmpty()) {
        return;
      }
    }
  }
}
