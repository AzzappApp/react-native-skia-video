/// <reference types="@webgpu/types" />
import { GPUBufferUsage, GPUShaderStage } from 'react-native-webgpu';

/**
 * The GPU pass that turns a decoded frame into an RGBA texture.
 *
 * The frame is bound as an external texture: React Native WebGPU converts it
 * from YUV to RGB while it is sampled. The pass draws one region of it, the
 * whole frame on iOS, the picture inside the decoder's padded buffer on
 * Android, over the whole target texture, which scales it to the target's
 * size.
 */

// The region drawn is set by two uniforms:
// uv = position01 * uvScale + uvOffset, position01 running over the target.
const SHADER = `
struct Uniforms {
  uvScale: vec2f,
  uvOffset: vec2f,
};

@group(0) @binding(0) var frame: texture_external;
@group(0) @binding(1) var frameSampler: sampler;
@group(0) @binding(2) var<uniform> u: Uniforms;

struct VertexOutput {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
};

@vertex fn vs(@builtin(vertex_index) index: u32) -> VertexOutput {
  // A triangle covering the target, position01 running from its top-left corner.
  var corners = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  let corner = corners[index];
  var output: VertexOutput;
  output.position = vec4f(corner, 0.0, 1.0);
  let position01 = vec2f(corner.x * 0.5 + 0.5, 0.5 - corner.y * 0.5);
  output.uv = position01 * u.uvScale + u.uvOffset;
  return output;
}

@fragment fn fs(input: VertexOutput) -> @location(0) vec4f {
  return vec4f(textureSampleBaseClampToEdge(frame, frameSampler, input.uv).rgb, 1.0);
}
`;

