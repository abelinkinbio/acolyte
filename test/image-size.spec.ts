import { describe, expect, it } from "vitest";
import { imageSize, isJpeg } from "../src/image-size";
import { TINY_JPEG, TINY_PNG } from "./helpers";

describe("imageSize", () => {
  it("reads a PNG IHDR", () => {
    expect(imageSize(TINY_PNG)).toEqual({ width: 1, height: 1 });
    expect(isJpeg(TINY_PNG)).toBe(false);
  });

  it("reads a JPEG SOF marker", () => {
    const jpeg = Uint8Array.from([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0x00, 0x02, 0x00, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
    ]);
    expect(imageSize(jpeg)).toEqual({ width: 512, height: 256 });
    expect(isJpeg(jpeg)).toBe(true);
    expect(imageSize(TINY_JPEG)).toEqual({ width: 1, height: 1 });
  });

  it("returns null for an unknown blob", () => {
    expect(imageSize(Uint8Array.from([1, 2, 3, 4]))).toBeNull();
  });
});
