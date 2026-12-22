package com.azzapp.rnskv;

import android.os.Handler;
import android.os.HandlerThread;

import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

public class VideoCompositionFramesExtractorSync {
  /**
   * How long preparing the decoders or decoding the frames of a time may take: a decoder that
   * stops producing frames fails the export instead of blocking it for good.
   */
  private static final long TIMEOUT_SECONDS = 30;

  private final VideoComposition composition;

  private final VideoCompositionDecoder decoder;

  private boolean decoding = false;
  private long decodingTimeUs;

  private final Map<String, Long> renderedTimes = new HashMap<>();

  private HandlerThread exportThread = null;

  private Handler handler;

  // The frames asked for last, cancelled by release.
  private volatile CompletableFuture<Map<String, VideoFrame>> future;

  // The frames being decoded, those of decodingTimeUs. Both are set by the task that decodes them,
  // on the export thread, rather than by the thread asking for them: an image of the previous time,
  // reported in between, would resolve the new future with the previous frames.
  private CompletableFuture<Map<String, VideoFrame>> decodingFuture;

  // A decoder error reported while no frames were being decoded, thrown by the next
  // decodeCompositionFrames. Accessed on the export thread only.
  private Exception pendingError;

  public VideoCompositionFramesExtractorSync(VideoComposition composition) {
    this.composition = composition;
    this.decoder = new VideoCompositionDecoder(composition, true);
  }

  public void start() throws Exception {
    exportThread = new HandlerThread("ReactNativeSkiaVideo-ExportThread");
    exportThread.start();
    handler = new Handler(exportThread.getLooper());
    CompletableFuture<Void> future = new CompletableFuture<>();
    handler.post(() -> {
      try {
        decoder.prepare();
        decoder.setOnErrorListener(this::handleError);
        decoder.setOnFrameAvailableListener((item, presentationTimeUs) -> onItemDecoded());
        decoder.setOnItemEndReachedListener(item -> onItemDecoded());
        decoder.setOnItemImageAvailableListener(this::onItemImageAvailable);
        decoder.start();
      } catch (Exception e) {
        future.completeExceptionally(e);
        return;
      }
      future.complete(null);
    });

    await(future, "prepare the decoders");
  }

  private static <T> T await(CompletableFuture<T> future, String what) throws Exception {
    try {
      return future.get(TIMEOUT_SECONDS, TimeUnit.SECONDS);
    } catch (TimeoutException e) {
      future.cancel(true);
      throw new Exception("Could not " + what + " in " + TIMEOUT_SECONDS + " seconds", e);
    }
  }

  /**
   * Decode the next frame of each composition item according to the current position of the player.
   *
   * @return a map of item id to video frame
   */
  public Map<String, VideoFrame> decodeCompositionFrames(double time) throws Exception {
    CompletableFuture<Map<String, VideoFrame>> future = new CompletableFuture<>();
    this.future = future;
    handler.post(() -> {
      if (pendingError != null) {
        future.completeExceptionally(pendingError);
        pendingError = null;
        return;
      }
      decodingTimeUs = TimeHelpers.secToUs(time);
      decodingFuture = future;
      try {
        // Opens the decoders of the items that became live, closes the others.
        decoder.updateDecoders(decodingTimeUs, false);
      } catch (Exception e) {
        future.completeExceptionally(e);
        return;
      }
      decoding = true;
      renderedTimes.clear();
      checkIfFrameDecoded();
    });
    return await(future, "decode the frames at " + time + " s");
  }

  public void release() {
    if (future != null) {
      future.cancel(true);
    }
    if (handler != null) {
      // The decoders' callbacks and frames are handled on the export thread:
      // release them there, after the tasks queued on it, then let the looper
      // drain and quit.
      handler.post(decoder::release);
      exportThread.quitSafely();
      exportThread = null;
      handler = null;
    } else {
      decoder.release();
      if (exportThread != null) {
        exportThread.quit();
        exportThread = null;
      }
    }
  }

  private void onItemDecoded() {
    if (decoding) {
      checkIfFrameDecoded();
    }
  }

  private void checkIfFrameDecoded() {
    // First: rendering a time may position the decoder of an item again (see
    // VideoCompositionItemDecoder#render), whose frames are then to wait for.
    Map<String, Long> renderedTimes = decoder.render(decodingTimeUs, false);
    renderedTimes.forEach((itemId, time) -> {
      if (time != null) {
        this.renderedTimes.put(itemId, time);
      }
    });
    for (VideoComposition.Item item : composition.getItems()) {
      // Only the live items' frames are handed out (see updateVideosFrames). After its end, an
      // item's decoder is closed: its last frame has nothing to wait for.
      if (!item.isVideo() || !item.isLiveAt(decodingTimeUs) || !item.isDecodedAt(decodingTimeUs)) {
        continue;
      }
      if (!decoder.isItemDecodedUpTo(item, decodingTimeUs)) {
        return;
      }
    }
    decoding = false;
    resolveIfReady();
  }

  private void onItemImageAvailable(VideoComposition.Item item) {
    if (!decoding) {
      resolveIfReady();
    }
  }

  private void handleError(Exception e) {
    CompletableFuture<Map<String, VideoFrame>> future = decodingFuture;
    if (future == null || future.isDone()) {
      // No frames are being decoded: thrown by the next decodeCompositionFrames.
      if (pendingError == null) {
        pendingError = e;
      }
      return;
    }
    future.completeExceptionally(e);
  }

  private void resolveIfReady() {
    CompletableFuture<Map<String, VideoFrame>> future = decodingFuture;
    // An image can be available before the first decodeCompositionFrames.
    if (future == null) {
      return;
    }
    Map<String, VideoFrame> videoFrames = decoder.updateVideosFrames(decodingTimeUs);
    for (VideoComposition.Item item : composition.getItems()) {
      if (!item.isVideo() || !item.isLiveAt(decodingTimeUs)) {
        continue;
      }
      VideoFrame videoFrame = videoFrames.getOrDefault(item.getId(), null);
      if (videoFrame == null) {
        // An item that ended without a frame has none to wait for.
        boolean endedWithoutFrame = decoder.isItemDecodedUpTo(item, decodingTimeUs)
          && !decoder.hasRenderedItem(item);
        if (endedWithoutFrame || !item.isDecodedAt(decodingTimeUs)) {
          continue;
        }
        return;
      }
      Long itemFrameTime = renderedTimes.getOrDefault(item.getId(), null);
      if (itemFrameTime == null) {
        continue;
      }
      long videoFrameTime = TimeHelpers.nsecToUs(videoFrame.getTimestampNs());
      if (Math.abs(itemFrameTime - videoFrameTime) > 1000) {
        return;
      }
    }
    future.complete(videoFrames);
  }
}
