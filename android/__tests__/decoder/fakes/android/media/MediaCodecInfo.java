package android.media;

/** Capabilities that support every size. */
public class MediaCodecInfo {
  public static class VideoCapabilities {
    public boolean isSizeSupported(int width, int height) {
      return true;
    }
  }

  public static class CodecCapabilities {
    public VideoCapabilities getVideoCapabilities() {
      return null;
    }
  }

  public CodecCapabilities getCapabilitiesForType(String mime) {
    return new CodecCapabilities();
  }
}