const HDR_HLG_SHADER = `
struct Uniforms {
  uvScale: vec2f,
  uvOffset: vec2f,
};

@group(0) @binding(0) var frame: texture_external;
@group(0) @binding(1) var frameSampler: sampler;
@group(0) @binding(2) var<uniform> u: Uniforms;

struct VertexOutput {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
};

@vertex fn vs(@builtin(vertex_index) index: u32) -> VertexOutput {
  var corners = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f(3.0, -1.0),
    vec2f(-1.0, 3.0)
  );

  let corner = corners[index];

  var output: VertexOutput;
  output.position = vec4f(corner, 0.0, 1.0);

  let position01 = vec2f(
    corner.x * 0.5 + 0.5,
    0.5 - corner.y * 0.5
  );

  output.uv = position01 * u.uvScale + u.uvOffset;
  return output;
}

const HLG_REF_GAMMA: f32 = 1.2;             // ITU-R BT.2100 1000-nit reference gamma
const HLG_PEAK_NITS: f32 = 1000.0;
const SDR_WHITE_NITS: f32 = 203.0;          // ITU-R BT.2408 HDR reference white
const HDR_HEADROOM_IN: f32 = HLG_PEAK_NITS / SDR_WHITE_NITS; // ~4.9261

// HLG Inverse OETF: nonlinear HLG -> scene-linear BT.2020 RGB [0, 1].
fn hlgToLinearChannel(x: f32) -> f32 {
  let v = max(x, 0.0);
  let a = 0.17883277;
  let b = 0.28466892;
  let c = 0.55991073;

  if (v <= 0.5) {
    return (v * v) / 3.0;
  }

  return (exp((v - c) / a) + b) / 12.0;
}

fn hlgToLinear(rgb: vec3f) -> vec3f {
  return vec3f(
    hlgToLinearChannel(rgb.r),
    hlgToLinearChannel(rgb.g),
    hlgToLinearChannel(rgb.b)
  );
}

// HLG Reference OOTF (1000-nit nominal peak, gamma = 1.2).
// Luma must be calculated in linear BT.2020.
fn applyHlgOotf(rgb2020: vec3f) -> vec3f {
  let sceneLuma = dot(rgb2020, vec3f(0.2627, 0.6780, 0.0593));
  if (sceneLuma <= 0.0) {
    return vec3f(0.0);
  }
  let gain = pow(sceneLuma, HLG_REF_GAMMA - 1.0);
  return rgb2020 * gain;
}

// Exact ITU-R BT.2020 linear RGB -> BT.709 linear RGB (D65).
fn bt2020ToBt709(rgb: vec3f) -> vec3f {
  return vec3f(
    dot(rgb, vec3f( 1.660491, -0.587641, -0.072850)),
    dot(rgb, vec3f(-0.124550,  1.132900, -0.008349)),
    dot(rgb, vec3f(-0.018151, -0.100579,  1.118730))
  );
}

// Chromium / WHATWG rational maxRGB tonemapper.
// Smoothly maps [0, maxIn] -> [0, 1.0] without blowing out highlights.
fn tonemapMaxRgb(rgb: vec3f, maxIn: f32) -> vec3f {
  let peak = max(rgb.r, max(rgb.g, rgb.b));
  if (peak <= 0.0) {
    return vec3f(0.0);
  }
  let v = min(peak, maxIn);
  let mappedPeak = (v * (1.0 + v / (maxIn * maxIn))) / (1.0 + v);
  return rgb * (mappedPeak / peak);
}

// Linear RGB -> sRGB OETF.
fn linearToSrgbChannel(x: f32) -> f32 {
  let v = clamp(x, 0.0, 1.0);
  if (v <= 0.0031308) {
    return 12.92 * v;
  }
  return 1.055 * pow(v, 1.0 / 2.4) - 0.055;
}

fn linearToSrgb(rgb: vec3f) -> vec3f {
  return vec3f(
    linearToSrgbChannel(rgb.r),
    linearToSrgbChannel(rgb.g),
    linearToSrgbChannel(rgb.b)
  );
}

@fragment fn fs(input: VertexOutput) -> @location(0) vec4f {
  let texColor = textureSampleBaseClampToEdge(
    frame,
    frameSampler,
    input.uv
  );

  // 1. HLG nonlinear -> scene-linear BT.2020.
  let scene2020 = hlgToLinear(texColor.rgb);

  // 2. Reference 1000-nit HLG OOTF -> display-linear BT.2020 [0, 1].
  let display2020 = applyHlgOotf(scene2020);

  // 3. Scale so HDR reference white (203 nits) = 1.0, peak (1000 nits) = ~4.93.
  let hdr2020 = display2020 * HDR_HEADROOM_IN;

  // 4. Convert primaries BT.2020 -> BT.709 and clamp negative out-of-gamut values.
  let hdr709 = max(bt2020ToBt709(hdr2020), vec3f(0.0));

  // 5. Smoothly tonemap HDR highlights into SDR [0, 1].
  let sdr709 = tonemapMaxRgb(hdr709, HDR_HEADROOM_IN);

  // 6. Encode for a non-sRGB (rgba8unorm/bgra8unorm) Skia target.
  let outputSrgb = linearToSrgb(sdr709);

  return vec4f(outputSrgb, 1.0);
}
`;

const UNIFORMS_SIZE = 4 * Float32Array.BYTES_PER_ELEMENT;

/**
 * The color space the frames are converted to, given to React Native WebGPU
 * with each external texture: the one of Skia's textures. The conversion then
 * only applies the frame's YCbCr matrix and range, as the encoders do, and an
 * exported clip keeps its colors. With the default, React Native WebGPU also
 * converts the frame's transfer function (SMPTE 170M for BT.601 and BT.709
 * video) to sRGB: midtones come out brighter (about 12 levels at 50% gray),
 * more so with each export of an export. iOS decodes HDR video to SDR BT.709
 * (see VideoCompositionItemDecoder.mm).
 */
export const VIDEO_COLOR_SPACE = {
  primaries: 'srgb',
  transfer: 'srgb',
} as const;

type ConversionPipeline = {
  device: GPUDevice;
  bindGroupLayout: GPUBindGroupLayout;
  sampler: GPUSampler;
  pipeline: GPURenderPipeline;
};

