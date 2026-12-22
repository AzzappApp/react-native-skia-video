package com.azzapp.rnskv;

import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.os.Build;
import android.os.Handler;
import android.util.Log;
import android.view.Surface;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.List;
import java.util.Stack;

/**
 * A class that decodes a video item from a video composition asynchronously.
 *
 * The decoder is only created while the item is live (see {@link #open} and {@link #close}): a
 * composition keeps the decoders, and their buffers, of the items around its current time.
 */
public class VideoCompositionItemDecoder extends MediaCodec.Callback {

  private final VideoComposition.Item item;

  private MediaExtractor extractor;

  private MediaCodec codec;

  private MediaFormat format;

  private String mime;

  private boolean inputEOS = false;

  private boolean hasRenderedFrame = false;

  /**
   * The time of the item the decoder was positioned at (see {@link #seekExtractor}), in the
   * presentation times of its frames.
   */
  private long seekTargetUs = 0;

  /**
   * Whether the decoder is still decoding the frames before the seek target, from the sync sample
   * before it: they are not shown (see {@link #render}), the frame shown stays until the target's
   * is decoded. They were: after each seek, the sync sample was shown first, then the frames up to
   * the target. Seeking on each move of a slider, the preview went back and forth between them.
   */
  private boolean catchingUp = false;

  /**
   * Whether the seek was made before the previous one reached its target, scrubbing faster than
   * the decoder decodes: the frames before the target are then shown as they are decoded, as long
   * as they are ahead of the frame shown (see {@link #render}). Otherwise, the preview stayed still
   * until the scrubbing stopped.
   */
  private boolean scrubbing = false;

  /**
   * The presentation time of the last frame rendered since the decoder was opened.
   */
  private long lastRenderedTimeUs = Long.MIN_VALUE;

  /**
   * The earliest time of the item whose frame the decoder still has, on screen, pending or to
   * decode (see {@link #hasFramesFrom}): the sync sample it decodes from, until it releases a frame.
   * The frame rendered last then, or the earliest pending frame if frames after it were dropped.
   */
  private long availableFromUs = Long.MAX_VALUE;

  /**
   * The presentation time of the last sync sample queued to the decoder since the extractor was
   * positioned.
   */
  private long lastQueuedSyncTimeUs = Long.MIN_VALUE;

  /**
   * Finds the sync sample before a seek target (see {@link #seekTo}) without moving the extractor
   * the decoder reads: opened with a preview's decoder (see {@link #open}), not to read the file on
   * the first seek, and closed with it. Accessed under its own lock, not to hold the decoder's while
   * it reads the file.
   */
  @Nullable
  private MediaExtractor syncExtractor;

  private final Object syncExtractorLock = new Object();

  // Under syncExtractorLock: whether the decoder was released, or the extractor could not be
  // opened (tried again when the decoder is opened again; meanwhile, the seeks flush the
  // decoder).
  private boolean syncExtractorReleased = false;
  private boolean syncExtractorFailed = false;

  // The presentation time of the last frame consumed (rendered or dropped), until the decoder is
  // positioned again (see seekExtractor): the interval to the next frame bounds how early that one
  // is due (see isFrameDue).
  @Nullable
  private Long lastFrameTimeUs = null;

  private boolean itemEndReached = false;

  /**
   * The presentation time of the last frame decoded since the decoder was positioned, rendered or
   * not (see {@link #isDecodedUpTo}).
   */
  private long lastDecodedTimeUs = Long.MIN_VALUE;

  private int videoWidth;

  private int videoHeight;

  private int rotation;

  private boolean prepared = false;

  private boolean started = false;

  // Whether open() is creating the decoder, outside of the lock.
  private boolean opening = false;

  private boolean released = false;

  /**
   * Counts the openings and closings of the decoder: odd while it is open. A decoder renders into
   * buffers of its own, allocated once it is created: once it is closed, or opened again, the
   * buffers of the frames it rendered are never rendered into again (see
   * {@link VideoFrame#isDecoderReleased}). Written under the lock, read without it.
   */
  private volatile int generation = 0;

  private Surface surface;

  /**
   * Composition time (µs) at which the decoder's current cycle begins: the
   * item's start for a plain item, {@code compositionStartTime + k * loopPeriod}
   * for a looping one. Source position = startTime + (compositionTime - cycleStart).
   */
  private long cycleStartUs = 0;

  /**
   * How long before the start of a cycle a position is in it already: a period is rounded to the
   * microsecond, and the difference adds up over the cycles. Without it, the position of a cycle's
   * first frame could be in the previous one.
   */
  private static final long CYCLE_TOLERANCE_US = 1_000;

