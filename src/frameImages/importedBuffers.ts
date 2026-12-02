/// <reference types="@webgpu/types" />
import type { GPUSharedTextureMemory, NativeBuffer } from 'react-native-webgpu';
import type { FrameImageContext } from './context';
import { VIDEO_COLOR_SPACE, makeConversionBindGroup } from './gpuConversion';

/**
 * Android: the decoder buffers a key's frames come in, imported into Skia's
 * device.
 *
 * A decoder renders its frames into the same few buffers in turn. Importing a
 * buffer (as an external texture) cost about 8 ms per 1080p frame on a
 * Qualcomm device, so each one is imported once and kept, with the external
 * texture over it: a frame only begins and ends an access to it (see
 * convertFrameAndroid).
 *
 * An import holds its buffer, and a decoder's buffers are allocated once it
 * is opened: about 20 of them, 3 MB each in 1080p, 12 MB in 4K. Once the
 * decoder is closed (at the end of its item) or opened again (a seek), they
 * are never rendered into again, and are released as soon as the frames say
 * so (see DecodedFrame.generation, takeEndedBuffers). `MAX_BUFFERS` and
 * `MAX_UNUSED_FRAMES` only bound what a decoder keeps rendering into.
 */

/** A decoder buffer imported into Skia's device. */
export type ImportedBuffer = {
  /** The buffer (`AHardwareBuffer*`). */
  handle: bigint;
  /** The import, whose accesses each frame begins and ends. */
  memory: GPUSharedTextureMemory;
  /** The texture of the import, which the external texture samples. */
  texture: GPUTexture;
  /** The external texture, kept for every frame of the buffer. */
  externalTexture: GPUExternalTexture;
  /** The buffer the import was made from: it holds the decoder's buffer. */
  nativeBuffer: NativeBuffer;
  /** The size of the buffer, its padding included. */
  width: number;
  height: number;
  /** The rotation the external texture applies. */
  rotation: number;
  /** The session of the decoder that rendered the buffer (see DecodedFrame.generation). */
  generation: number;
  /** The bind group of the conversion pass sampling the buffer. */
  bindGroup: GPUBindGroup;
  /** The last frame (see ImportedBuffers.frameIndex) that used the buffer. */
  lastUse: number;
};

/** The buffers imported for a key, with the count of its frames. */
export type ImportedBuffers = {
  buffers: ImportedBuffer[];
  frameIndex: number;
};

/**
 * The most buffers kept per key. A decoder renders into every buffer it
 * decodes ahead into, and its frames are kept a few more frames (see
 * ImageReaderFrameExtractor): about 20 buffers in turn on a Qualcomm device.
 * Fewer would import every frame's buffer again.
 */
const MAX_BUFFERS = 32;

/**
 * The frames after which a buffer no frame used is released: its decoder no
 * longer renders into it.
 */
const MAX_UNUSED_FRAMES = 2 * MAX_BUFFERS;

/** Releases an imported buffer. */
export const releaseImportedBuffer = (buffer: ImportedBuffer) => {
  'worklet';
  buffer.externalTexture.destroy();
  buffer.texture.destroy();
  buffer.memory.destroy();
  // The memory only drops its reference to the buffer: the buffer's own keeps
  // it (and its decoder's memory) until it is garbage collected.
  buffer.nativeBuffer.release();
};

/** Releases `buffer` and removes it from `imported`. */
export const forgetImportedBuffer = (
  imported: ImportedBuffers,
  buffer: ImportedBuffer
) => {
  'worklet';
  releaseImportedBuffer(buffer);
  imported.buffers.splice(imported.buffers.indexOf(buffer), 1);
};

/**
 * Takes out of `imported` (and returns) the buffers its decoder no longer
 * renders into, for a frame of the decoder session `generation`: the buffers
 * of the earlier sessions but `keep` (the frame's own, still to convert), or,
 * with `all` (the session has ended and its frame was converted), all of
 * them. The caller releases them.
 */
export const takeEndedBuffers = (
  imported: ImportedBuffers,
  generation: number,
  all: boolean,
  keep: bigint | undefined
): ImportedBuffer[] => {
  'worklet';
  const ended: ImportedBuffer[] = [];
  const { buffers } = imported;
  for (let i = buffers.length - 1; i >= 0; i--) {
    const buffer = buffers[i]!;
    if (all || (buffer.generation !== generation && buffer.handle !== keep)) {
      ended.push(buffer);
      buffers.splice(i, 1);
    }
  }
  return ended;
};

/**
 * Returns the buffer `handle` imported as an external texture rotated by
 * `rotation`: the one imported by an earlier frame, or imported now for a
 * frame of the decoder session `generation`, its conversion pass sampled with
 * the uniforms of `uniformBuffer`. Counts a frame of the key, and releases
 * the buffers no frame used for `MAX_UNUSED_FRAMES` frames, and the least
 * recently used one past `MAX_BUFFERS`.
 */
export const getImportedBuffer = (
  device: GPUDevice,
  webgpu: FrameImageContext['webgpu'],
  imported: ImportedBuffers,
  handle: bigint,
  rotation: number,
  generation: number,
  uniformBuffer: GPUBuffer
): ImportedBuffer => {
  'worklet';
  const { buffers } = imported;
  const frameIndex = ++imported.frameIndex;

  const existing = buffers.find((candidate) => candidate.handle === handle);
  if (existing != null) {
    if (existing.rotation === rotation) {
      existing.lastUse = frameIndex;
      return existing;
    }
    // The same buffer for a video of another rotation: imported again.
    forgetImportedBuffer(imported, existing);
  }

  for (let i = buffers.length - 1; i >= 0; i--) {
    if (frameIndex - buffers[i]!.lastUse > MAX_UNUSED_FRAMES) {
      releaseImportedBuffer(buffers[i]!);
      buffers.splice(i, 1);
    }
  }
  if (buffers.length >= MAX_BUFFERS) {
    let oldest = buffers[0]!;
    for (const buffer of buffers) {
      if (buffer.lastUse < oldest.lastUse) {
        oldest = buffer;
      }
    }
    forgetImportedBuffer(imported, oldest);
  }

  // The memory holds the buffer until it is destroyed: the handle can't be
  // reused by another buffer while it is kept here.
  const nativeBuffer = webgpu.createNativeBufferFromPointer(handle);
  let memory: GPUSharedTextureMemory | undefined;
  let texture: GPUTexture | undefined;
  let externalTexture: GPUExternalTexture;
  try {
    memory = device.importSharedTextureMemory({ source: nativeBuffer });
    texture = memory.createTexture();
    // Opens no access of its own: sampled between the memory's beginAccess()
    // and endAccess().
    externalTexture = device.importExternalTexture({
      source: texture,
      rotation: rotation as 0 | 90 | 180 | 270,
      sourceColorSpace: VIDEO_COLOR_SPACE,
    });
  } catch (error) {
    texture?.destroy();
    memory?.destroy();
    nativeBuffer.release();
    throw error;
  }
  const buffer: ImportedBuffer = {
    handle,
    memory,
    texture,
    externalTexture,
    nativeBuffer,
    width: nativeBuffer.width,
    height: nativeBuffer.height,
    rotation,
    generation,
    bindGroup: makeConversionBindGroup(device, externalTexture, uniformBuffer),
    lastUse: frameIndex,
  };
  buffers.push(buffer);
  return buffer;
};
