package android.hardware;

public final class SyncFence implements AutoCloseable {
  public boolean isValid() {
    return false;
  }

  public boolean await(java.time.Duration timeout) {
    return true;
  }

  @Override
  public void close() {}
}