  /**
   * Last composition time rendered (-1: none since the last seek): a clock
   * that jumps back — the composition wrapped — is detected against it,
   * never against cycleStartUs, which may already sit on the next cycle.
   */
  private long lastRenderTimeUs = -1;

  private final Stack<Frame> freeFrames = new Stack<>();

  private final List<Frame> pendingFrames = new ArrayList<>();

  private OnErrorListener onErrorListener;

  private OnEndReachedListener onEndReachedListener;

  private OnFrameAvailableListener onFrameAvailableListener;

  private static final String TAG = "VideoCompositionItemDecoder";

  /**
   * The operating rate of an export's decoders (see {@link #getExportFormat}): above what any
   * decoder reaches, without overflowing the computations of some (Integer.MAX_VALUE does).
   */
  private static final int EXPORT_OPERATING_RATE = 1000;

  // Whether the decoder decodes for an export rather than a preview.
  private final boolean forExport;

  // Whether the codec rejected the export settings (see getExportFormat): not tried again.
  private boolean exportSettingsRejected = false;

  /**
   * Create a new VideoCompositionItemDecoder.
   *
   * @param item      the video composition item to decode
   * @param forExport whether it decodes for an export, as fast as it can, rather than in real time
   */
  public VideoCompositionItemDecoder(VideoComposition.Item item, boolean forExport) {
    this.item = item;
    this.forExport = forExport;
  }

  /**
   * Reads the format of the item. The decoder itself is created by {@link #open}.
   *
   * @throws IOException if the item cannot be read
   */
  synchronized public void prepare() throws IOException {
    // Released before it was prepared: its extractor would never be released.
    if (prepared || released) {
      return;
    }
    extractor = new MediaExtractor();
    extractor.setDataSource(item.getPath());
    int trackIndex = selectTrack(extractor);
    if (trackIndex == -1) {
      throw new RuntimeException("No video track");
    }
    format = extractor.getTrackFormat(trackIndex);
    mime = format.getString(MediaFormat.KEY_MIME);
    if (mime == null) {
      throw new IOException("Could not determine file mime type");
    }
    videoWidth = format.getInteger(MediaFormat.KEY_WIDTH);
    videoHeight = format.getInteger(MediaFormat.KEY_HEIGHT);
    extractor.selectTrack(trackIndex);
    rotation = format.containsKey(MediaFormat.KEY_ROTATION) ? format.getInteger(MediaFormat.KEY_ROTATION) : 0;
    prepared = true;
  }

  /**
   * Creates the decoder, to decode from the given position of the composition once started (see
   * {@link #start}), unless it is open.
   *
   * Creating, starting and releasing a decoder take tens of milliseconds: they are done outside of
   * the lock that {@link #render} and the decoder's callbacks take.
   *
   * @param compositionTimeUs the position in the composition timeline, in microseconds
   * @param callbackHandler   the handler the decoder's callbacks run on, or null for the looper of
   *                          the calling thread
   * @return whether the decoder was created
   * @throws IOException if the decoder cannot be created
   */
  public boolean open(long compositionTimeUs, @Nullable Handler callbackHandler)
    throws IOException {
    Surface surface;
    synchronized (this) {
      if (!prepared || released || codec != null || opening || this.surface == null) {
        return false;
      }
      opening = true;
      surface = this.surface;
    }
    MediaCodec codec;
    try {
      codec = createCodec();
      MediaFormat exportFormat = getExportFormat();
      if (exportFormat == null) {
        configure(codec, format, surface, callbackHandler);
      } else {
        try {
          configure(codec, exportFormat, surface, callbackHandler);
        } catch (RuntimeException e) {
          Log.w(TAG, "The decoder rejected the export settings, configured without them", e);
          exportSettingsRejected = true;
          codec = createCodec();
          configure(codec, format, surface, callbackHandler);
        }
      }
    } catch (IOException | RuntimeException e) {
      synchronized (this) {
        opening = false;
      }
      throw e;
    }
    // An export doesn't seek.
    if (!forExport) {
      openSyncExtractor();
    }
    synchronized (this) {
      opening = false;
      if (!released) {
        this.codec = codec;
        generation++;
        lastRenderedTimeUs = Long.MIN_VALUE;
        seekExtractor(compositionTimeUs);
        return true;
      }
    }
    // Released meanwhile.
    codec.release();
    return false;
  }