/**
 * Returns the pipeline of the pass, made once per runtime (stored on its
 * global object).
 */
export const getConversionPipeline = (
  device: GPUDevice
): ConversionPipeline => {
  'worklet';
  const global = globalThis as unknown as {
    __rnskvConversionPipeline?: ConversionPipeline;
  };
  if (global.__rnskvConversionPipeline?.device !== device) {
    const module = device.createShaderModule({ code: SHADER });
    const bindGroupLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          externalTexture: {},
        },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT,
          sampler: { type: 'filtering' },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
      ],
    });
    global.__rnskvConversionPipeline = {
      device,
      bindGroupLayout,
      sampler: device.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
      }),
      pipeline: device.createRenderPipeline({
        layout: device.createPipelineLayout({
          bindGroupLayouts: [bindGroupLayout],
        }),
        vertex: { module, entryPoint: 'vs' },
        fragment: {
          module,
          entryPoint: 'fs',
          targets: [{ format: 'rgba8unorm' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
    };
  }
  return global.__rnskvConversionPipeline;
};

export const getConversionHdrPipeline = (
  device: GPUDevice
): ConversionPipeline => {
  'worklet';
  const global = globalThis as unknown as {
    __rnskvConversionHdrPipeline?: ConversionPipeline;
  };
  if (global.__rnskvConversionHdrPipeline?.device !== device) {
    const module = device.createShaderModule({ code: HDR_HLG_SHADER });
    const bindGroupLayout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          externalTexture: {},
        },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT,
          sampler: { type: 'filtering' },
        },
        {
          binding: 2,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform' },
        },
      ],
    });
    global.__rnskvConversionHdrPipeline = {
      device,
      bindGroupLayout,
      sampler: device.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
      }),
      pipeline: device.createRenderPipeline({
        layout: device.createPipelineLayout({
          bindGroupLayouts: [bindGroupLayout],
        }),
        vertex: { module, entryPoint: 'vs' },
        fragment: {
          module,
          entryPoint: 'fs',
          targets: [{ format: 'rgba8unorm' }],
        },
        primitive: { topology: 'triangle-list' },
      }),
    };
  }
  return global.__rnskvConversionHdrPipeline;
};

/**
 * Returns the uniform buffer of `owner` (one per key, see FrameSlot), made on
 * first use.
 */
export const getUniformBuffer = (
  device: GPUDevice,
  owner: { uniformBuffer?: GPUBuffer }
) => {
  'worklet';
  owner.uniformBuffer ??= device.createBuffer({
    size: UNIFORMS_SIZE,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  return owner.uniformBuffer;
};

/**
 * Makes the bind group of the pass for `frame`, sampled with the uniforms of
 * `uniformBuffer`.
 */
export const makeConversionBindGroup = (
  device: GPUDevice,
  frame: GPUExternalTexture,
  uniformBuffer: GPUBuffer
) => {
  'worklet';
  const { bindGroupLayout, sampler } = getConversionPipeline(device);
  return device.createBindGroup({
    layout: bindGroupLayout,
    entries: [
      { binding: 0, resource: frame },
      { binding: 1, resource: sampler },
      { binding: 2, resource: { buffer: uniformBuffer } },
    ],
  });
};

/**
 * Runs the pass: draws the frame of `bindGroup` over the whole of `target`,
 * submitted on the device's queue (Skia's).
 */
export const drawFrameInto = (
  device: GPUDevice,
  bindGroup: GPUBindGroup,
  target: GPUTexture,
  hdr: boolean
) => {
  'worklet';
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginRenderPass({
    colorAttachments: [
      { view: target.createView(), loadOp: 'clear', storeOp: 'store' },
    ],
  });
  const { pipeline } = !hdr
    ? getConversionPipeline(device)
    : getConversionHdrPipeline(device);
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bindGroup);
  pass.draw(3);
  pass.end();
  device.queue.submit([encoder.finish()]);
};
