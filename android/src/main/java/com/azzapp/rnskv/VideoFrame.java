package com.azzapp.rnskv;

import android.graphics.Rect;
import android.hardware.HardwareBuffer;

import java.util.concurrent.atomic.AtomicLong;

/**
 * A frame in a buffer of the decoder, in its own YUV layout (see
 * {@link ImageReaderFrameExtractor}): JS converts the region `cropRect` of the
 * buffer to RGB, rotates it clockwise by `sourceRotation` and scales it to
 * width × height. `hdr` indicates whether those pixels use an HDR transfer
 * function.
 */
public class VideoFrame {
  private static final AtomicLong NEXT_ID = new AtomicLong(1);

  private final long id = NEXT_ID.getAndIncrement();
  private final HardwareBuffer hardwareBuffer;
  private final int width;
  private final int height;
  private final long timestampNs;
  private final Rect cropRect;
  private final int sourceRotation;
  private final int generation;
  private final boolean hdr;
  private volatile boolean decoderReleased = false;

  public VideoFrame(
    HardwareBuffer hardwareBuffer,
    int width,
    int height,
    long timestampNs,
    Rect cropRect,
    int sourceRotation
  ) {
    this(
      hardwareBuffer, width, height, timestampNs, cropRect, sourceRotation, 0, false
    );
  }

  /**
   * @param generation the generation of the decoder that rendered the frame (see
   *                   {@link VideoCompositionItemDecoder#getGeneration})
   */
  public VideoFrame(
    HardwareBuffer hardwareBuffer,
    int width,
    int height,
    long timestampNs,
    Rect cropRect,
    int sourceRotation,
    int generation
  ) {
    this(
      hardwareBuffer, width, height, timestampNs, cropRect, sourceRotation,
      generation, false
    );
  }

  /**
   * @param generation the generation of the decoder that rendered the frame (see
   *                   {@link VideoCompositionItemDecoder#getGeneration})
   * @param hdr whether the source video frame uses an HDR transfer function
   */
  public VideoFrame(
    HardwareBuffer hardwareBuffer,
    int width,
    int height,
    long timestampNs,
    Rect cropRect,
    int sourceRotation,
    int generation,
    boolean hdr
  ) {
    this.hardwareBuffer = hardwareBuffer;
    this.width = width;
    this.height = height;
    this.timestampNs = timestampNs;
    this.cropRect = cropRect;
    this.sourceRotation = sourceRotation;
    this.generation = generation;
    this.hdr = hdr;
  }

  /**
   * @return an id unique to the frame. The composition decoders hand out
   * their current frame again until a new one is decoded: JS copies a frame
   * to the GPU once, and recognizes it by its id.
   */
  public long getId() {
    return id;
  }

  /**
   * @return the hardware buffer holding the pixels of the frame
   */
  public HardwareBuffer getHardwareBuffer() {
    return hardwareBuffer;
  }

  public int getWidth() {
    return width;
  }

  public int getHeight() {
    return height;
  }

  public long getTimestampNs() {
    return timestampNs;
  }

  public int getCropLeft() {
    return cropRect.left;
  }

  public int getCropTop() {
    return cropRect.top;
  }

  public int getCropWidth() {
    return cropRect.width();
  }

  public int getCropHeight() {
    return cropRect.height();
  }

  public int getSourceRotation() {
    return sourceRotation;
  }

  /**
   * @return the generation of the decoder that rendered the frame, 0 when the producer has no
   * generations: JS keeps the decoder buffers it imported for the frames of the same generation
   * only (see src/frameImages/importedBuffers.ts).
   */
  public int getGeneration() {
    return generation;
  }

  /**
   * @return whether the source frame uses an HDR transfer function
   */
  public boolean isHdr() {
    return hdr;
  }

  /**
   * @return whether the decoder that rendered the frame has been closed, or opened again, since:
   * its buffers are never rendered into again, and JS releases what it imported of them once the
   * frame is converted.
   */
  public boolean isDecoderReleased() {
    return decoderReleased;
  }

  /**
   * Marks the decoder that rendered the frame as closed, or opened again (see
   * {@link #isDecoderReleased}).
   */
  public void markDecoderReleased() {
    decoderReleased = true;
  }
}