  /**
   * Starts decoding, once the decoder is open.
   */
  public void start() {
    MediaCodec codec;
    synchronized (this) {
      if (this.codec == null || started) {
        return;
      }
      codec = this.codec;
      started = true;
    }
    try {
      codec.start();
    } catch (RuntimeException e) {
      throw describeError("start", e);
    }
  }

  /**
   * An error of the decoder, with its item and, for a CodecException (which has no message), the
   * codec's own diagnostic.
   */
  private RuntimeException describeError(String action, RuntimeException e) {
    String details = e.getMessage();
    if (e instanceof MediaCodec.CodecException) {
      MediaCodec.CodecException codecException = (MediaCodec.CodecException) e;
      details = codecException.getDiagnosticInfo()
        + ", error code " + codecException.getErrorCode()
        + (codecException.isTransient() ? ", transient" : "");
    }
    return new RuntimeException(
      "Could not " + action + " the decoder of the item " + item.getId() + ": " + details, e);
  }

  /**
   * Releases the decoder, the item's format is kept: {@link #open} creates another one.
   */
  public void close() {
    MediaCodec codec;
    synchronized (this) {
      if (this.codec == null) {
        return;
      }
      // Before the release: the callbacks it leaves queued see a decoder that is no longer this
      // one.
      codec = this.codec;
      this.codec = null;
      generation++;
      started = false;
      freeFrames.addAll(pendingFrames);
      pendingFrames.clear();
    }
    codec.release();
    synchronized (syncExtractorLock) {
      syncExtractorFailed = false;
      if (syncExtractor != null) {
        syncExtractor.release();
        syncExtractor = null;
      }
    }
  }

  /**
   * @return whether the decoder is open (see {@link #open})
   */
  synchronized public boolean isOpen() {
    return codec != null;
  }

  /**
   * The format an export's decoder is configured with: decoding as fast as it can, rather than in
   * real time (KEY_PRIORITY) at the frame rate of the video (KEY_OPERATING_RATE). Configured for
   * real time, a decoder was clocked for 30 fps while the export asked for 40. Null for a preview,
   * before Android 10, or once the decoder rejected it.
   */
  @Nullable
  private MediaFormat getExportFormat() {
    // Android 10: MediaFormat's copy constructor.
    if (!forExport || exportSettingsRejected || Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      return null;
    }
    // A copy: createCodec looks a decoder up with the item's own format.
    MediaFormat exportFormat = new MediaFormat(format);
    exportFormat.setInteger(MediaFormat.KEY_PRIORITY, 1);
    exportFormat.setInteger(MediaFormat.KEY_OPERATING_RATE, EXPORT_OPERATING_RATE);
    return exportFormat;
  }

  /**
   * Configures the codec, released if it cannot be.
   */
  private void configure(
    MediaCodec codec, MediaFormat format, Surface surface, @Nullable Handler callbackHandler) {
    try {
      codec.setCallback(this, callbackHandler);
      codec.configure(format, surface, null, 0);
    } catch (RuntimeException e) {
      codec.release();
      throw describeError("configure", e);
    }
  }

  private MediaCodec createCodec() throws IOException {
    // createDecoderByType always returns the first decoder for the mime type
    // (usually the hardware one) even when it can't handle the stream, e.g. a
    // 1080x2048 portrait video on a decoder capped at 1920x1088. Only then,
    // pick one that supports the actual format: hardware decoders often
    // under-report the frame rates and levels they decode, for which
    // findDecoderForFormat would pick a (much slower) software decoder.
    MediaCodec codec = MediaCodec.createDecoderByType(mime);
    boolean sizeSupported = true;
    try {
      MediaCodecInfo.VideoCapabilities capabilities =
        codec.getCodecInfo().getCapabilitiesForType(mime).getVideoCapabilities();
      sizeSupported = capabilities == null
        || capabilities.isSizeSupported(videoWidth, videoHeight);
    } catch (IllegalArgumentException e) {
      // Unknown capabilities: keep the default decoder.
    }
    if (!sizeSupported) {
      String decoderName = new MediaCodecList(MediaCodecList.REGULAR_CODECS)
        .findDecoderForFormat(format);
      if (decoderName != null) {
        codec.release();
        codec = MediaCodec.createByCodecName(decoderName);
      }
    }
    return codec;
  }

  /**
   * Set the surface to render the video to, before the decoder is opened.
   *
   * @param surface the surface to render the video to
   */
  synchronized public void setSurface(Surface surface) {
    this.surface = surface;
  }


  public void setOnErrorListener(OnErrorListener onErrorListener) {
    this.onErrorListener = onErrorListener;
  }

  public void setOnFrameAvailableListener(OnFrameAvailableListener onFrameAvailableListener) {
    this.onFrameAvailableListener = onFrameAvailableListener;
  }

