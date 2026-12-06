import { imageSize, isJpeg } from "./image-size";
import { logError } from "./log";
import { readPositiveInt } from "./prompt";

export const DEFAULT_FRAME_WIDTH = 3840;
export const DEFAULT_FRAME_HEIGHT = 2160;
export const DEFAULT_THUMB_WIDTH = 640;
export const DEFAULT_THUMB_HEIGHT = 360;
export const DEFAULT_JPEG_QUALITY = 85;

export type FrameTarget = {
  width: number;
  height: number;
  thumbWidth: number;
  thumbHeight: number;
  quality: number;
};

export type RenderedImage = {
  full: Uint8Array;
  thumb: Uint8Array;
  width: number;
  height: number;
  nativeWidth: number;
  nativeHeight: number;
  upscaled: boolean;
};

export type ImageResizer = {
  jpeg(input: Uint8Array, width: number, height: number, quality: number): Promise<Uint8Array>;
};

type FrameVars = {
  FRAME_WIDTH?: string;
  FRAME_HEIGHT?: string;
  THUMB_WIDTH?: string;
  THUMB_HEIGHT?: string;
  JPEG_QUALITY?: string;
};

export function frameTargetFromEnv(env: FrameVars): FrameTarget {
  const quality = readPositiveInt(env.JPEG_QUALITY, DEFAULT_JPEG_QUALITY);
  return {
    width: readPositiveInt(env.FRAME_WIDTH, DEFAULT_FRAME_WIDTH),
    height: readPositiveInt(env.FRAME_HEIGHT, DEFAULT_FRAME_HEIGHT),
    thumbWidth: readPositiveInt(env.THUMB_WIDTH, DEFAULT_THUMB_WIDTH),
    thumbHeight: readPositiveInt(env.THUMB_HEIGHT, DEFAULT_THUMB_HEIGHT),
    quality: Math.min(100, quality),
  };
}

function asJpeg(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new Error("resizer did not return a jpeg");
  }
  return bytes;
}

export function imagesBindingResizer(images: Env["IMAGES"]): ImageResizer {
  return {
    async jpeg(input, width, height, quality) {
      const transforms: Array<{ width: number; height: number; fit?: "cover" }> = [
        { width, height, fit: "cover" },
        { width, height },
      ];
      let last: unknown;
      for (const transform of transforms) {
        try {
          const result = await images
            .input(new Blob([input]).stream())
            .transform(transform)
            .output({ format: "image/jpeg", quality });
          const response = result.response();
          return asJpeg(new Uint8Array(await response.arrayBuffer()));
        } catch (err) {
          last = err;
        }
      }
      throw last instanceof Error ? last : new Error("images binding failed");
    },
  };
}

export async function renderFrame(
  source: Uint8Array,
  target: FrameTarget,
  resizer: ImageResizer,
): Promise<RenderedImage> {
  const native = imageSize(source);
  const nativeWidth = native?.width ?? 0;
  const nativeHeight = native?.height ?? 0;
  try {
    const full = await resizer.jpeg(source, target.width, target.height, target.quality);
    const thumb = await resizer.jpeg(source, target.thumbWidth, target.thumbHeight, Math.min(80, target.quality));
    const same =
      nativeWidth === target.width && nativeHeight === target.height && isJpeg(source);
    return {
      full,
      thumb,
      width: target.width,
      height: target.height,
      nativeWidth,
      nativeHeight,
      upscaled: !same,
    };
  } catch (err) {
    logError("frame_resize_failed", err, {
      nativeWidth,
      nativeHeight,
      targetWidth: target.width,
      targetHeight: target.height,
    });
    if (!isJpeg(source)) {
      throw new Error("could not encode a jpeg for the frame");
    }
    return {
      full: source,
      thumb: source,
      width: nativeWidth,
      height: nativeHeight,
      nativeWidth,
      nativeHeight,
      upscaled: false,
    };
  }
}
