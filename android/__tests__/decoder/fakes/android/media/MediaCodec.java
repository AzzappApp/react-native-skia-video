package android.media;

import java.nio.ByteBuffer;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;

/**
 * A decoder driven by the test (see decodeOne): it decodes the samples queued to it in turn into
 * OUTPUT_BUFFERS output buffers, and records the frames rendered to its surface. A buffer index
 * used out of turn is recorded in `errors`, as the decoder under test swallows the exceptions of
 * the codec.
 */
public final class MediaCodec {
  public static final int BUFFER_FLAG_END_OF_STREAM = 4;
  public static final int OUTPUT_BUFFERS = 6;
  public static final int INPUT_BUFFERS = 4;

  /** The decoders created, in turn. */
  public static final List<MediaCodec> instances = new ArrayList<>();

  /** The misuses of every decoder: buffers released twice, calls after the release... */
  public static final List<String> errors = new ArrayList<>();

  public abstract static class Callback {
    public abstract void onInputBufferAvailable(MediaCodec codec, int index);

    public abstract void onOutputBufferAvailable(MediaCodec codec, int index, BufferInfo info);

    public abstract void onError(MediaCodec codec, CodecException error);

    public abstract void onOutputFormatChanged(MediaCodec codec, MediaFormat format);
  }

  public static final class BufferInfo {
    public int offset;
    public int size;
    public int flags;
    public long presentationTimeUs;
  }

  public static class CodecException extends IllegalStateException {
    public String getDiagnosticInfo() {
      return "";
    }

    public int getErrorCode() {
      return 0;
    }

    public boolean isTransient() {
      return false;
    }
  }

  /** The presentation times of the frames rendered to the surface, in turn. */
  public final List<Long> rendered = new ArrayList<>();

  public int flushes = 0;

  private Callback callback;
  private android.view.Surface surface;
  private boolean started;
  private boolean released;
  private final ArrayDeque<Integer> inputOffers = new ArrayDeque<>();
  private final ArrayDeque<long[]> queuedInputs = new ArrayDeque<>();
  private final boolean[] inputDequeued = new boolean[INPUT_BUFFERS];
  private final boolean[] outputDequeued = new boolean[OUTPUT_BUFFERS];
  private final long[] outputTimes = new long[OUTPUT_BUFFERS];

  public static MediaCodec createDecoderByType(String mime) {
    MediaCodec codec = new MediaCodec();
    instances.add(codec);
    return codec;
  }

  public static MediaCodec createByCodecName(String name) {
    return createDecoderByType(name);
  }

  public MediaCodecInfo getCodecInfo() {
    return new MediaCodecInfo();
  }

  public void setCallback(Callback callback, android.os.Handler handler) {
    this.callback = callback;
  }

  public void configure(
    MediaFormat format, android.view.Surface surface, MediaCrypto crypto, int flags) {
    this.surface = surface;
  }

  public void start() {
    check();
    started = true;
    inputOffers.clear();
    for (int i = 0; i < INPUT_BUFFERS; i++) {
      inputDequeued[i] = false;
      inputOffers.add(i);
    }
  }

  public void flush() {
    check();
    flushes++;
    started = false;
    queuedInputs.clear();
    inputOffers.clear();
    for (int i = 0; i < OUTPUT_BUFFERS; i++) {
      outputDequeued[i] = false;
    }
  }

  public void release() {
    released = true;
  }

  public ByteBuffer getInputBuffer(int index) {
    return ByteBuffer.allocate(16);
  }

  public ByteBuffer getOutputBuffer(int index) {
    return ByteBuffer.allocate(128);
  }

  public void queueInputBuffer(int index, int offset, int size, long timeUs, int flags) {
    check();
    if (!inputDequeued[index]) {
      fail("Input buffer " + index + " queued but not dequeued");
    }
    inputDequeued[index] = false;
    queuedInputs.add(new long[] {timeUs, flags, index});
  }

  public void releaseOutputBuffer(int index, boolean render) {
    check();
    if (!outputDequeued[index]) {
      fail("Output buffer " + index + " released but not dequeued");
    }
    outputDequeued[index] = false;
    if (render) {
      rendered.add(outputTimes[index]);
      surface.consumer.accept(outputTimes[index]);
    }
  }

  /**
   * Hands out the free input buffers, then decodes the next sample queued: false if there is none,
   * or no free output buffer (the decoder waits for the frames it holds to be released).
   */
  public boolean decodeOne() {
    if (!started || released) {
      return false;
    }
    while (!inputOffers.isEmpty()) {
      int index = inputOffers.poll();
      inputDequeued[index] = true;
      callback.onInputBufferAvailable(this, index);
    }
    if (queuedInputs.isEmpty()) {
      return false;
    }
    int output = -1;
    for (int i = 0; i < OUTPUT_BUFFERS && output < 0; i++) {
      if (!outputDequeued[i]) {
        output = i;
      }
    }
    if (output < 0) {
      return false;
    }
    long[] input = queuedInputs.poll();
    inputOffers.add((int) input[2]);
    BufferInfo info = new BufferInfo();
    info.presentationTimeUs = input[0];
    boolean endOfStream = (input[1] & BUFFER_FLAG_END_OF_STREAM) != 0;
    info.flags = endOfStream ? BUFFER_FLAG_END_OF_STREAM : 0;
    info.size = endOfStream ? 0 : 100;
    outputDequeued[output] = true;
    outputTimes[output] = input[0];
    callback.onOutputBufferAvailable(this, output, info);
    return true;
  }

  private void check() {
    if (released) {
      fail("Decoder used after its release");
    }
  }

  private static void fail(String error) {
    errors.add(error);
    throw new IllegalStateException(error);
  }
}