  public void setOnEndReachedListener(OnEndReachedListener onEndReachedListener) {
    this.onEndReachedListener = onEndReachedListener;
  }

  /**
   * @return the video composition item
   */
  public VideoComposition.Item getItem() {
    return item;
  }

  /**
   * @return the width of the decoded video in pixels after rotation
   */
  public int getVideoWidth() {
    return videoWidth;
  }

  /**
   * @return the height of the decoded video in pixels after rotation
   */
  public int getVideoHeight() {
    return videoHeight;
  }

  /**
   * @return the rotation of the decoded video in degrees
   */
  public int getRotation() {
    return rotation;
  }

  /**
   * @return the count of the openings and closings of the decoder, odd while it is open (see
   * {@link #generation})
   */
  public int getGeneration() {
    return generation;
  }

  @Override
  synchronized public void onInputBufferAvailable(@NonNull MediaCodec codec, int index) {
    // A callback left queued by a closed decoder.
    if (released || codec != this.codec) {
      return;
    }

    if (inputEOS || itemEndReached) {
      try {
        this.codec.queueInputBuffer(index, 0, 0, 0,
          MediaCodec.BUFFER_FLAG_END_OF_STREAM);
      } catch (Throwable e) {}
      return;
    }

    ByteBuffer inputBuffer;
    try {
      inputBuffer = this.codec.getInputBuffer(index);
    } catch (Throwable e) {
      return;
    }
    if (inputBuffer == null) {
      return;
    }

    int sampleSize = extractor.readSampleData(inputBuffer, 0);
    if (sampleSize <= 0) {
      this.codec.queueInputBuffer(index, 0, 0, 0,
        MediaCodec.BUFFER_FLAG_END_OF_STREAM);
      return;
    }
    long sampleTimeUs = extractor.getSampleTime();
    int sampleFlags = extractor.getSampleFlags();
    try {
      this.codec.queueInputBuffer(index, 0, sampleSize, sampleTimeUs, sampleFlags);
    } catch (Throwable e) {
      return;
    }
    if ((sampleFlags & MediaExtractor.SAMPLE_FLAG_SYNC) != 0) {
      lastQueuedSyncTimeUs = sampleTimeUs;
    }
    extractor.advance();
    inputEOS = extractor.getSampleTime() == -1;
  }

