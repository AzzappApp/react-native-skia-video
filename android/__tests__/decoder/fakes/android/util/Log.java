package android.util;

public class Log {
  public static int w(String tag, String message, Throwable error) {
    System.err.println("W/" + tag + ": " + message + " " + error);
    return 0;
  }

  public static int w(String tag, String message) {
    System.err.println("W/" + tag + ": " + message);
    return 0;
  }
}
