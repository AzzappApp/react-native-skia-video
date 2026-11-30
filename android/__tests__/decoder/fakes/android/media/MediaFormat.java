package android.media;

import java.util.HashMap;

public class MediaFormat {
  public static final String KEY_MIME = "mime";
  public static final String KEY_WIDTH = "width";
  public static final String KEY_HEIGHT = "height";
  public static final String KEY_ROTATION = "rotation-degrees";
  public static final String KEY_PRIORITY = "priority";
  public static final String KEY_OPERATING_RATE = "operating-rate";

  private final HashMap<String, Object> values = new HashMap<>();

  public MediaFormat() {}

  public MediaFormat(MediaFormat other) {
    values.putAll(other.values);
  }

  public String getString(String key) {
    return (String) values.get(key);
  }

  public int getInteger(String key) {
    return (Integer) values.get(key);
  }

  public boolean containsKey(String key) {
    return values.containsKey(key);
  }

  public void setInteger(String key, int value) {
    values.put(key, value);
  }

  public void setString(String key, String value) {
    values.put(key, value);
  }
}
