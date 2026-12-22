package android.os;

public class HandlerThread extends Thread {
  private final Looper looper = new Looper();

  public HandlerThread(String name) {
    super(name);
    setDaemon(true);
  }

  @Override
  public void run() {
    try {
      looper.loop();
    } catch (InterruptedException e) {
      // Stopped.
    }
  }

  public Looper getLooper() {
    return looper;
  }

  public boolean quitSafely() {
    looper.quitSafely();
    return true;
  }

  public boolean quit() {
    return quitSafely();
  }
}