  @Override
  synchronized public void onOutputBufferAvailable(
    @NonNull MediaCodec codec, int index, @NonNull MediaCodec.BufferInfo info) {
    if (released || codec != this.codec) {
      return;
    }
    boolean outputEOS = (info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0;
    boolean sampleOutOfBounds =
      info.presentationTimeUs > TimeHelpers.secToUs(item.getStartTime()) + passageUs();
    boolean sampleBeforeStartTime =
      info.presentationTimeUs < TimeHelpers.secToUs(item.getStartTime());
    boolean endReached = outputEOS || sampleOutOfBounds;

    if (!itemEndReached && info.size != 0 && !sampleOutOfBounds && !sampleBeforeStartTime) {
      ByteBuffer buffer;
      try {
        buffer = this.codec.getOutputBuffer(index);
      } catch (Throwable e) {
        return;
      }
      if (buffer == null) {
        return;
      }
      buffer.position(info.offset);
      buffer.limit(info.offset + info.size);

      if (catchingUp) {
        if (info.presentationTimeUs < seekTargetUs) {
          // The frames before this one are behind it: dropped, the decoder's output buffers are
          // freed for the next frames.
          dropPendingFrames(pendingFrames.size());
        } else {
          catchingUp = false;
        }
      }
      Frame frame = getFreeFrame();
      frame.outputBufferIndex = index;
      frame.presentationTimeUs = info.presentationTimeUs;
      pendingFrames.add(frame);
      availableFromUs = Math.min(availableFromUs, frame.presentationTimeUs);
      lastDecodedTimeUs = frame.presentationTimeUs;
      // Before the listener: it may render the frame, and rewind the decoder (see render).
      setItemEndReached(endReached);
      if (onFrameAvailableListener != null) {
        onFrameAvailableListener.onFrameAvailable(frame.presentationTimeUs);
      }
    } else {
      try {
        codec.releaseOutputBuffer(index, false);
      } catch (Throwable e) {
        return;
      }
      setItemEndReached(endReached);
    }

    if (endReached && onEndReachedListener != null) {
      onEndReachedListener.onEndReached();
    }
  }

  private void setItemEndReached(boolean itemEndReached) {
    this.itemEndReached = itemEndReached;
    if (itemEndReached) {
      // No frame comes after the target: the last one before it is the target's.
      catchingUp = false;
    }
  }

  @Override
  public void onError(@NonNull MediaCodec codec, @NonNull MediaCodec.CodecException e) {
    synchronized (this) {
      if (released || codec != this.codec) {
        return;
      }
    }
    if (onErrorListener != null) {
      onErrorListener.onError(e);
    }
  }

  @Override
  public void onOutputFormatChanged(@NonNull MediaCodec codec, @NonNull MediaFormat format) {
    // Do nothing
  }

  /** Source seconds read per cycle (the whole item when it does not loop), in µs. */
  private long passageUs() {
    return TimeHelpers.secToUs(item.loops() ? item.getLoopDuration() : item.getDuration());
  }

  /**
   * The start of the cycle that contains a position of the composition, in microseconds (see
   * {@link #cycleStartUs}).
   */
  private long getCycleStartUs(long compositionTimeUs) {
    long compositionStartUs = TimeHelpers.secToUs(item.getCompositionStartTime());
    if (!item.loops()) {
      return compositionStartUs;
    }
    long periodUs = TimeHelpers.secToUs(item.getLoopPeriod());
    long elapsedUs = Math.max(compositionTimeUs - compositionStartUs, 0);
    return compositionStartUs + (elapsedUs + CYCLE_TOLERANCE_US) / periodUs * periodUs;
  }

  /**
   * Looping item: rewinds to the start of the passage for the cycle beginning
   * at {@code nextCycleStartUs}. Called once the passage's frames have all
   * been rendered, so the flush drops nothing that was still due; the last
   * rendered frame stays on the surface until the next cycle starts
   * (hasRenderedFrame stays true: nothing renders ahead of its time).
   */
  private void rewind(long nextCycleStartUs) {
    freeFrames.addAll(pendingFrames);
    pendingFrames.clear();
    codec.flush();
    long passageStartUs = TimeHelpers.secToUs(item.getStartTime());
    extractor.seekTo(passageStartUs, MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
    itemEndReached = false;
    lastDecodedTimeUs = Long.MIN_VALUE;
    inputEOS = false;
    cycleStartUs = nextCycleStartUs;
    // the frames of the new cycle start over: no previous frame to be early against
    lastFrameTimeUs = null;
    // and the decoder catches up to the start of the passage again (see seekExtractor)
    seekTargetUs = passageStartUs;
    catchingUp = true;
    scrubbing = false;
    long syncTimeUs = extractor.getSampleTime();
    availableFromUs = syncTimeUs >= 0 ? syncTimeUs : Long.MAX_VALUE;
    lastQueuedSyncTimeUs = Long.MIN_VALUE;
    codec.start();
  }

  /**
   * How early a frame is due, before its timestamp: by less than a third of its interval to the
   * previous frame, and less than 1/90 s (a third of a 30 fps frame).
   *
   * Camera recordings are variable frame rate: their frames are stamped with their capture times,
   * which land slightly off the clip's frame rate (an iPhone rounds them to 1/600 s, and the frames
   * of a 30 fps clip are not all 20 ticks apart). Were a frame only due at its timestamp, one
   * slightly late would miss the time an export at the clip's rate asks for it: the previous frame
   * would be exported twice and, once the next frame is on time again, this one never. Movement
   * stutters (#89). With the margin, a frame that late is still due at its time, and the next one,
   * a whole interval later, is not. A frame shown 11 ms early at most can't be seen.
   */
  private static final long MAX_FRAME_EARLINESS_US = 1_000_000 / 90;
  private static final long FRAME_EARLINESS_DIVISOR = 3;

  /**
   * Whether a frame is due at a time, the frame of {@code previousFrameTimeUs}, if any, consumed
   * before it. All three are presentation times of the video, in microseconds.
   */
  private static boolean isFrameDue(long frameTimeUs, @Nullable Long previousFrameTimeUs, long timeUs) {
    long earlinessUs = frameTimeUs - timeUs;
    if (earlinessUs <= 0) {
      return true;
    }
    if (previousFrameTimeUs == null) {
      return false;
    }
    long intervalUs = frameTimeUs - previousFrameTimeUs;
    return earlinessUs < Math.min(intervalUs / FRAME_EARLINESS_DIVISOR, MAX_FRAME_EARLINESS_US);
  }

  synchronized public Long render(long compositionTimeUs) {
    // Open but not started yet (see start): nothing decoded, nothing to rewind.
    if (codec != null && started && item.loops()) {
      long compositionStartUs = TimeHelpers.secToUs(item.getCompositionStartTime());
      long periodUs = TimeHelpers.secToUs(item.getLoopPeriod());
      long itemEndUs = compositionStartUs + TimeHelpers.secToUs(item.getDuration());
      boolean jumpedBack = lastRenderTimeUs >= 0 && compositionTimeUs < lastRenderTimeUs - 500_000L;
      lastRenderTimeUs = compositionTimeUs;
      if (jumpedBack) {
        // the composition wrapped (or the clock jumped back): reposition
        // where the clock is — explicit seeks come through seekTo
        seekTo(compositionTimeUs);
        return null;
      }
      if (cycleStartUs + periodUs < itemEndUs) {
        long currentCycleStartUs = getCycleStartUs(compositionTimeUs);
        if (forExport && currentCycleStartUs > cycleStartUs) {
          // The export is in a next cycle, and waits for its frames: those left of the previous
          // one are dropped, the decoder rewinds as soon as it is done with them. A preview shows
          // them, late, rather than nothing.
          dropPendingFrames(pendingFrames.size());
        }
        if (itemEndReached && pendingFrames.isEmpty()) {
          // a clock already past the next cycle (long stall) goes straight to
          // the cycle containing it
          rewind(Math.max(cycleStartUs + periodUs, currentCycleStartUs));
          return null;
        }
      }
    }
    if (codec == null || pendingFrames.isEmpty()) {
      return null;
    }
    long startTimeUs = TimeHelpers.secToUs(item.getStartTime());
    // The time of the video at compositionTimeUs, counted from the start of the current cycle: the
    // item's start in the composition when it does not loop. Not clamped to the start of the item,
    // unlike a seek's (see getItemTimeUs).
    long positionUs = startTimeUs + compositionTimeUs - cycleStartUs;

    Frame frameToRender = null;
    if (catchingUp) {
      // The frames before the seek target are shown only while scrubbing, and ahead of the frame
      // shown: the preview goes forward with the decoder, never back. A frame before the frame
      // shown stays pending: the next one may be after the target, which makes it the target's.
      // A decoder that has shown nothing since it was opened shows its first frame: its item has
      // no frame to keep on screen meanwhile (a seek to the middle of an item whose decoder was
      // closed).
      Frame latestFrame = pendingFrames.get(pendingFrames.size() - 1);
      boolean ahead = scrubbing || lastRenderedTimeUs == Long.MIN_VALUE;
      if (ahead
        && latestFrame.presentationTimeUs > lastRenderedTimeUs
        && latestFrame.presentationTimeUs <= positionUs) {
        frameToRender = latestFrame;
      }
    } else {
      // The latest frame due at the position (see isFrameDue), the first one decoded even if it
      // is not: the passage may start between two frames. A next cycle's waits for its start.
      boolean firstFrameDue = !hasRenderedFrame
        || (lastFrameTimeUs == null && cycleStartUs <= getCycleStartUs(compositionTimeUs));
      Long previousFrameTimeUs = lastFrameTimeUs;
      for (Frame frame : pendingFrames) {
        if ((firstFrameDue && frameToRender == null)
          || isFrameDue(frame.presentationTimeUs, previousFrameTimeUs, positionUs)) {
          frameToRender = frame;
          previousFrameTimeUs = frame.presentationTimeUs;
        }
      }
    }
    if (frameToRender == null) {
      return null;
    }
    // Only the latest frame is rendered to the surface, the earlier ones are
    // dropped: they are already outdated, and the frame extractor would still
    // draw each of them into a frame buffer.
    int count = pendingFrames.indexOf(frameToRender) + 1;
    dropPendingFrames(count - 1);
    try {
      codec.releaseOutputBuffer(frameToRender.outputBufferIndex, true);
    } catch (Throwable e) {
      // A decoder error, reported by onError.
    }
    pendingFrames.remove(frameToRender);
    freeFrames.push(frameToRender);
    hasRenderedFrame = true;
    lastFrameTimeUs = frameToRender.presentationTimeUs;
    lastRenderedTimeUs = frameToRender.presentationTimeUs;
    // A frame due early (see isFrameDue) is the position's too: a seek to the position again
    // keeps it on screen, without a flush.
    availableFromUs = Math.min(frameToRender.presentationTimeUs, positionUs);

    return frameToRender.presentationTimeUs;
  }

  /**
   * Whether the decoder has decoded the frames up to a position of the composition, once
   * {@link #render} was called with it: an export has none to wait for.
   *
   * @param compositionTimeUs the position in the composition timeline, in microseconds
   */
  synchronized public boolean isDecodedUpTo(long compositionTimeUs) {
    if (codec == null) {
      return false;
    }
    long currentCycleStartUs = getCycleStartUs(compositionTimeUs);
    // Positioned in the next cycle once the frames of the current one are all rendered.
    if (itemEndReached || cycleStartUs > currentCycleStartUs) {
      return true;
    }
    return cycleStartUs == currentCycleStartUs
      && lastDecodedTimeUs != Long.MIN_VALUE
      && lastDecodedTimeUs - TimeHelpers.secToUs(item.getStartTime())
        >= compositionTimeUs - cycleStartUs;
  }

  /**
   * @return whether the decoder rendered a frame since it was opened
   */
  synchronized public boolean hasRenderedSinceOpened() {
    return lastRenderedTimeUs != Long.MIN_VALUE;
  }

  /**
   * Releases the first pending frames without rendering them.
   *
   * @param count the number of frames to drop
   */
  private void dropPendingFrames(int count) {
    if (count == 0) {
      return;
    }
    List<Frame> frames = pendingFrames.subList(0, count);
    for (Frame frame : frames) {
      try {
        codec.releaseOutputBuffer(frame.outputBufferIndex, false);
      } catch (Throwable e) {
        // A decoder error, reported by onError.
      }
    }
    lastFrameTimeUs = frames.get(count - 1).presentationTimeUs;
    freeFrames.addAll(frames);
    frames.clear();
    // Lowered to the next frame decoded if none is pending (see onOutputBufferAvailable).
    availableFromUs = pendingFrames.isEmpty()
      ? Long.MAX_VALUE
      : pendingFrames.get(0).presentationTimeUs;
  }

  /**
   * Seeks to a position of the composition. The decoder is flushed and decodes from the sync
   * sample before the position, unless it gets there sooner decoding on (see
   * {@link #canDecodeOnTo}): a slider seeks on each move, and scrubbing forward, the decoder
   * started over from the same sync sample at each one.
   *
   * @param time the position in the composition timeline, in microseconds
   */
  public void seekTo(long time) {
    long targetUs = getItemTimeUs(time);
    // Reads the file: outside of the lock, which render and the decoder's callbacks take, and only
    // if the decoder can decode on otherwise (a seek back flushes it).
    // A looping item is always positioned again (no sync sample looked up, so it can't decode on):
    // the same time of the item is in every cycle, and the cycle follows the position (see
    // seekExtractor).
    long syncTimeUs = !item.loops() && hasFramesFrom(targetUs)
      ? findSyncTimeBefore(targetUs)
      : Long.MAX_VALUE;
    synchronized (this) {
      // A closed decoder is positioned when it is opened.
      if (codec == null) {
        return;
      }
      // A seek to another position before the previous one reached its target: the seeks come
      // faster than the decoder. The same position again changes nothing.
      boolean scrubbing = catchingUp && (targetUs != seekTargetUs || this.scrubbing);
      if (!started) {
        seekExtractor(time);
        return;
      }
      if (canDecodeOnTo(targetUs, syncTimeUs)) {
        seekTargetUs = targetUs;
        this.scrubbing = scrubbing;
        int count = pendingFrames.size();
        catchingUp = !itemEndReached
          && (count == 0 || pendingFrames.get(count - 1).presentationTimeUs < targetUs);
        if (catchingUp && count > 1) {
          // All before the target: only the latest one can be the target's (see
          // onOutputBufferAvailable), the decoder needs the output buffers of the others.
          dropPendingFrames(count - 1);
        }
        return;
      }
      freeFrames.addAll(pendingFrames);
      pendingFrames.clear();
      codec.flush();
      seekExtractor(time);
      this.scrubbing = scrubbing;
      codec.start();
    }
  }

  /**
   * Whether the decoder gets to the given time of the item decoding on, without a flush: it has the
   * frames from that time on (see {@link #hasFramesFrom}), and has queued the sync sample before
   * it, or a later one (a seek would decode from it).
   *
   * @param targetUs   the time of the item, in the presentation times of its frames
   * @param syncTimeUs the presentation time of the sync sample before it
   */
  private boolean canDecodeOnTo(long targetUs, long syncTimeUs) {
    return hasFramesFrom(targetUs) && syncTimeUs <= lastQueuedSyncTimeUs;
  }

  /**
   * Whether the decoder is decoding and still has the frame of the given time of the item, on
   * screen, pending or to decode (see {@link #availableFromUs}).
   *
   * @param timeUs the time of the item, in the presentation times of its frames
   */
  synchronized private boolean hasFramesFrom(long timeUs) {
    return codec != null && started && availableFromUs <= timeUs;
  }

  /**
   * Opens the extractor looking up the sync samples (see {@link #syncExtractor}), unless it is
   * open. A failure is logged: the seeks flush the decoder.
   */
  private void openSyncExtractor() {
    synchronized (syncExtractorLock) {
      if (syncExtractor != null || syncExtractorReleased || syncExtractorFailed) {
        return;
      }
      MediaExtractor extractor = new MediaExtractor();
      try {
        extractor.setDataSource(item.getPath());
        extractor.selectTrack(selectTrack(extractor));
      } catch (IOException | RuntimeException e) {
        Log.w(TAG, "Could not open the item " + item.getId() + " to look up its sync samples", e);
        extractor.release();
        syncExtractorFailed = true;
        return;
      }
      syncExtractor = extractor;
    }
  }

  /**
   * The presentation time of the sync sample before the given time of the item, or
   * Long.MAX_VALUE if it can't be looked up: the seek then flushes the decoder.
   */
  private long findSyncTimeBefore(long timeUs) {
    synchronized (syncExtractorLock) {
      if (syncExtractor == null) {
        return Long.MAX_VALUE;
      }
      try {
        syncExtractor.seekTo(timeUs, MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
        long syncTimeUs = syncExtractor.getSampleTime();
        return syncTimeUs >= 0 ? syncTimeUs : Long.MAX_VALUE;
      } catch (RuntimeException e) {
        Log.w(TAG, "Could not look up the sync samples of the item " + item.getId(), e);
        return Long.MAX_VALUE;
      }
    }
  }

  /**
   * The time of the item at a position of the composition, in the presentation times of its
   * frames: its start before it starts, and for a looping item the time within its passage.
   */
  private long getItemTimeUs(long compositionTimeUs) {
    long itemTimeUs = Math.max(compositionTimeUs - getCycleStartUs(compositionTimeUs), 0);
    if (item.loops()) {
      // past the passage there is nothing left to read, the next cycle is prepared by render()
      itemTimeUs = Math.min(itemTimeUs, passageUs());
    }
    return TimeHelpers.secToUs(item.getStartTime()) + itemTimeUs;
  }

  /**
   * Positions the extractor at the given position of the composition, and resets the decoding: the
   * decoder catches up to that position (see {@link #catchingUp}).
   */
  private void seekExtractor(long time) {
    cycleStartUs = getCycleStartUs(time);
    long seekTime = getItemTimeUs(time);
    extractor.seekTo(seekTime, MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
    lastRenderTimeUs = -1;
    itemEndReached = false;
    lastDecodedTimeUs = Long.MIN_VALUE;
    hasRenderedFrame = false;
    lastFrameTimeUs = null;
    inputEOS = false;
    seekTargetUs = seekTime;
    catchingUp = true;
    scrubbing = false;
    long syncTimeUs = extractor.getSampleTime();
    // No sample to decode: a seek flushes the decoder.
    availableFromUs = syncTimeUs >= 0 ? syncTimeUs : Long.MAX_VALUE;
    lastQueuedSyncTimeUs = Long.MIN_VALUE;
  }

  /**
   * Release the decoder.
   */
  public void release() {
    synchronized (this) {
      if (released) {
        return;
      }
      // The callbacks of the decoder no longer read the extractor.
      released = true;
    }
    close();
    synchronized (this) {
      if (extractor != null) {
        extractor.release();
      }
    }
    // Also closed by close(): one opened meanwhile by open() (see openSyncExtractor).
    synchronized (syncExtractorLock) {
      syncExtractorReleased = true;
      if (syncExtractor != null) {
        syncExtractor.release();
        syncExtractor = null;
      }
    }
  }

  private static int selectTrack(MediaExtractor extractor) {
    int numTracks = extractor.getTrackCount();
    for (int i = 0; i < numTracks; i++) {
      MediaFormat format = extractor.getTrackFormat(i);
      String mime = format.getString(MediaFormat.KEY_MIME);
      if (mime != null && mime.startsWith("video/")) {
        return i;
      }
    }
    return -1;
  }

  private Frame getFreeFrame() {
    return freeFrames.empty() ? new Frame() : freeFrames.pop();
  }

  public interface OnErrorListener {
    void onError(Exception error);
  }

  public interface OnFrameAvailableListener {
    void onFrameAvailable(long presentationTimeUs);
  }

  public interface OnEndReachedListener {
    void onEndReached();
  }

  /**
   * A frame representing a decoded output buffer sample.
   */
  private static class Frame {
    private int outputBufferIndex;
    private long presentationTimeUs;
  }
}
