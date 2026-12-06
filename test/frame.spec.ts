import { describe, expect, it } from "vitest";
import { frameTargetFromEnv, renderFrame, type ImageResizer } from "../src/frame";
import { TINY_JPEG, TINY_PNG } from "./helpers";

describe("frame rendering", () => {
  it("defaults to the Frame's 3840x2160 JPEG", () => {
    expect(frameTargetFromEnv({})).toMatchObject({
      width: 3840,
      height: 2160,
      thumbWidth: 640,
      thumbHeight: 360,
      quality: 85,
    });
  });

  it("asks the resizer for the full frame and a thumbnail", async () => {
    const calls: Array<{ width: number; height: number }> = [];
    const resizer: ImageResizer = {
      async jpeg(_input, width, height) {
        calls.push({ width, height });
        return TINY_JPEG;
      },
    };
    const rendered = await renderFrame(TINY_PNG, frameTargetFromEnv({}), resizer);
    expect(calls).toEqual([
      { width: 3840, height: 2160 },
      { width: 640, height: 360 },
    ]);
    expect(rendered.upscaled).toBe(true);
    expect(rendered.width).toBe(3840);
    expect(rendered.height).toBe(2160);
    expect(rendered.nativeWidth).toBe(1);
    expect(rendered.nativeHeight).toBe(1);
  });

  it("keeps a source JPEG when resizing fails", async () => {
    const resizer: ImageResizer = {
      async jpeg() {
        throw new Error("images unavailable");
      },
    };
    const rendered = await renderFrame(TINY_JPEG, frameTargetFromEnv({}), resizer);
    expect(rendered.upscaled).toBe(false);
    expect(rendered.full).toEqual(TINY_JPEG);
    await expect(renderFrame(TINY_PNG, frameTargetFromEnv({}), resizer)).rejects.toThrow(/jpeg/);
  });
});
